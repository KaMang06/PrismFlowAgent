import type { FastifyInstance } from 'fastify';
import type { RouteDeps } from '../types.js';
import crypto from 'crypto';
import { parseOPML } from '../../utils/opml.js';
import { LogService } from '../../services/LogService.js';
import { isPublicFeedUrl } from '../../core/news/feeds.js';

export async function registerAdapterRoutes(fastify: FastifyInstance, deps: RouteDeps) {
  const { store, context } = deps;

  fastify.post('/api/adapters/import-opml', async (request, reply) => {
    try {
      if ((request as any).user?.role !== 'admin') {
        return reply.status(403).send({ error: 'Admin role required' });
      }
      const { opmlContent, adapterId } = request.body as any;
      if (!opmlContent) {
        return reply.status(400).send({ error: '缺少 opmlContent 参数' });
      }

      const feeds = parseOPML(opmlContent);
      if (feeds.length === 0) {
        return reply.status(400).send({ error: '未在 OPML 中找到任何 RSS 订阅源' });
      }
      // 校验所有 xmlUrl 为公网 http(s)，防止 SSRF 注入到源清单
      for (const feed of feeds) {
        if (!(await isPublicFeedUrl(feed.xmlUrl))) {
          return reply.status(400).send({ error: `Blocked feed URL: ${String(feed.title || '').slice(0, 60)}` });
        }
      }

      const currentSettings = await store.get('system_settings') || {};
      const adapters = currentSettings.ADAPTERS || [];
      
      // 查找或创建 RSSAdapter 配置
      let rssAdapterConfig = adapterId 
        ? adapters.find((a: any) => a.id === adapterId)
        : adapters.find((a: any) => a.adapterType === 'RSSAdapter');
      
      if (!rssAdapterConfig) {
        rssAdapterConfig = {
          id: 'rss-bulk-import',
          name: 'RSS 批量导入',
          adapterType: 'RSSAdapter',
          enabled: true,
          apiUrl: '',
          items: []
        };
        adapters.push(rssAdapterConfig);
      }

      // 批量添加 items
      const newItems = feeds.map(feed => ({
        id: `rss-${crypto.createHash('md5').update(feed.xmlUrl).digest('hex').substring(0, 12)}`,
        name: feed.title,
        enabled: true,
        useProxy: false,
        category: feed.category || 'rss',
        rssUrl: feed.xmlUrl,
        limit: 20
      }));

      // 简单的去重逻辑（根据 rssUrl）
      const existingUrls = new Set(rssAdapterConfig.items.map((item: any) => item.rssUrl));
      for (const item of newItems) {
        if (!existingUrls.has(item.rssUrl)) {
          rssAdapterConfig.items.push(item);
        }
      }

      await store.put('system_settings', { ...currentSettings, ADAPTERS: adapters });
      await context.reload();

      return { status: 'success', count: feeds.length, added: newItems.length };
    } catch (error: any) {
      LogService.error(`OPML import failed: ${error.message}`);
      reply.status(500).send({ error: error.message });
    }
  });

  /** 批量导入 newsnook 源目录（直连 url 与 rsshub_route 两类），默认 enabled=false 防爆入库配额 */
  fastify.post('/api/adapters/import-sources', async (request, reply) => {
    try {
      if ((request as any).user?.role !== 'admin') {
        return reply.status(403).send({ error: 'Admin role required' });
      }
      const body = (request.body || {}) as any;
      const list = Array.isArray(body.feeds) ? body.feeds.slice(0, 1000) : [];
      if (!list.length) return reply.status(400).send({ error: 'feeds 不能为空（单次最多 1000 条）' });
      const currentSettings = await store.get('system_settings') || {};
      const adapters = currentSettings.ADAPTERS || [];
      let rssAdapter = adapters.find((a: any) => a.id === 'rss-adapter');
      if (!rssAdapter) {
        rssAdapter = { id: 'rss-adapter', name: 'RSS 订阅', adapterType: 'RSSAdapter', enabled: true, apiUrl: '', items: [] };
        adapters.push(rssAdapter);
      }
      const base = String(body.rsshubBase || currentSettings.RSSHUB_BASE || 'https://rsshub.app').trim().replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(base)) return reply.status(400).send({ error: 'rsshubBase 需为 http(s) 地址' });
      const activate = body.activate === true;
      const existingUrls = new Set((rssAdapter.items || []).map((i: any) => i.rssUrl));
      let created = 0, existed = 0, skipped = 0;
      for (const raw of list) {
        const name = String(raw?.name ?? raw?.title ?? '').trim().slice(0, 60);
        const route = String(raw?.rsshub_route ?? '').trim();
        let url = String(raw?.url ?? '').trim();
        if (!url && route) url = `${base}${route.startsWith('/') ? '' : '/'}${route}`;
        if (!name || !/^https?:\/\//i.test(url) || existingUrls.has(url)) {
          if (existingUrls.has(url)) existed++; else skipped++;
          continue;
        }
        // 与 OPML 导入一致的 SSRF 闸（拒绝内网/环回/云 metadata）
        if (!(await isPublicFeedUrl(url))) { skipped++; continue; }
        rssAdapter.items.push({
          id: `rss-${crypto.createHash('md5').update(url).digest('hex').substring(0, 12)}`,
          name, enabled: activate, useProxy: false, category: String(raw?.category || 'rss').slice(0, 24),
          rssUrl: url, limit: 20,
        });
        existingUrls.add(url);
        created++;
      }
      await store.put('system_settings', { ...currentSettings, ADAPTERS: adapters, RSSHUB_BASE: base });
      await context.reload();
      return {
        status: 'success', created, existed, skipped, enabled: activate, rsshubBase: base,
        message: `导入 ${created} 个新源（${existed} 已存在、${skipped} 跳过）${activate ? '，已启用' : '，默认未启用（在设置里按需启用，避免日抓配额爆炸）'}`,
      };
    } catch (error: any) {
      LogService.error(`Sources import failed: ${error.message}`);
      reply.status(500).send({ error: error.message });
    }
  });
}
