// Nova 资讯能力在 PrismFlow 的 HTTP 接口（均受全局 /api JWT 鉴权保护）
import type { FastifyInstance } from 'fastify';
import type { RouteDeps } from '../types.js';
import { createAIProvider } from '../../services/AIProvider.js';
import { fetchFeed, type NewsSource } from '../../core/news/feeds.js';
import { rankNews, type Interest } from '../../core/news/ranking.js';

export async function registerNewsRoutes(fastify: FastifyInstance, deps: RouteDeps) {
  const { store, context } = deps;

  /** 全部 RSS 源清单（来自系统设置；includeDisabled=1 可看导入后未启用的源） */
  fastify.get('/api/news/sources', async (request) => {
    const q = request.query as any;
    const includeDisabled = q?.includeDisabled === '1' || q?.includeDisabled === 'true';
    const rss = (context.settings.ADAPTERS || []).find((a: any) => a.id === 'rss-adapter');
    const all = (rss?.items || []) as any[];
    const items = includeDisabled ? all : all.filter((i) => i.enabled !== false);
    return {
      total: items.length,
      totalDisabled: all.filter((i) => i.enabled === false).length,
      sources: items.map((i) => ({
        id: i.id, name: i.name, url: i.rssUrl, category: i.category,
        enabled: i.enabled !== false, language: i.language || 'zh-CN',
      })),
    };
  });

  /** 已入库资讯条目（支持日期/source/limit 过滤） */
  fastify.get('/api/news/items', async (request) => {
    const q = request.query as any;
    const limit = Math.min(Math.max(Number(q.limit) || 30, 1), 200);
    const date = q.date ? String(q.date) : undefined;
    const source = q.source ? String(q.source) : undefined;
    const rows = await store.getNewsItems({ date, source, limit });
    return { count: rows.length, items: rows };
  });

  /** 用 Nova 安全解析器抓取清单内某个源（不接受任意 URL，避免 SSRF） */
  fastify.post('/api/news/parse', async (request, reply) => {
    const { sourceId } = (request.body || {}) as any;
    const rss = (context.settings.ADAPTERS || []).find((a: any) => a.id === 'rss-adapter');
    const item = ((rss?.items || []) as any[]).find((i: any) => i.enabled !== false && (i.id === sourceId || i.name === sourceId));
    if (!item?.rssUrl) return reply.status(404).send({ error: 'Unknown sourceId' });
    const source: NewsSource = { id: item.id, name: item.name, url: item.rssUrl, language: (item as any).language || 'zh-CN' };
    try {
      const articles = await fetchFeed(source, AbortSignal.timeout(15000));
      return { source, count: articles.length, articles };
    } catch (e: any) {
      return reply.status(502).send({ error: String(e?.message || 'fetch_failed') });
    }
  });

  /** 触发某个源的入库抓取（复用 TaskService 去重/指纹/缓存） */
  fastify.post('/api/news/refresh', async (request, reply) => {
    const { source, date } = (request.body || {}) as any;
    if (!source) return reply.status(400).send({ error: 'source is required' });
    try {
      const res = await context.taskService.runSingleAdapterIngestion(String(source), date, {});
      return { status: 'success', count: res.count };
    } catch (e: any) {
      return reply.status(500).send({ error: String(e?.message || 'refresh_failed') });
    }
  });

  /** 证据绑定兴趣排序（引用必须精确来自标题/摘要） */
  fastify.post('/api/news/rank', async (request, reply) => {
    const { interests, items } = (request.body || {}) as any;
    if (!Array.isArray(interests) || !Array.isArray(items)) {
      return reply.status(400).send({ error: 'interests and items arrays are required' });
    }
    if (interests.length > 8 || items.length > 8 || interests.length === 0 || items.length === 0) {
      return reply.status(400).send({ error: 'interests and items must contain 1..8 entries' });
    }
    let totalChars = 0;
    for (const i of interests) {
      if (!i || typeof i.id !== 'string' || typeof i.text !== 'string' || !i.id || !i.text
        || i.id.length > 64 || i.text.length > 200) {
        return reply.status(400).send({ error: 'invalid interest entry' });
      }
      totalChars += i.text.length;
    }
    for (const x of items) {
      if (!x || typeof x !== 'object' || typeof x.title !== 'string' || typeof x.summary !== 'string'
        || x.title.length > 300 || x.summary.length > 1500) {
        return reply.status(400).send({ error: 'invalid item entry' });
      }
      totalChars += x.title.length + x.summary.length;
    }
    if (totalChars > 12000) return reply.status(413).send({ error: 'ranking payload too large (max 12000 chars)' });
    const providers = (context.settings.AI_PROVIDERS || []).filter((p: any) => p.enabled !== false && p.apiKey);
    const cfg = providers.find((p: any) => p.id === context.settings.ACTIVE_AI_PROVIDER_ID) || providers[0];
    if (!cfg) return reply.status(503).send({ error: 'AI provider unavailable' });
    const ai = createAIProvider(cfg, (context as any).proxyAgent);
    if (!ai) return reply.status(503).send({ error: 'AI provider unavailable' });
    const articles = items.map((x: any) => ({
      id: String(x.id || ''), source_id: String(x.source_id || x.source || ''),
      title: String(x.title || ''), summary: String(x.summary || x.description || ''),
      url: String(x.url || ''), published_at: x.published_at || null,
      first_seen: x.first_seen || new Date().toISOString(), content_hash: String(x.content_hash || ''),
    }));
    const result = await rankNews(ai, interests as Interest[], articles);
    if ('error' in result) return reply.status(422).send(result);
    return result;
  });
}
