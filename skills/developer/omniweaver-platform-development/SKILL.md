---
name: omniweaver-platform-development
description: Develop OmniWeaver's thin Microkernel Platform Base (apps/server, apps/web, docs) while keeping all domain logic in MCP-driven upper-layer apps and configuration records. Read before editing repository code in apps/ or docs/.
---

# OmniWeaver Microkernel Platform Base Development

OmniWeaver strictly separates the **business-free Microkernel Platform Base** (`apps/server`, `apps/web`, `docs`) from **MCP-driven upper-layer Applications and Configuration Records**.

## 1. Core Design Patterns & Non-Negotiable Boundaries

1. **Zero Compatibility Code**: Never add legacy shims, compatibility adapters, deprecated aliases, or fallback branches. Refactor internal code cleanly in one shot and delete dead code completely; version external public contracts via `manifest.version` (SemVer).
2. **Microkernel Pattern (`apps/server/src/kernel/`)**:
   - `ids.ts`: Canonical record ID (`<app>:<type>:<key>`) & `RecordHandle` parsing;
   - `principal.ts`: Principal identities (`system`, `app`, `record@app`, `page@app`) and Object-Capability enforcement;
   - `graph.ts`: Unified dependency DAG (`public.platform_edges`) with cycle prevention (ignoring containment `uses`/`contains` and self-edges), single-table-owner enforcement, least-privilege reverse-dependency self-inspection (`ctx.graph.dependents()`), and Linux `apt`-style reverse-dependency blockers & orphan detection;
   - `records.ts`: Pointer-only record registry (`public.platform_records`, `host_app`) + whole-row (+ `childTables`) revision snapshots/rollbacks (`public.platform_record_revisions`) + atomic outgoing-edge replacement;
   - `files.ts`: Per-app directory isolation (`data/files/apps/<appId>/`), zero sidecar `.json` files, signed `FileGrant` + independent physical copy `importFrom`, and `/files/apps/:appId/*` HTTP 206 Range + ETag streaming gateway;
   - `audit.ts`: Audit log (`public.platform_audit`).
3. **Unified App Subsystem & Object-Capability Virtual `import` (`apps/server/src/apps/`)**:
   - `contracts.ts`, `compiler.ts`, `runtime.ts`, `service.ts`: Single `public.platform_apps` lifecycle (no separate module layer, no disable/toggle state — only install/create and two-step uninstall with `confirmToken`; protected builtin apps and `workspace` cannot be uninstalled).
   - Both backend `.ts` and frontend HTML `<script type="module">` resolve `@omniweaver/apps/<appId>` and `@omniweaver/records/<appId>/<type>/<key>` (`RecordHandle`), simultaneously binding the call, recording the DAG edge, and granting runtime/standalone-page capability. Cross-app invocations automatically propagate unforgeable caller identity (`ctx.caller = { kind, id, appId, recordId?, hostApp? }`) across both app actions and `ctx.runtime.run(..., { recordId })` dynamic scripts.
   - Zero `manifest.permissions`; compile-time AST checks ban raw `fs`, `child_process`, `worker_threads`, `pg`, `process.env`, dynamic non-literal `import()`, invalid `@omniweaver/*` virtual imports (`INVALID_OMNIWEAVER_IMPORT`), hardcoded cross-app `window.omni.action('<otherApp>.*')` (`CROSS_APP_UI_ACTION_FORBIDDEN`), and hardcoded cross-app `window.omni.navigate('app:<otherApp>:...')` (`CROSS_APP_UI_NAVIGATE_FORBIDDEN`) inside app `ui/*.html`.
   - Never block apps by ID prefixes; enforce structural constraints (`library: true` must be 100% stateless; tables must belong to a single app via `manifest.tables` or `datasets`).
4. **8-Field Standard Pub/Sub Bus (`apps/server/src/events/bus.ts`)**:
   - Fixed envelope `{ id, time, type, app, record, origin, trace, data }`.
   - Each subscriber has an independent connection-pool concurrency lane (`concurrency` default `32`) + bounded FIFO memory buffer (`bufferSize` default `4096`), loop guard on `trace`, and graceful drain (no micro-batching, no DB queue state).
5. **Web Shell, Unified App Management, Read-Only Table Viewer & Declarative Settings (`apps/web/src/`, `apps/server/src/http/server.ts`)**:
   - Full URL routing (`pushState`/`popstate`), Light / Auto / Dark theme controller (`apps/web/src/theme.ts` with live iframe sync via `omni:theme` + standalone `/p/:appId/:pageId` sync), i18n semantic sidebar groups (`workbench / topics / content / data / apps`) + bottom divider system section (`应用管理 / 系统设置`).
   - `/apps` (`apps-view.ts`): Icon-free horizontal rows (user apps + `自定义应用` on top; collapsible `系统应用（N）▸` below), dynamic App Detail Modal (showing only present Tables / expandable Skills / Records / Dependencies; zero record counts), and two-step uninstall.
   - `/apps/:appId/tables/:table` (`table-viewer.ts`): Pure read-only Navicat-style data browser backed by `GET /api/db/tables/:table/rows` (fixed `40px` single-line rows, resizable columns, sticky first column, right Record Inspector Drawer for long/code fields).
   - Unified declarative `contributes.settings[].action` renderer (`apps/web/src/settings-renderer.ts` with instant auto-save, `visibleWhen`/`disabledWhen`, `advanced` folding, `confirmAction`, KPIs & status tables), unified cross-app inline control mount (`window.omni.mountControls(container, pointId, payload, options)` in `bridge.ts`), studio `entry` iframes, CSS-variables-only iframe injection, extensible BCP-47 multi-language & plugin i18n (`apps/server/src/apps/i18n.ts`, `GET /api/locales`, `window.omni.i18n`, 8-step non-empty fallback, automatic `window.__OMNI_APP_LOCALES__` injection), platform-backed storage shim (`app:${appId}`), and `/p/:appId/:pageId` standalone public site rendering with server-side virtual-import allowlists.
   - Dual MCP endpoints: `/mcp` (`dev-server.ts` for IDE/platform engineering, English-only) and `/api/mcp` (`app-gateway.ts` exposing `public: true` business Actions + English `SkillGate` pointing to `read_skill`).
   - Language split invariant: ALL prompts, MCP schemas/annotations, and skill files MUST be written in English; user-facing UI/labels/notifications follow the active BCP-47 locale.

## 2. Hard-Won Runtime & UI Invariants

- **Actions vs. Triggers Signatures**:
  - `actions` named exports take `(ctx: AppContext, input: T)`.
  - `triggers` (`events`, `cron`, `webhooks`, `daemons`) `default export` functions take `(ctx: AppContext)` only — read trigger payload from `ctx.input` (e.g. `(ctx.input as { event }).event.data`) and honor `ctx.signal` (`AbortSignal`) in `daemons`.
- **Responsive UI & Single-Source Modals**:
  - Adapt all views across Phone (`<768px`), Foldable/iPad (`768px–1023px`), and Desktop (`>=1024px`) with `100dvh` and `@container` cards, placing all boot-referenced DOM elements before `<script>`.
  - Open cross-app modals (such as `accounts/ui/connect.html`) exclusively via `await window.omni.openModal({ appId, entry, params })`.

## 3. Verification

```sh
npm run skills:sync
npm run check
npm test
npm run build
npm run docs:build
```
