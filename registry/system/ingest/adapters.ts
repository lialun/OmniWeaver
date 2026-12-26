import type { Json, AppContext } from '@omniweaver/sdk';
import type { AdapterDescriptor, IngestSourceConfig } from '@omniweaver/apps/ingest_sdk';
import { ensureIngestHostHooks } from './host_hooks.ts';

export interface IngestAdapterRow {
  adapter_id: string;
  name: string;
  description: string;
  code: string;
  updated_at?: string;
}

type AdapterCacheEntry = {
  row: IngestAdapterRow;
  exports: string[];
  descriptor: AdapterDescriptor | null;
  loadedAt: number;
};

const ADAPTER_CACHE_KEY = '__omniweaver_ingest_adapters_cache_v1__';
const CACHE_TTL_MS = 30_000;

function getAdapterCache(): Map<string, AdapterCacheEntry> {
  const g = globalThis as Record<string, unknown>;
  if (!g[ADAPTER_CACHE_KEY]) {
    g[ADAPTER_CACHE_KEY] = new Map<string, AdapterCacheEntry>();
  }
  return g[ADAPTER_CACHE_KEY] as Map<string, AdapterCacheEntry>;
}

export function invalidateAdapterCache(adapterId?: string): void {
  const cache = getAdapterCache();
  if (adapterId) cache.delete(adapterId);
  else cache.clear();
}

export async function loadAdapterEntry(
  ctx: AppContext,
  adapterId: string | null | undefined,
  force = false,
): Promise<AdapterCacheEntry | null> {
  const id = (adapterId ?? '').trim();
  if (!id) return null;
  const cache = getAdapterCache();
  const hit = cache.get(id);
  if (!force && hit && Date.now() - hit.loadedAt < CACHE_TTL_MS) {
    return hit;
  }
  const res = await ctx.db.query(
    'SELECT adapter_id, name, description, code, updated_at FROM ingest_adapters WHERE adapter_id=$1',
    [id],
    1,
  );
  if (!res.rows[0]) {
    cache.delete(id);
    return null;
  }
  const row = res.rows[0] as unknown as IngestAdapterRow;
  const exports = row.code?.trim()
    ? await ctx.runtime.exports(row.code, { cacheKey: `adp_${id}` }).catch((): string[] => [])
    : [];
  let descriptor: AdapterDescriptor | null = null;
  if (exports.includes('describe') && row.code?.trim()) {
    descriptor = await ctx.runtime
      .run<AdapterDescriptor>(row.code, null, {
        cacheKey: `adp_${id}`,
        exportName: 'describe',
        recordId: `ingest:adapter:${id}`,
      })
      .catch(() => null);
  }
  const entry: AdapterCacheEntry = { row, exports, descriptor, loadedAt: Date.now() };
  cache.set(id, entry);
  return entry;
}

export async function adapterHasExport(
  ctx: AppContext,
  adapterId: string | null | undefined,
  exportName: string,
  force = false,
): Promise<boolean> {
  const entry = await loadAdapterEntry(ctx, adapterId, force);
  return Boolean(entry && entry.exports.includes(exportName));
}

export async function invokeAdapter<T>(
  ctx: AppContext,
  adapterId: string,
  exportName: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const entry = await loadAdapterEntry(ctx, adapterId);
  if (!entry) {
    throw new Error(`采集协议适配器不存在: ${adapterId}`);
  }
  if (!entry.exports.includes(exportName)) {
    throw new Error(`采集协议适配器 ${adapterId} 未导出函数: ${exportName}`);
  }
  ensureIngestHostHooks(ctx);
  return ctx.runtime.run<T>(entry.row.code, payload, {
    cacheKey: `adp_${adapterId}`,
    exportName,
    signal,
    recordId: `ingest:adapter:${adapterId}`,
  });
}

export async function adapters_list(ctx: AppContext) {
  const res = await ctx.db.query(
    `SELECT a.adapter_id, a.name, a.description, a.code, a.updated_at,
            count(s.source_id)::int AS source_count
     FROM ingest_adapters a
     LEFT JOIN ingest_sources s ON s.adapter_id = a.adapter_id
     GROUP BY a.adapter_id
     ORDER BY count(s.source_id) DESC, a.adapter_id ASC`,
    [],
    200,
  );
  const items: Array<Record<string, Json>> = [];
  for (const r of res.rows) {
    const id = String(r.adapter_id);
    const code = String(r.code ?? '');
    const exps = code.trim()
      ? await ctx.runtime.exports(code, { cacheKey: `adp_${id}` }).catch((): string[] => [])
      : [];
    items.push({
      adapter_id: id,
      name: r.name ?? id,
      description: r.description ?? '',
      exports: exps,
      delivery_mode: exps.includes('stream') ? 'stream' : 'poll',
      code_lines: code ? code.split('\n').length : 0,
      source_count: Number(r.source_count ?? 0),
      updated_at: r.updated_at ?? null,
    });
  }
  return { total: items.length, items };
}

export async function adapters_get(ctx: AppContext, input: { adapterId: string }) {
  const id = String(input.adapterId || '').trim();
  const res = await ctx.db.query(
    'SELECT adapter_id, name, description, code, created_at, updated_at FROM ingest_adapters WHERE adapter_id=$1',
    [id],
    1,
  );
  if (!res.rows[0]) throw new Error(`采集协议适配器不存在: ${id}`);
  const row = res.rows[0] as Record<string, Json>;
  const code = String(row.code ?? '');
  const exports = code.trim()
    ? await ctx.runtime.exports(code, { cacheKey: `adp_${id}` }).catch((): string[] => [])
    : [];
  const srcRes = await ctx.db.query(
    'SELECT s.source_id, s.name, s.url, s.enabled, s.browser_provider, s.use_proxy, st.last_status, st.consecutive_failures, left(coalesce(st.last_error, \'\'), 200) AS last_error FROM ingest_sources s LEFT JOIN ingest_source_states st ON st.source_id = s.source_id WHERE s.adapter_id=$1 ORDER BY s.name ASC',
    [id],
    100,
  );
  return {
    ...row,
    exports,
    sources: srcRes.rows,
  };
}

export async function adapters_save(
  ctx: AppContext,
  input: {
    adapterId: string;
    name: string;
    description?: string;
    code: string;
  },
) {
  const adapterId = String(input.adapterId || '').trim();
  if (!/^[a-z][a-z0-9_]{1,62}$/.test(adapterId)) {
    throw new Error(`ADAPTER_ID_INVALID: adapterId 必须为合法的 snake_case 标识，收到 "${adapterId}"。`);
  }
  const code = String(input.code || '').trim();
  if (!code) {
    throw new Error('ADAPTER_CODE_REQUIRED: 必须提供协议适配器 TypeScript 代码');
  }
  const checked = await ctx.runtime.check(code);
  if (!checked.ok) {
    throw new Error('协议适配器代码类型检查失败:\n' + checked.diagnostics.join('\n'));
  }
  const exps = await ctx.runtime.exports(code, { cacheKey: `chk_adp_${adapterId}` });
  if (!exps.includes('list') && !exps.includes('stream') && !exps.includes('parsePush')) {
    throw new Error('ADAPTER_CONTRACT_INVALID: 协议适配器代码必须至少导出 list（定时拉取）、stream（长连接实时流）或 parsePush（主动推送解析）函数之一');
  }
  const saved = await ctx.records.save('adapter', adapterId, {
    row: {
      adapter_id: adapterId,
      name: input.name.trim(),
      description: (input.description ?? '').trim(),
      code: code + '\n',
    },
    summary: `Save ingest adapter "${input.name.trim()}" (${adapterId})`,
  });
  invalidateAdapterCache(adapterId);
  return { ok: true, adapterId, recordId: saved.recordId, revision: saved.revision, exports: exps };
}

export async function item_detail_html(
  ctx: AppContext,
  input: { itemId: string; adapterId?: string },
) {
  const itRes = await ctx.db.query(
    'SELECT * FROM ingest_items WHERE item_id=$1 AND deleted_at IS NULL',
    [input.itemId],
    1,
  );
  if (!itRes.rows[0]) throw new Error(`条目不存在: ${input.itemId}`);
  const item = itRes.rows[0] as Record<string, Json>;
  const sRes = await ctx.db.query(
    'SELECT * FROM ingest_sources WHERE source_id=$1',
    [String(item.source_id)],
    1,
  );
  const source = (sRes.rows[0] ?? null) as unknown as (IngestSourceConfig & { code?: string }) | null;
  const targetAdapterId = input.adapterId?.trim() || source?.adapter_id || '';
  if (targetAdapterId) {
    const out = await invokeAdapter<{ html?: string } | string>(ctx, targetAdapterId, 'detail_html', {
      item,
      source: (source as unknown as Json) ?? null,
    });
    const html = typeof out === 'string' ? out : (out?.html ?? '');
    return { html };
  }
  if (source?.code?.trim()) {
    ensureIngestHostHooks(ctx);
    const out = await ctx.runtime.run<{ html?: string } | string>(
      source.code,
      { phase: 'detail_html', item, source: source as unknown as Json },
      { cacheKey: `src_${source.source_id}`, exportName: 'detail_html', recordId: `ingest:source:${source.source_id}` },
    );
    const html = typeof out === 'string' ? out : (out?.html ?? '');
    return { html };
  }
  return { html: '' };
}

export async function loadSourceDescriptor(
  ctx: AppContext,
  row: { source_id?: Json; adapter_id?: Json; code?: Json; browser_provider?: Json },
): Promise<AdapterDescriptor> {
  let raw: AdapterDescriptor | null = null;
  const inlineCode = typeof row.code === 'string' ? row.code.trim() : '';
  const sourceId = String(row.source_id || 'inline');
  if (inlineCode) {
    const exps = await ctx.runtime.exports(inlineCode, { cacheKey: `src_${sourceId}` }).catch((): string[] => []);
    if (exps.includes('describe')) {
      raw = await ctx.runtime
        .run<AdapterDescriptor>(inlineCode, null, {
          cacheKey: `src_${sourceId}`,
          exportName: 'describe',
          recordId: `ingest:source:${sourceId}`,
        })
        .catch(() => null);
    }
  }
  if (!raw && typeof row.adapter_id === 'string' && row.adapter_id.trim()) {
    const entry = await loadAdapterEntry(ctx, row.adapter_id.trim());
    raw = entry?.descriptor ?? null;
  }
  const browserCap =
    raw?.capabilities?.browser === 'none' ||
    raw?.capabilities?.browser === 'optional' ||
    raw?.capabilities?.browser === 'required'
      ? raw.capabilities.browser
      : row.browser_provider
        ? 'required'
        : 'none';
  const paginationCap =
    raw?.capabilities?.pagination === 'cursor' ||
    raw?.capabilities?.pagination === 'scroll' ||
    raw?.capabilities?.pagination === 'none'
      ? raw.capabilities.pagination
      : 'none';
  const settingsSchema = Array.isArray(raw?.settingsSchema) ? raw.settingsSchema : [];
  return {
    capabilities: { browser: browserCap, pagination: paginationCap },
    settingsSchema,
  };
}

