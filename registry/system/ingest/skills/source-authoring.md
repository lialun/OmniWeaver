# Data Source & Adapter Authoring Guide

## 1. Goal & Scope
Create, inspect, test, repair, and manage data sources and shared protocol adapters in `ingest`.

## 2. Architecture: Shared Adapters, Staged Ingestion & Anti-Bot Guard
- **Shared Adapter (`adapter_id`)**: Reusable collection logic bound by multiple sources (e.g. `rss_articles`, `kr36`, `douyin_content`). Modifying a shared adapter affects every bound source—always inspect sibling sources via `ingest.adapters_get` first.
- **Single-Source Script**: Custom collection code stored directly on one source via `ingest.sources_save` (`export default async function(ctx, input)` switching on `input.phase`).
- **Staged Persistence & Dual Events (`listed -> ready / failed`)**:
  - Single-stage sources (no `enrich`) persist new items directly as `enrich_status = 'ready'` and emit **both** `ingest.item.listed` (`needsEnrich: false`) and `ingest.item.ready`.
  - Two-stage sources (`list` + `enrich`) persist new items in `list` as `enrich_status = 'listed'` and emit **`ingest.item.listed` (`needsEnrich: true`) only** — never `ingest.item.ready`. Once `enrich` succeeds (via the scheduler's Auto-Enrich lane, UI button, or MCP `ingest.enrich_pending` / `ingest.enrich_item`), the row transitions to `'ready'` and emits **`ingest.item.ready`**.
  - Downstream business pipelines must subscribe strictly to `ingest.item.ready` (never wildcard `ingest.item.*`).
- **Zero Hardcoded Ceilings**: Never clamp `recentItems`, `maxPages`, `maxItems`, or `enrichBatchSize` with hardcoded upper bounds like `Math.min(30, ...)` inside adapters or runners (respect only remote API protocol page-size caps such as Feishu `page_size <= 50` or GitHub/Reddit `per_page <= 100` while letting `maxPages` paginate arbitrarily). Declare conservative defaults in `describe().settingsSchema` (`min: -1`, no artificial `max`, where `<= 0` means unlimited until natural end) and support per-call `configOverrides` in `ingest.run_source`.
- **Universal Dual-Mode Pagination**:
  - `capabilities.pagination: 'cursor'`: return `{ items, cursor: nextCursor, hasMore }` one page at a time; the host persists each page immediately and saves `_listCheckpoint`.
  - `capabilities.pagination: 'scroll'`: call the host-injected `await emitPage(batchItems, pageCursor?)` as pages scroll into view so earlier pages persist immediately even if a later scroll hits verification/429 (fall back to returning all items when `emitPage` is absent, e.g. in `preview_candidate`).
  - `capabilities.pagination: 'none'`: single-page feeds, snapshots, or real-time streams.
- **Unified Anti-Bot Traffic Guard & Lane Separation**: All entry points (scheduled List lane, Auto-Enrich lane, full scans, UI buttons, and MCP calls) share one in-memory `precheckTrafficGuard` / `acquireTrafficGuard` gate (`runningAccounts` exclusion, shared `antiBotCooldownUntil` blocking, `paceMultiplier`-scaled jitter, and `recordRunOutcome` accounting), while keeping periodic `listSpacingUntil` separate from `enrichSpacingUntil` so a 10-minute poll interval never starves pending enrichments. Never build a separate throttler or cooldown queue inside adapters.
- **Independent Re-Entrant `enrich()`**: Because `list` and `enrich` are decoupled in time, `enrich()` must refetch fresh details and media URLs from stable identifiers (`externalId`, `url`, `config_json`) whenever short-lived URLs expire.
- **Pure Retention Policy**: Expiration always deletes/rejects expired items regardless of `enrich_status`. Before running a full scan (`maxPages <= 0` or `fullScan: true`) on a source with effective `retention_days > 0`, `ingest.run_source` returns `needsConfirmation: 'retention'` so the caller can confirm or temporarily set `retentionDays: 0`.
- **Browser Engine Binding**: Always test candidate engines via `browser.test_engines` and pass an explicit `provider` (`obscura | chrome | cdp`). Never assume a global default browser.

## 3. Core Workflow
1. Read source config, adapter capabilities (`browser`, `pagination`, `hasEnrich`), `settingsSchema`, retention scope, and `listed_count / failed_count` via `ingest.sources_get`. Check existing IDs via `ingest.items_lookup` or `ingest.items_list`.
2. Probe candidate changes safely in-memory with `ingest.preview_candidate` before saving—never save unverified code.
3. Persist changes via `ingest.sources_save` or `ingest.adapters_save`.
4. Run `ingest.run_source` (pass `configOverrides: { maxPages: -1, recentItems: -1 }` for full list scans without mutating saved defaults).
5. For two-stage sources, let the Auto-Enrich lane drain `listed` items automatically, or pace explicitly via MCP `ingest.enrich_pending` / `ingest.enrich_item` (checking `stoppedReason`, `remainingListed`, and `ingest.runs_list` where enrich runs are logged as `trigger = 'enrich' | 'enrich_auto'`).
6. For post-ingest multilingual enrichment (translation, summary, tags), use **`op_enrich`**.

## 4. Safety & Negative Boundaries
- Never delete a source without calling `ingest.sources_delete_preview` first and obtaining explicit user confirmation for the one-time `confirmToken`.
- Never alter `externalId` formats casually—it causes duplicate ingestion across historical records.
- Never fabricate `summary` by slicing `contentText` or copying `title` (leave `summary: null` when the origin provides no separate excerpt).
- Do NOT blindly enable `useProxy` or switch to a heavy browser engine on plain 401/429/timeout failures.

## 5. Failure Handling & Recovery
- Environmental errors (`rate_limit`, `hard_block`, `auth`, transient network errors) must NEVER increment `enrich_attempts`; items stay `'listed'` while the shared account/group cooldown protects the target site.
- Content errors (`complete === false` or non-transient parse errors) increment `enrich_attempts` and transition to `'failed'` after `enrich_max_attempts`, visible via `ingest.items_list({ enrichStatus: 'failed' })`.
- When `enrich()` structurally confirms that a listed detail target has zero accessible body content (e.g. a paywalled stub returning empty content and zero media, as opposed to an HTTP/selector failure which MUST throw), return `{ drop: true, reason }` to tombstone the stub without emitting `ingest.item.ready` or wasting retry attempts.
- If a source fails with `SOURCE_AUTH_REQUIRED` or HTTP 401, check `accounts.list_connections` and `accounts.inspect_connection_meta` before changing collection code.
- If a shared adapter change breaks sibling sources, revert immediately and isolate the outlier source if necessary.
