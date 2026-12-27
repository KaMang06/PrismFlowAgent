import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { request } from '../services/api';
import { getSettings, saveSettings } from '../services/settingsService';
import { useToast } from '../context/ToastContext.js';

interface NewsSourceItem {
  id?: string;
  name: string;
  rssUrl?: string;
  url?: string;
  category?: string;
  enabled?: boolean;
  useProxy?: boolean;
  limit?: number;
}

interface CatalogFeed {
  name: string;
  url?: string;
  rsshub_route?: string;
  category?: string;
}

const PAGE_SIZE = 40;

/** 流光网页端「新闻源」：浏览/搜索/启用导入自 newsnook 目录的公开资讯源 */
const NewsSources: React.FC = () => {
  const { success: toastSuccess, error: toastError } = useToast();
  const [items, setItems] = useState<NewsSourceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [page, setPage] = useState(0);
  const [rsshubBase, setRsshubBase] = useState('https://rsshub.app');

  const load = useCallback(async () => {
    try {
      setLoading(true);
      // 优先用新接口的 includeDisabled=1；旧后端 404 时退回读 settings（同样能列出未启用源）
      let list: NewsSourceItem[] = [];
      try {
        const j = await request('/api/news/sources?includeDisabled=1');
        list = (j.sources || []).map((s: any) => ({ ...s, rssUrl: s.url || s.rssUrl }));
      } catch {
        const s = await getSettings();
        const rss = (s.ADAPTERS || []).find((a: any) => a.id === 'rss-adapter');
        list = rss?.items || [];
      }
      setItems(list);
    } catch (e: any) {
      toastError(`加载新闻源失败：${e.message}`);
    } finally {
      setLoading(false);
    }
  }, [toastError]);

  useEffect(() => { void load(); }, [load]);

  const categories = useMemo(() => {
    const s = new Set<string>();
    items.forEach((i) => { if (i.category) s.add(i.category); });
    return [...s].sort();
  }, [items]);

  const filtered = useMemo(() => items.filter((i) => {
    if (onlyEnabled && i.enabled === false) return false;
    if (category && i.category !== category) return false;
    if (q) {
      const t = `${i.name || ''} ${i.rssUrl || ''}`.toLowerCase();
      if (!t.includes(q.toLowerCase())) return false;
    }
    return true;
  }), [items, onlyEnabled, category, q]);

  const enabledCount = items.filter((i) => i.enabled !== false).length;
  const maxPage = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1);
  const visible = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  /** 导入目录：优先新接口；旧后端 404 时退回 settings 追加（网页端开箱即用） */
  const importCatalog = async (kind: 'direct' | 'rsshub') => {
    setBusy(true);
    try {
      const file = kind === 'direct' ? '/data/newsnook-sources.json' : '/data/newsnook-rsshub-sources.json';
      const { feeds } = await fetch(file).then((r) => r.json()) as { feeds: CatalogFeed[] };
      let msg = '';
      try {
        const res = await request('/api/adapters/import-sources', {
          method: 'POST',
          body: JSON.stringify({ feeds, rsshubBase, activate: false }),
        });
        msg = res.message || `导入 ${res.created} 条`;
      } catch (e: any) {
        if (!/route not found|404/i.test(e.message)) throw e;
        // 旧后端兼容：直接写 settings 的 rss-adapter.items
        const s = await getSettings();
        const adapters = [...(s.ADAPTERS || [])];
        let rss = adapters.find((a: any) => a.id === 'rss-adapter');
        if (!rss) {
          rss = { id: 'rss-adapter', name: 'RSS 订阅', adapterType: 'RSSAdapter', enabled: true, apiUrl: '', items: [] };
          adapters.push(rss);
        }
        const existing = new Set((rss.items || []).map((x: any) => x.rssUrl));
        let added = 0;
        for (const f of feeds) {
          const url = f.url || `${rsshubBase.replace(/\/+$/, '')}${f.rsshub_route?.startsWith('/') ? '' : '/'}${f.rsshub_route}`;
          if (!url || existing.has(url)) continue;
          existing.add(url);
          rss.items.push({
            id: `rss-${url.slice(-12)}-${added}`,
            name: String(f.name || '').slice(0, 60),
            category: f.category || 'rss',
            rssUrl: url,
            enabled: false,
            useProxy: false,
            limit: 20,
          });
          added++;
        }
        await saveSettings({ ...s, ADAPTERS: adapters, RSSHUB_BASE: rsshubBase });
        msg = `已导入 ${added} 条（默认未启用，按需勾选）`;
      }
      toastSuccess(msg);
      await load();
    } catch (e: any) {
      toastError(`导入失败：${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const toggleItem = async (item: NewsSourceItem) => {
    try {
      const s = await getSettings();
      const adapters = [...(s.ADAPTERS || [])];
      const rss = adapters.find((a: any) => a.id === 'rss-adapter');
      if (!rss) throw new Error('未找到 rss-adapter');
      rss.items = (rss.items || []).map((x: any) =>
        x.rssUrl === (item.rssUrl || item.url) ? { ...x, enabled: item.enabled === false } : x,
      );
      await saveSettings({ ...s, ADAPTERS: adapters });
      setItems((cur) => cur.map((x) =>
        (x.rssUrl || x.url) === (item.rssUrl || item.url) ? { ...x, enabled: item.enabled === false } : x,
      ));
    } catch (e: any) {
      toastError(`切换失败：${e.message}`);
    }
  };

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-4 p-4 md:p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <span className="material-symbols-outlined text-primary">rss_feed</span>新闻源
          </h1>
          <p className="text-xs text-slate-500 mt-1">
            公开资讯源目录（Newsnook 数据事实，未引入其 AGPL 代码）· 可一键导入并按需启用
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5 text-[11px]">
          <span className="px-2 py-1 rounded-lg bg-primary/10 text-primary">共 {items.length}</span>
          <span className="px-2 py-1 rounded-lg bg-emerald-500/10 text-emerald-600">已启用 {enabledCount}</span>
          <span className="px-2 py-1 rounded-lg bg-slate-200 dark:bg-white/10 text-slate-500">未启用 {items.length - enabledCount}</span>
        </div>
      </div>

      {/* 导入区 */}
      <div className="rounded-2xl border border-primary/20 bg-white dark:bg-surface-dark p-4 space-y-2">
        <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">从资讯源目录导入（默认未启用，避免抓取配额爆炸）</div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={rsshubBase}
            onChange={(e) => setRsshubBase(e.target.value)}
            placeholder="RSSHub 实例 base"
            className="h-8 px-2 rounded-lg border border-slate-200 dark:border-white/10 bg-transparent text-xs font-mono min-w-[200px]"
          />
          <button disabled={busy} onClick={() => void importCatalog('direct')}
            className="h-8 px-3 rounded-lg bg-primary text-white text-xs font-medium disabled:opacity-50">
            {busy ? '导入中…' : '导入 800 直连源'}
          </button>
          <button disabled={busy} onClick={() => void importCatalog('rsshub')}
            className="h-8 px-3 rounded-lg border border-primary/30 text-primary text-xs font-medium disabled:opacity-50">
            {busy ? '导入中…' : '导入 500 RSSHub 源'}
          </button>
          <span className="text-[10px] text-slate-400">RSSHub 源需可访问的实例；公共 rsshub.app 限频，自托管更稳</span>
        </div>
      </div>

      {/* 筛选 */}
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={q}
          onChange={(e) => { setQ(e.target.value); setPage(0); }}
          placeholder="搜索名称或 URL…"
          className="h-8 px-3 rounded-lg border border-slate-200 dark:border-white/10 bg-transparent text-xs flex-1 min-w-[180px]"
        />
        <select value={category} onChange={(e) => { setCategory(e.target.value); setPage(0); }}
          className="h-8 px-2 rounded-lg border border-slate-200 dark:border-white/10 bg-transparent text-xs">
          <option value="">全部分类</option>
          {categories.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <label className="flex items-center gap-1 text-xs text-slate-500 cursor-pointer">
          <input type="checkbox" checked={onlyEnabled} onChange={(e) => { setOnlyEnabled(e.target.checked); setPage(0); }} />
          只看已启用
        </label>
        <span className="text-[11px] text-slate-400 ml-auto">命中 {filtered.length}</span>
      </div>

      {/* 源列表 */}
      <div className="rounded-2xl border border-slate-200 dark:border-white/5 bg-white dark:bg-surface-dark overflow-hidden">
        {loading ? (
          <div className="p-8 text-center text-xs text-slate-400">加载中…</div>
        ) : visible.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">没有匹配的源，点上方「导入」按钮载入目录</div>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-white/5">
            {visible.map((item, i) => {
              const url = item.rssUrl || item.url || '';
              return (
                <div key={item.id || `${url}-${i}`} className="px-3 py-2 flex items-center gap-2 text-xs hover:bg-slate-50 dark:hover:bg-white/5">
                  <input type="checkbox" checked={item.enabled !== false} onChange={() => void toggleItem(item)} title="启用/停用" />
                  <span className={`font-medium truncate max-w-[220px] ${item.enabled === false ? 'text-slate-400' : 'text-slate-800 dark:text-slate-100'}`}>
                    {item.name}
                  </span>
                  {item.category && (
                    <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-white/10 text-[10px] text-slate-500 shrink-0">
                      {item.category}
                    </span>
                  )}
                  <a href={url} target="_blank" rel="noreferrer" className="text-[10px] text-slate-400 hover:text-primary truncate ml-auto max-w-[45%] font-mono">
                    {url}
                  </a>
                </div>
              );
            })}
          </div>
        )}
        {maxPage > 0 && (
          <div className="p-2 flex items-center justify-center gap-3 border-t border-slate-100 dark:border-white/5 text-xs">
            <button disabled={page <= 0} onClick={() => setPage((p) => p - 1)} className="px-2 py-1 rounded disabled:opacity-30">上一页</button>
            <span className="text-slate-400">{page + 1} / {maxPage + 1}</span>
            <button disabled={page >= maxPage} onClick={() => setPage((p) => p + 1)} className="px-2 py-1 rounded disabled:opacity-30">下一页</button>
          </div>
        )}
      </div>
    </motion.div>
  );
};

export default NewsSources;
