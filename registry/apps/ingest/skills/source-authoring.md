# Data Source & Adapter Authoring Guide

## 1. Trigger & Anti-Trigger
- **Use this skill when**: Creating, updating, previewing, running, enriching, or deleting any data source (`ingest.sources_*`, `ingest.run_source`, `ingest.enrich_*`) or shared collection protocol adapter (`ingest.adapters_*`) in `ingest`.
- **Do NOT use for**: Autonomous diagnosis of broken existing sources (`repair/self-healing-guide`), post-ingest AI translation/summarization (`op_enrich`), or one-off interactive web searches (`search/search-guide`).

## 2. Mandatory Adapter Discovery & 4-Way Selection Matrix

**MANDATORY STEP 0 — Always Discover Installed Adapters First**:
Before creating any new data source or writing custom collection code, you **MUST** call `ingest.adapters_list({})` first to inspect all protocol and site adapters currently installed on the platform (`ingest` ships with standard wire-protocol adapters `rss_articles` and `web_search`, and topic packages may register additional site/protocol adapters).

| Target Source Scenario | Required Adapter / Pattern | How to Configure |
| --- | --- | --- |
| **Standard RSS 2.0 / Atom / JSON Feed** | Bind built-in `adapterId: "rss_articles"` | Pass feed URL as `url`; optional `config`: `{ recentItems: 20, fetchFullText: false, archiveImages: false }`. Zero custom code needed. |
| **Keyword / `site:domain` / News Web Search Monitoring** | Bind built-in `adapterId: "web_search"` (powered by `ingest`'s dependency on `search`) | Pass query expression as `url` (or `config.query`, e.g. `"site:openai.com announcement"`), plus optional `config`: `{ topic: "general" \| "news", timeRange: "any" \| "day" \| "week" \| "month" \| "year", maxResults: 10, includeContent: false }`. |
| **Site / Protocol Already Covered in `ingest.adapters_list({})`** | Reuse existing installed `adapterId` | Call `ingest.adapters_get({ adapterId })` to inspect its `describe().settingsSchema` and `capabilities`, then bind `adapterId` via `ingest.sources_save`. Never duplicate an existing adapter! |
| **New Site API / Structured HTML Without an Existing Adapter** | **2+ sources share protocol** → create shared adapter (`ingest.adapters_save`); **single one-off source** → inline source `code` (`adapterId: null` in `ingest.sources_save`) | Implement deterministic JSON API or DOM parsing for that site. When a detail page lacks fixed selectors, `fetchFullArticle` from `@omniweaver/apps/ingest_sdk` is available as an optional Readability body-extraction utility. |

### Core Architecture Invariants
- **Staged Persistence & Dual Events (`listed -> ready / failed`)**:
  - Single-stage sources (`hasEnrich: false`) persist items directly as `enrich_status = 'ready'` and emit both `ingest.item.listed` (`needsEnrich: false`) and `ingest.item.ready`.
  - Two-stage sources (`list` + `enrich`, `hasEnrich: true`) persist `list` items as `enrich_status = 'listed'` (emitting `ingest.item.listed` only); once `enrich` succeeds, items transition to `'ready'` and emit `ingest.item.ready`. Downstream pipelines subscribe strictly to `ingest.item.ready`.
- **Zero Hardcoded Ceilings**: Never clamp `recentItems`, `maxPages`, `maxItems`, or `enrichBatchSize` with artificial upper bounds like `Math.min(30, ...)`. Declare conservative defaults in `describe().settingsSchema` (`min: -1`, where `<= 0` means unlimited until natural end) and honor `configOverrides` in `ingest.run_source`.
- **Dual-Mode Pagination**: Declare `capabilities.pagination: 'none' | 'cursor' | 'scroll'`. For `'cursor'`, return `{ items, cursor: nextCursor, hasMore }`; for `'scroll'`, call host-injected `await emitPage(batchItems, pageCursor?)` incrementally (falling back to returning `{ items }` when `emitPage` is absent in `preview_candidate`).
- **Unified Anti-Bot Traffic Guard & Browser Binding**: Never build custom sleep queues inside adapters; the host coordinates account exclusion, jitter, and anti-bot cooldowns across List and Auto-Enrich lanes. Always verify browser engines via `browser.test_engines` / `browser.list_providers` and bind an explicit `browserProvider` (`obscura | chrome | cdp`).

## 3. Minimal Copy-Pasteable Source / Adapter Template

```ts
import type { AppContext } from '@omniweaver/sdk';
import { fetchWithProxy, fetchFullArticle } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    capabilities: { browser: 'none', pagination: 'none', hasEnrich: false },
    settingsSchema: [
      {
        key: 'recentItems',
        kind: 'number',
        label: { en: 'Max Items per Poll', 'zh-CN': '单次采集条数' },
        defaultValue: 20,
        min: -1,
      },
    ],
  };
}

export default async function collect(
  ctx: AppContext,
  input: {
    phase?: 'list' | 'enrich';
    url: string;
    useProxy?: boolean;
    config?: Record<string, unknown>;
  },
) {
  const resp = await fetchWithProxy(ctx, input.url, { headers: { accept: 'application/json' } }, Boolean(input.useProxy));
  if (!resp.ok) throw new Error(`HTTP_${resp.status}: Failed to fetch ${input.url}`);
  const payload = (await resp.json()) as { items?: Array<Record<string, unknown>> };
  const limit = Number(input.config?.recentItems ?? 20);
  const rawList = Array.isArray(payload.items) ? payload.items : [];
  const slice = limit > 0 ? rawList.slice(0, limit) : rawList;

  return slice.map((entry) => ({
    externalId: String(entry.id ?? entry.url ?? ''),
    url: String(entry.url ?? ''),
    title: String(entry.title ?? '').trim(),
    author: typeof entry.author === 'string' ? entry.author : null,
    summary: typeof entry.summary === 'string' && entry.summary.trim() ? entry.summary.trim() : null,
    contentText: String(entry.body ?? entry.summary ?? '').trim(),
    publishedAt: typeof entry.published_at === 'string' ? entry.published_at : null,
  }));
}
```

## 4. Top Anti-Patterns
- **Never skip `ingest.adapters_list({})` before adding a source**: Writing custom RSS parsers, custom search scrapers, or duplicate site adapters wastes code and bypasses maintained shared adapters (`rss_articles`, `web_search`).
- **Never save unverified adapter or source code**: Modifying a shared adapter affects every bound source—always inspect sibling sources via `ingest.adapters_get` and dry-run with `ingest.preview_candidate` first.
- **Never fabricate `summary` by slicing `contentText` or copying `title`**: Leave `summary: null` when the origin provides no distinct excerpt.
- **Never alter `externalId` formats on an active source**: Changing ID formats duplicates historical items across downstream pipelines and datasets.
- **Never delete a source without preview**: Always call `ingest.sources_delete_preview` first and obtain user confirmation for the one-time `confirmToken`.

## 5. Mandatory Verification
1. Call `ingest.adapters_list({})` (and `ingest.adapters_get({ adapterId })` when reusing an adapter) to confirm capabilities and `settingsSchema`.
2. Dry-run candidate configuration or code in memory via `ingest.preview_candidate({ sourceId, adapterId, url, code, config, sampleLimit: 5 })` and verify `ok: true` and `validItemCount > 0`.
3. Persist via `ingest.sources_save` (or `ingest.adapters_save`) and trigger an initial verification run with `ingest.run_source({ sourceId })` (honoring `needsConfirmation: 'retention'` before any full historical scan).
