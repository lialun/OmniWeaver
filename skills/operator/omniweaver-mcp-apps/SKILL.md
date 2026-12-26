---
name: omniweaver-mcp-apps
description: Author, debug, audit, or operate OmniWeaver applications (accounts, browser, search, ingest_sdk, ingest, repair, discover, agent, pipeline, op_enrich, op_cluster, datasets, notify, pages, and user/topic apps), site login drivers, search providers, protocol adapters, data sources, discovery missions, workflows, datasets, notification channels, and standalone topic pages via the OmniWeaver MCP server.
---

# OmniWeaver Applications & Configuration Records (MCP Workflow)

All upper-layer capabilities in OmniWeaver follow the **Linux `apt`-style Single-Package Ontology (`Application → Configuration Record`)** and **Object-Capability Virtual `import` Model**:

- **Application (`public.platform_apps`)**: The single unified package, ownership, runtime, installation, and uninstallation unit. Whether a builtin system engine (`accounts`, `browser`, `ingest`, `repair`, `discover`, `agent`, `pipeline`, `op_enrich`, `op_cluster`, `datasets`, `notify`, `pages`), a 100% stateless technical library (`library: true`, e.g. `ingest_sdk`, with zero tables/UI/writes), a pure-Skill package, a pure-config/topic app (`topic_ai_intel`, etc.), or the protected default user container (`workspace`, displayed as **「自定义应用」**), every unit is an **App** owning its `manifest.tables`, `data/files/apps/<appId>/`, `<appId>_*` / `<appId>:*` Vault namespace, `skills/*.md`, and `<appId>.*` events. Apps have no disabled/toggle state — only install/create and two-step uninstall (`app_uninstall_preview` → `app_uninstall`).
- **Configuration Record (`public.platform_records` pointer + governed `app_data` row)**:
  - Site login drivers → `accounts` (`account_sites` via `accounts.register_site`);
  - Search engine providers → `search` (`search_providers` via `search.providers_save`; runtime health & cooldown state lives separately in `search_provider_states`);
  - Collection protocol adapters & data sources (Pull / Stream / Universal `type: "push"`) → `ingest` (`ingest_adapters` via `ingest.adapters_save`, `ingest_sources` via `ingest.sources_save`; runtime state lives separately in `ingest_source_states`);
  - Source discovery missions → `discover` (`discover_missions` via `discover.missions_save`; runtime state lives separately in `discover_mission_states`);
  - Data workflows → `pipeline` (`pipelines` + `pipeline_nodes` via `pipeline.save` / `pipeline.node_save`; runtime cursor lives separately in `pipeline_states`);
  - Structured topic/app datasets → `datasets` (`datasets_meta` + `ds_<key>` native PG table with `extra jsonb` via `datasets.create` / `datasets.alter`);
  - Notification channels → `notify` (`notify_channels` + Vault secrets via `notify.channels_save`);
  - Topic & app UI pages → `pages` (`pages` HTML + `<script type="module">` via `pages.save`, mounted in sidebar AND standalone at `/p/<appId>/<pageId>`).

Always operate via the live `/mcp` server (`http://127.0.0.1:${PORT}/mcp` with `Authorization: Bearer ${API_TOKEN}`).

## 1. Mandatory SkillGate & Pre-Mutation Workflow

1. Discover apps and skills via `skills_list({})` and `apps_list({})`.
2. Read required Skills in the active MCP session before mutating:
   - `platform/engineering-principles` before `app_create` / `app_file_write`;
   - `platform/security-review` (6-item mandatory baseline + open-ended intent audit) when auditing apps for publishing;
   - `accounts/driver-authoring` before `accounts.register_site`;
   - `ingest/source-authoring` before `ingest.adapters_save` / `ingest.sources_save`;
   - `pipeline/pipeline-authoring` before `pipeline.save` / `pipeline.node_save` (always inspect `downstreamPipelines` via `pipeline.get` first!);
   - `datasets/dataset-authoring` before `datasets.create` / `datasets.alter` / `datasets.delete_dataset`;
   - `notify/channel-authoring` before `notify.channels_save` / `notify.channels_delete`;
   - `pages/page-authoring` before `pages.save` / `pages.delete_page`;
   - `discover/discovery-authoring` before `discover.missions_save`;
   - `agent/chat-ui-authoring` when contributing to `agent.channel` or `agent.tool_ui`;
   - `platform/prompt-and-skill-authoring`, `platform/declarative-ui-protocol`, and `platform/i18n-guide` when authoring prompts, skills, settings UIs, or localized app bundles;
   - `browser/browser-guide` before `browser.fetch_page` / `browser.test_engines`;
   - `search/search-guide` when querying web/news via `search.query`, and `search/provider-authoring` before `search.providers_save`;
   - `op_enrich/enrichment-guide` before `op_enrich.enrich`;
   - `op_cluster/clustering-guide` before `op_cluster.assign`;
   - `repair/self-healing-guide` before `repair.heal_source`;
   - `db_guide({})` before schema changes, and verify query plans via `db_explain`.

## 2. Two Collaboration Pillars & ZERO Hardcoding (OCP / DIP — Mandatory)

1. **ZERO Hardcoding, Unified Declarative Settings & Compile-Time Bans (OCP / DIP — Mandatory)**:
   - **Never hardcode adapter parameters, browser engine lists, or pipeline IDs**: Adapters export `describe() => { capabilities, settingsSchema }` (SSOT for both UI rendering and `ingest.sources_save({ settingsPatch })` server validation); browser engine selectors read dynamically from `browser.list_providers()`; processing switches query declarative node metadata (`config_json.settingsLabel`) rather than hardcoded workflow IDs.
   - **Compile-time bans in app `ui/*.html`**: NEVER hardcode `window.omni.action('<otherApp>.*')` (`CROSS_APP_UI_ACTION_FORBIDDEN`) OR `window.omni.navigate('app:<otherApp>:...')` (`CROSS_APP_UI_NAVIGATE_FORBIDDEN`)! Cross-app UI collaboration (including AI model / notification channel switchers & AI assistant entry buttons) MUST use declarative `extensionPoints` (`ingest.item_card` domain-free `groupKey/badges/callouts/transforms/drawers/actions`, `ingest.source_settings`, `ingest.source_actions`, `pipeline.inspector_actions`, `discover.toolbar_controls`, `agent.channel`, `agent.tool_ui`, `agent.ai_consumer` via `window.omni.runAction` / `mountControls` / `extensionBlocks` / `mountSections`), `window.omni.openModal`, or `<script type="module">` virtual `import`. Every clickable extension action follows the unified `OmniActionSpec` (`{ action, input?, pendingLabel? } | { modal: { appId, entry, params? } } | { navigate: { route, params? } }`).
   - **Infrastructure Capability Provider Governance Pattern (`agent`, `browser`, `accounts`, `notify`, & future providers)**:
     - Discover all calling apps & configuration records with 100% AST precision via `ctx.graph.dependents({ includeOwnedRecords? })` (NEVER scan other apps' code with `LIKE`!).
     - Identify the runtime caller via unforgeable `ctx.caller` (`{ kind, id, appId, recordId?, hostApp? }`) for per-caller policy routing (`agent_routes`, `notify_routes`) and usage/health attribution (`agent_usage`, `browser_usage`, `notify_deliveries`) — callers never need to hand-write `callerModule`.
     - Inject inline policy selectors (`select / badge / action`) into consumer toolbars/inspectors via standard `{ controls: [...] }` blocks rendered by `window.omni.mountControls(...)`, requiring zero proxy actions in consumer apps.
   - **Unified Declarative Settings Protocol (Instant Auto-Save)**:
     - Global settings (`contributes.settings[]`): ordinary config forms MUST use `action` returning `{ sections: DeclarativeSettingsSection[] }` (rendered natively by Web Shell with Apple/Linear instant auto-save; zero mismatched iframes); use `entry` HTML iframes strictly for rich interactive studios (AI usage charts, login studio, browser benchmark lab, notification tester).
     - Standard field kinds: `toggle | segmented | select | number | duration | text | secret | info | action` (with optional `confirmAction` or declarative `navigate: { route, params }`), conditional logic `visibleWhen` / `disabledWhen`, `advanced: true` folding, and semantic `slot` placement (`general / schedule / preferences / auth / network / processing / reliability / automation / assistant`).
   - **Never branch on hardcoded sibling/downstream names**: uninstalling any optional app (including `agent`, `repair`, `op_enrich`, `op_cluster`) must cleanly remove its UI contributions with zero dead links and zero errors.
2. **Virtual `import` (Backend `.ts` & Frontend `<script type="module">`)**:
   - Call apps via `import { query, upsert } from '@omniweaver/apps/datasets'`;
   - Reference configuration records via `import signalsDs from '@omniweaver/records/datasets/dataset/ai_signals'` (yields `RecordHandle`; automatically registers `platform_edges` dependency and `/p/:appId/:pageId` RPC allowlist).
   - Never execute cross-app raw SQL (`TABLE_NOT_OWNED`); reserve `ctx.actions.call` strictly for dynamic tool routers (`agent` / MCP).
3. **8-Field Standard Pub/Sub & Per-Subscriber Connection-Pool Concurrency**:
   - Envelope: `{ id, time, type, app, record, origin, trace, data }`.
   - Outer header filters (`type`, `app`, `record`, `origin`) create DAG edges; `data.*` filters perform runtime per-message matching without coupling to specific sources.
   - Intra-workflow nodes run sequentially in memory and support **declarative node-level partitioned concurrency & locks** (`concurrencyKey: 'none' | 'global' | 'origin' | '<fieldPath>'`, `concurrencyLimit: 1..512`, `onConflict: 'queue' | 'drop' | 'passthrough'` — never hand-roll local `Map<string, Promise>` locks inside node code!); inter-workflow chaining runs via `pipeline.completed` with per-workflow `concurrency` (default `32`) + FIFO memory `bufferSize` (default `4096`).
   - Per-source processing admission uses the **Nullable Lazy Decision Pattern** (`null` defaults to closed/no-op → `origin`-serialized node checks DB sample sufficiency → persists `true | false`, editable identically via `ingest.source_settings`).
4. **Files & Media Archiving**:
   - Every app writes strictly into `data/files/apps/<appId>/` (real OS directory trees, zero `.json` sidecars). Ingest archives raw media 1:1 into isolated per-source, per-date directories `apps/ingest/sources/<sourceId>/<YYYY-MM-DD>/<file>` (metadata stored inline in `ingest_items.attachments_json`), served via `/files/apps/ingest/sources/...`.
   - Downstream workflows copy media into their own app directory (`data/files/apps/<appId>/<custom-tree>`) by obtaining a signed `FileGrant` from `ingest.grant_attachment({ relPath })` and calling `ctx.files.importFrom(grant, targetRelPath)`.

## 3. Domain Guardrails (`accounts`, `browser`, `ingest`, `agent`, `op_*`, `datasets`, `notify`, `pages`)

- **Unified Language Standard & Language-Agnostic Algorithms (Mandatory)**: ALL AI-facing artifacts (prompts, MCP tool/param descriptions, skill titles/`whenToUse`/`.md` bodies) MUST be written in crisp **English**. All user-facing text (UI HTML, `manifest.name`/`description`, `contributes`, notifications, settings schemas) uses extensible BCP-47 i18n (`locales/en.json`, `locales/zh-CN.json`, `ctx.t(...)`, `ctx.localize(...)`, `window.omni.i18n` — never binary `isEn ? ... : ...` or hardcoded `'zh-CN'` in `toLocaleString`). Text processing, summary deduplication (`ingest_sdk.sanitizeDistinctSummary`), and UI progressive unveiling (`scrollHeight`) MUST be 100% language-agnostic in a single SSOT—NEVER hardcode natural-language phrase regexes (e.g. `阅读全文|Read more`), per-language lookup tables, or duplicate heuristics in frontend HTML.
- **`accounts` & `browser`**: Two-stage login detection (logged-in-only cookies + primary domain first + real `Who-Am-I` `driver.verify()`), `mergeCookieCredentials`, `transient: true` on network/429/5xx, sole Login Studio `accounts/ui/connect.html` via `window.omni.openModal({ appId: 'accounts', entry: 'ui/connect.html', params })`, and explicit `provider: 'obscura' | 'chrome' | 'cdp'` (`browser.test_engines` defaults `screenshot: false` to prevent token bombs; always use `browser.fetch_page`, never legacy `fetchPage`).
- **`ingest`, `repair` & `discover`**: Raw source fidelity (`summary: null` when origin has no separate native excerpt — never `.slice()` body text), staged persistence (`listed -> ready / failed`, emitting `ingest.item.listed` on list insert and `ingest.item.ready` only when ready; downstream pipelines subscribe strictly to `ingest.item.ready`), zero hardcoded ceilings in adapters/runners (conservative defaults in `describe().settingsSchema` with `min: -1` unlimited + per-call `run_source({ configOverrides })`), dual-mode pagination (`cursor` single-page return or `scroll` `emitPage` callback), independent re-entrant `enrich()`, unified in-memory anti-bot traffic guard (`acquireTrafficGuard`) + dual-lane scheduler (high-priority List lane + slot-reserved newest-first Auto-Enrich lane + `inFlightEnrich` dedupe + `ingest.enrich_pending` / public `ingest.items_lookup`), pure retention (expired items deleted regardless of `enrich_status`; full scans prompt `needsConfirmation: 'retention'` when effective `retention_days > 0`), dual semantic hash vs. volatile `metrics` / `extra.view.metrics` split, explicit `allowAnonymous` + `anonymous | pool | pinned` 2D Water-Filling scheduling, direct $O(1)$ per-source/per-date physical file deletion + anti-recollect cutoff, minimalist universal `type: "push"` (`parsePush` code or raw JSON/text with per-source Vault token and optional `alreadyEnriched`), read-only `ingest.preview_candidate` dry-run sandbox, headless `repair` (unified `repair.heal_source` single entry for both manual clicks and background auto-healing, directly reusing `ingest.*`/`accounts.*`/`browser.fetch_page` public tools + `repair/self-healing-guide` Skill, persistent `agent_conversations.system_prompt` anchors, and `conversationId`-scoped live streaming) and `discover` (4-step feed sniffing & real-sample discovery; no standalone sidebar entry) transparently presented in `agent`'s localized Auto Repair and Discovery channels.
- **`agent`, `op_enrich` & `op_cluster`**: Per-endpoint concurrency bulkheads + `429 Retry-After` backoff + uncached vs. cached (`cache_read_tokens`) usage telemetry; single-call `op_enrich` (`<= 1` `fast` call for translation + summary + piggyback category/tags, skipping standalone tag-only calls on same-language short flashes); `op_cluster` 100% independent of upstream translation/summary using `Qwen3-Embedding-0.6B` (with `builtinDeployed` detection, auto-calibrated grey-zone gates, and 3-state `lead / redundant / upgrade` emission so brief breaking flashes emit immediately, duplicate reposts are suppressed, and later deep-dive reports pass through to upgrade downstream datasets).
- **`datasets`, `notify` & `pages`**: Merge related entities into single datasets using `extra jsonb` + `datasets.alter` (anti-table-explosion) and `EXPLAIN`-verified indexes; keep notification webhooks/keys in Vault (`notify_ch_*`) with `idempotencyKey` deduplication; ensure responsive multi-resolution pages (`<768px`, `768–1023px`, `>=1024px`) and dual-theme `--omni-*` compliance (`:root` + `:root[data-theme="dark"]`, `--omni-accent-solid` for solid CTAs, `--omni-*-border` for tinted borders — never lock pages to a hardcoded dark-only or light-only background) working both in the Web Shell sidebar and standalone at `/p/<appId>/<pageId>`.
