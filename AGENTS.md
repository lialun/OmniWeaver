# OmniWeaver repository instructions

## Non-Negotiable Engineering Rules & Core Design Patterns

1. **ZERO compatibility code — do it right in one shot (绝不写任何兼容代码，一步到位做到最好)**:
   - NEVER add backward-compatibility layers, legacy shims, compatibility adapters, fallback branches, or deprecated aliases — neither in the Platform Base nor in upper-layer apps, adapters, drivers, workflows, or pages.
   - Internal implementations refactor cleanly in one shot and delete dead code completely; external public contracts (`public: true` Action schemas, standard event `data` schemas, `recordTypes`, `extensionPoints`) use Semantic Versioning (`manifest.version`).
2. **KISS, SOLID, Occam's Razor & Classic Software Design Patterns**:
   - **Microkernel Pattern (`apps/server/src/kernel/`)**: Keep the base microkernel 100% business-free (Principal & capabilities, `apt`-style dependency DAG `platform_edges`, virtual app/record compiler, single-owner table & file isolation, 8-field Pub/Sub event bus, `/files` streaming media gateway, `/p/:appId/:pageId` standalone page host, and dual `/mcp` + `/api/mcp` gateways). Do not introduce ORMs, external message queues (Kafka/Redis), heavy DinD/gVisor sandboxes, DI containers, or shared frontend UI component libraries.
   - **Object-Capability Model (Virtual `import` = Call + DAG Edge + Capability Grant)**:
     - Cross-app call: `import { ... } from '@omniweaver/apps/<appId>'` (works identically in backend `.ts` and frontend `<script type="module">`);
     - Cross-record reference: `import ref from '@omniweaver/records/<appId>/<recordType>/<recordKey>'` (yields a read-only in-memory `RecordHandle`; no redundant host-app import required; target APIs accept `RecordHandle`, never raw hand-concatenated ID strings);
     - Zero self-declared `manifest.permissions`: capabilities derive strictly from principal ownership (`app`, `record@app`, `page@app`) and verified virtual `import` edges.
   - **Declarative Single Source of Truth (SSOT) & Definition vs. State Separation**:
     - App tables are declared exclusively in `manifest.tables` (idempotently evolved on save; no raw `db_table_create`/`db_table_alter` tools); dynamic topic/workflow tables are managed exclusively as `datasets` records (`ds_<key>` + `extra jsonb`);
     - Runtime dependency DAG (`public.platform_edges`) is computed dynamically on save from virtual `import`s, form `ref` fields, and outer Pub/Sub subscription headers; containment edges (`via IN ('uses', 'contains')`) and self-edges (`from === to`) never trigger cycle errors;
     - Strictly separate pure configuration tables (`ingest_sources`, `pipelines`) from high-frequency runtime cursor/state tables (`ingest_source_states`, `pipeline_states`) so every configuration record (+ `childTables`) supports generic whole-row revision snapshots, rollbacks, and exports.
   - **Linux `apt`-Style Single-Package Ontology (`Application → Configuration Record`)**:
     - **Application (`public.platform_apps`)**: The single unified package, runtime, ownership, installation, and uninstallation unit. Whether a system domain engine (`accounts`, `browser`, `ingest`, `repair`, `discover`, `agent`, `pipeline`, `op_enrich`, `op_cluster`, `datasets`, `notify`, `pages`), a 100%-stateless shared library (`library: true`, e.g. `ingest_sdk` — zero tables, zero UI, zero file/secret/event writes), a pure-Skill package, a pure-config/topic app (`topic_ai_intel`, etc.), or the protected default custom container (`workspace`, displayed as **「自定义应用」**), every unit is an **App** with its own `manifest.json`, optional code/UI/skills/tables, isolated `data/files/apps/<appId>/` directory, and `<appId>:*` / `<appId>_*` Vault namespace. Apps have NO disabled/toggle state — only install/create and two-step uninstall (`confirmToken` + reverse-dependency DAG check; protected apps cannot be uninstalled). Never enforce structural boundaries by app ID prefixes.
     - **Configuration Record (`public.platform_records` pointer + host `app_data` row)**: Site login drivers (`account_sites`), collection adapters (`ingest_adapters`), data sources (`ingest_sources`), discovery missions (`discover_missions`), workflows (`pipelines` + `pipeline_nodes`), datasets (`datasets_meta`), notification channels (`notify_channels`), and pages (`pages`).
   - **Open-Closed Principle, Dependency Inversion & ZERO Hardcoding (OCP & DIP — MANDATORY)**:
     - **ZERO business/field/cross-app hardcoding anywhere in host apps or UI**: NEVER hardcode static allowlists/dictionaries of adapter/record parameters (e.g., `config_json` key maps), browser engine lists (`chrome/obscura/cdp` — fetch via `browser.list_providers()`), workflow IDs (`base_ingest`), or branch on hardcoded app/node names (`id.includes('enrich')`). Records/adapters MUST export declarative metadata (`describe() => { capabilities, settingsSchema }`), and host frontends + backends share that single SSOT schema for rendering and server-side validation (`settingsPatch`).
     - **Compile-time ban on hardcoded cross-app UI actions & navigation (`CROSS_APP_UI_ACTION_FORBIDDEN` & `CROSS_APP_UI_NAVIGATE_FORBIDDEN`)**: App `ui/*.html` files MUST NOT call `window.omni.action('<otherApp>.*')` OR `window.omni.navigate('app:<otherApp>:...')`. Cross-app UI collaboration (including AI assistant entry buttons) MUST use declarative `extensionPoints` & `contributes` (`platform.sidebar`, `platform.settings`, `ingest.item_card`, `ingest.source_settings`, `ingest.source_actions`, `pipeline.inspector_actions`, `agent.channel`, `agent.tool_ui` via `window.omni.extensionBlocks` / `mountSections`), unified modals (`window.omni.openModal`), or virtual `import` inside `<script type="module">` for genuine hard dependencies.
     - **Platform Unified Declarative Settings Protocol (Instant Auto-Save)**:
       - Global System Settings (`contributes.settings[]`): ordinary config forms MUST use `action` returning `{ sections: DeclarativeSettingsSection[] }` rendered natively by the Web Shell (`apps/web/src/settings-renderer.ts`) with Apple/Linear grouped rows and instant auto-save (reserve `entry` iframes strictly for rich multi-pane interactive studios like AI usage charts, browser benchmark lab, login studio, or notification tester).
       - Standard field contract (shared across global settings, `ingest.source_settings`, and `describe().settingsSchema`): `kind` in `toggle | segmented | select | number | duration | text | secret | info | action` (supporting two-step `confirmAction` and declarative `navigate: { route, params }`), conditional logic `visibleWhen` / `disabledWhen`, power-user folding `advanced: true`, and semantic `slot` ordering (`general / schedule / preferences / auth / network / processing / reliability / automation / assistant`).
     - **Concrete KISS / SOLID / Occam's Razor Anti-Pattern Bans (MANDATORY)**:
       - **Single Entry Path (No Manual vs. Auto Fork)**: Never split the same business capability into two parallel execution paths (e.g., manual UI click bypassing the domain app while background triggers call it). Manual and automatic triggers MUST share one canonical backend action (`async: true` when UI wants immediate return).
       - **CQRS — Command vs. Read-Only Route Separation**: URL query parameters and `window.omni.navigate(...)` MUST carry only read-only view identifiers (e.g., `channel`, `conversationId`). NEVER pass commands, `autoSend=true`, `invokeAction`, or giant prompts in URLs to auto-execute side effects on page load.
       - **Long Tasks = Sync Create + Async Run + Subscribe by Object ID**: For multi-second/AI tasks, create the persistent record & conversation thread synchronously (<100ms), run execution asynchronously in the background, return `{ conversationId, navigate }`, and stream live progress on a stable object-scoped topic (`agent.stream.<conversationId>` + in-memory `activeRun` snapshot) so manual clicks, refreshes, and background auto-runs share 100% identical UX.
       - **System vs. User Message Separation**: Never hide internal workflow instructions or IDs via frontend tricks or duplicate DB columns; put persistent object anchors in `agent_conversations.system_prompt`, per-turn workflow rules in `chat_send.systemInstruction`, and keep `role: 'user'` messages concise and human-readable.
       - **Reuse Before Adding Tools**: Before adding a new `public: true` Action, audit existing public actions across all apps; never wrap existing CRUD/preview/run actions into redundant domain-specific proxies.
     - **Mandatory Pre-Mutation 5-Question Check**: Before editing any host UI, flow, or contract, verify: (1) Adding a brand-new adapter/app requires **0 edits** to the host; (2) Uninstalling any non-dependent app (including `agent`, `repair`, `op_enrich`, `op_cluster`) cleanly removes its contributed UI with **0 dead links and 0 errors**; (3) Every configurable field's label, bounds, and conditional visibility comes from declarative contracts, never a hardcoded frontend map; (4) No duplicate manual/auto or UI/backend execution paths exist for the same business action; (5) No URL/navigation parameter triggers a write side effect on page load.
     - Upper-layer logic targets abstract `agent` logical slots (`smart` / `fast` / `embedding` with per-endpoint concurrency bulkheads & `429` exponential backoff), never hardcoded vendor models.
3. **Strict contract quality, English-only AI artifacts & BCP-47 i18n**:
   - Native PostgreSQL `app_data` tables MUST follow `snake_case`, mandatory table/column comments, explicit primary key, and `EXPLAIN`-verified indexes; runtime `ctx.db` blocks cross-app SQL with `TABLE_NOT_OWNED`.
   - **Unified English-Only Standard for AI-Facing Artifacts (MANDATORY)**: ALL MCP instructions, tool titles/descriptions, JSON Schema/Zod parameter descriptions, Skill `title`/`whenToUse`/Markdown bodies, and embedded LLM `system`/task prompts MUST be written in crisp, idiomatic English. Inside English system prompts, explicitly instruct the model to write user-facing output in the active user locale (`ctx.locale`).
   - **Extensible BCP-47 Plugin i18n**: ALL user-facing UIs, settings, notifications, conversation titles, and tool step summaries MUST use BCP-47 `locales/<tag>.json` packs (`ctx.locale`, `ctx.t`, `ctx.localize`, `window.omni.i18n`, `LocalizedText = string | Record<BCP47, string>`). Never close language types to `'zh' | 'en'`; always rely on the 8-step non-empty fallback chain so partially translated plugins never render blank text.
   - Every `manifest.json` `actions[].inputSchema` with properties MUST set `"additionalProperties": false`, include clear English `description` on every parameter, declare `items` on every array property, and specify explicit `required` (`public: false` by default). Every Skill MUST follow the 5-part template in `platform/prompt-and-skill-authoring`.
   - Never commit secrets, cookies, tokens, host paths, or `.env` files. Store runtime credentials in encrypted Vault (`public.platform_secrets`, namespaced `<appId>_*` or `<appId>:*`).

## Key Paths

| Path | Responsibility |
| --- | --- |
| `apps/server/schema.sql` | Platform SQL schema (`public` platform/registry tables + `app_data` business schema) |
| `apps/server/src/kernel/` | Microkernel (`ids.ts`, `principal.ts`, `graph.ts`, `records.ts`, `files.ts`, `audit.ts`) |
| `apps/server/src/db/service.ts` | Native PG `app_data` governance, declarative table sync, `TABLE_NOT_OWNED` guard, read-only `browseTable`, `EXPLAIN` |
| `apps/server/src/events/bus.ts` | 8-field standard envelope Pub/Sub bus + per-subscriber connection-pool concurrency (`32`) & FIFO memory buffer (`4096`) |
| `apps/server/src/apps/` | Unified App contracts, TS + `esbuild` virtual `import` compiler (backend + HTML `<script type="module">`), hot-reload runtime, lifecycle & uninstall service |
| `apps/server/src/mcp/` | Development IDE-MCP (`/mcp`, `dev-server.ts`) & Business MCP Gateway (`/api/mcp`, `app-gateway.ts`) |
| `apps/server/src/http/server.ts` | REST API, SSE, `/files/apps/:appId/*` HTTP 206 Range streaming gateway, `/p/:appId/:pageId` standalone public site host |
| `apps/web/src/` | Web Shell (`main.ts` URL routing + sidebar, `apps-view.ts` unified App Management & Detail Modal, `table-viewer.ts` Navicat-style read-only table inspector, `settings-renderer.ts`, `bridge.ts`, `shell.css`) |
| `skills/` | Canonical developer & operator Skills (`npm run skills:sync` mirrors into `.agents/skills` & `.claude/skills`) |
| `docs/` | VitePress open-source documentation site |

## Collaboration Pillars, Runtime Guardrails & Security Review

1. **Mandatory SkillGate before mutations** (enforced equally on `/mcp` and `/api/mcp`):
   - Read `platform/engineering-principles` before `app_create` / `app_file_write`;
   - Read `platform/security-review` (6-item mandatory baseline checklist + open-ended intent consistency audit) when reviewing packages for publishing/store submission;
   - Read `accounts/driver-authoring`, `ingest/source-authoring`, `pipeline/pipeline-authoring`, `datasets/dataset-authoring`, `notify/channel-authoring`, or `pages/page-authoring` before mutating their respective records;
   - Read `db_guide({})` and verify query plans via `db_explain`.
2. **8-Field Standard Pub/Sub Envelope & Connection-Pool Concurrency**:
   - Every event carries `{ id, time, type, app, record, origin, trace, data }` (7 mandatory framework header fields + 1 free-form `data` payload; `id` serves as end-to-end `trace_id`).
   - Subscribing to outer header fields (`type / app / record / origin`) automatically creates DAG edges in `platform_edges`; subscribing to `data.*` predicates performs per-message runtime filtering without coupling to specific sources.
   - Each subscriber/workflow runs an independent in-memory concurrency lane (default `concurrency: 32`, `bufferSize: 4096` FIFO memory buffer; zero micro-batching, zero DB queue state in `pipeline_runs`). Individual workflow steps (`pipeline_nodes`) use declarative partitioned locks/semaphores (`concurrencyKey: 'none' | 'global' | 'origin' | '<fieldPath>'`, `concurrencyLimit`, `onConflict: 'queue' | 'drop' | 'passthrough'`) rather than hand-rolled in-code locks; data-dependent admission switches use nullable lazy initialization (`null` [default off] → DB sample sufficiency check → persisted `true | false`); `ingest` uses staged persistence (`listed -> ready / failed`, emitting `ingest.item.listed` and `ingest.item.ready`), zero hardcoded ceilings (conservative defaults + `-1` unlimited + `configOverrides`), dual-mode pagination (`cursor` / `emitPage`), a unified in-memory anti-bot traffic guard + dual-lane scheduler (high-priority List lane + slot-reserved newest-first Auto-Enrich lane), pure retention with full-scan `needsConfirmation: 'retention'` pre-checks, and separates pure semantic `content_hash` from volatile `metrics` refreshes so engagement/rank updates never re-trigger downstream AI pipelines.
3. **File Isolation & Independent Physical Copy (`ctx.files` + `/files`)**:
   - Every app writes strictly to `data/files/apps/<appId>/` (real OS directory trees, **zero sidecar `.json` metadata files**).
   - Cross-owner archiving uses owner-issued signed `FileGrant` + `ctx.files.importFrom(grant, targetRelPath)` performing independent physical file copy (`fs.copyFile`), served via `/files/apps/<appId>/<relPath>` with HTTP 206 Range & ETag support.
4. **Actions, Triggers, Auth & UI Rules**:
   - `actions` named exports take `(ctx: AppContext, input: T)`; `triggers` (`events / cron / webhooks / daemons`) `default export` takes `(ctx: AppContext)` only (reading `ctx.input` and honoring `ctx.signal`).
   - Keep two-stage `Who-Am-I` verification, `mergeCookieCredentials`, `transient: true` network/429/5xx protection, explicit `allow_anonymous` + 3-mode auth (`anonymous | pool | pinned`), and explicit `browser` `provider: 'obscura' | 'chrome' | 'cdp'` (no global default browser).
   - Enforce responsive layouts (`<768px`, `768–1023px`, `>=1024px`, `@container` cards), place boot-referenced DOM nodes before `<script>`, reuse `accounts/ui/connect.html` via `window.omni.openModal({ appId, entry, params })`, and use two-step preview + one-time `confirmToken` for all deletions/uninstalls.

## Verification

```sh
npm run check
npm test
npm run build
npm run docs:build
```
