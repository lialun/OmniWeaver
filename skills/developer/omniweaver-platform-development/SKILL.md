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
   - `contracts.ts`, `compiler.ts`, `runtime.ts`, `service.ts`, `package.ts`: Single-tier peer `public.platform_apps` / `registry/apps/<appId>/` lifecycle (no separate `system` vs `apps` tier, no disable/toggle state — only install/create and two-step uninstall with `confirmToken`; pre-installed apps declare `preinstalled: true`, install with `protected: false` on first boot via `preinstalled_seeded_apps` without force-reinstalling on reboot, and ONLY the internal `workspace` fallback container has `protected: true`).
   - Both backend `.ts` and frontend HTML `<script type="module">` resolve `@omniweaver/apps/<appId>` and `@omniweaver/records/<appId>/<type>/<key>` (`RecordHandle`), simultaneously binding the call, recording the DAG edge, and granting runtime/standalone-page capability. Cross-app invocations automatically propagate unforgeable caller identity (`ctx.caller = { kind, id, appId, recordId?, hostApp? }`) across both app actions and `ctx.runtime.run(..., { recordId })` dynamic scripts.
   - Zero `manifest.permissions`; compile-time AST checks ban raw `fs`, `child_process`, `worker_threads`, `pg`, `process.env`, dynamic non-literal `import()`, invalid `@omniweaver/*` virtual imports (`INVALID_OMNIWEAVER_IMPORT`), hardcoded cross-app `window.omni.action('<otherApp>.*')` (`CROSS_APP_UI_ACTION_FORBIDDEN`), and hardcoded cross-app `window.omni.navigate('app:<otherApp>:...')` (`CROSS_APP_UI_NAVIGATE_FORBIDDEN`) inside app `ui/*.html`.
   - Never block apps by ID prefixes or hardcode upper-layer app names (`pages`, `datasets`, `agent`) in the kernel; enforce structural constraints declaratively (`library: true` must be 100% stateless; dynamic physical tables declare `recordTypes[].dynamicTable`; standalone `/p/:appId/:pageId` delegates lookup to `platform.page_host`).
4. **8-Field Standard Pub/Sub Bus (`apps/server/src/events/bus.ts`)**:
   - Fixed envelope `{ id, time, type, app, record, origin, trace, data }`.
   - Each subscriber has an independent connection-pool concurrency lane (`concurrency` default `32`) + bounded FIFO memory buffer (`bufferSize` default `4096`), loop guard on `trace`, and graceful drain (no micro-batching, no DB queue state).
5. **Web Shell, Unified App Management, Read-Only Table Viewer & Declarative Settings (`apps/web/src/`, `apps/server/src/http/server.ts`)**:
   - Full URL routing (`pushState`/`popstate`), Light / Auto / Dark theme controller (`apps/web/src/theme.ts` with live iframe sync via `omni:theme` + standalone `/p/:appId/:pageId` sync), i18n semantic sidebar groups (`workbench / topics / content / data / apps`) + bottom divider system section (`应用管理 / 系统设置`).
   - `/apps` (`apps-view.ts`): 2-tab peer package view (`Installed` | `Marketplace`), dynamic App Detail Modal (showing only present Tables / expandable Skills / Records / Dependencies; zero record counts), and two-step uninstall.
   - `/apps/:appId/tables/:table` (`table-viewer.ts`): Pure read-only Navicat-style data browser backed by `GET /api/db/tables/:table/rows` (fixed `40px` single-line rows, resizable columns, sticky first column, right Record Inspector Drawer for long/code fields).
   - Unified declarative `contributes.settings[].action` renderer (`apps/web/src/settings-renderer.ts` with instant auto-save, `visibleWhen`/`disabledWhen`, `advanced` folding, `confirmAction`, KPIs & status tables, composing in `order` across all settings tabs including `general`, `mcp`, `vault`, and full-page studio tabs), unified `OmniActionSpec` executor (`window.omni.runAction(spec, options)`), universal context-driven capability extension points (`platform.consumer_controls`, `platform.object_settings`, `platform.settings_controls`, `platform.package_copilot`, `platform.package_copilot_ui`, `platform.auth_inspector`, `platform.page_host`), cross-app inline control mount (`window.omni.mountControls(container, pointIdOrArray, payload, options)` in `bridge.ts`), studio `entry` iframes, CSS-variables-only iframe injection, extensible BCP-47 multi-language & plugin i18n (`apps/server/src/apps/i18n.ts`, `GET /api/locales`, `window.omni.i18n`, 8-step non-empty fallback, automatic `window.__OMNI_APP_LOCALES__` injection), platform-backed storage shim (`app:${appId}`), and `/p/:appId/:pageId` standalone public site rendering with server-side virtual-import allowlists.
   - Unified MCP endpoint: `/mcp` (`dev-server.ts`, exposing platform engineering primitives, progressive `app_actions_list` / `app_action_call`, English-only schemas, and session `SkillGate` via `skills_read`).
   - Language split & language-agnostic processing invariant: ALL prompts, MCP schemas/annotations, and skill files MUST be written in English; user-facing UI/labels/notifications follow the active BCP-47 locale (never binary `isEn ? ... : ...` or hardcoded `'zh-CN'` in `toLocaleString`, and zero app-specific prose in base renderers like `settings-renderer.ts`); text deduplication, truncation filtering, and layout sizing MUST be 100% language-agnostic (Unicode `\p{L}/\p{N}/\p{Script=...}`, semantic density, structural containment, or DOM `scrollHeight` in a single backend/SDK SSOT — NEVER hardcoded natural-language phrase regexes like `阅读全文|Read more`).

## 2. Hard-Won Runtime & UI Invariants

- **Actions vs. Triggers Signatures**:
  - `actions` named exports take `(ctx: AppContext, input: T)`.
  - `triggers` (`events`, `cron`, `webhooks`, `daemons`) `default export` functions take `(ctx: AppContext)` only — read trigger payload from `ctx.input` (e.g. `(ctx.input as { event }).event.data`) and honor `ctx.signal` (`AbortSignal`) in `daemons`.
- **Responsive UI, Dual-Theme `--omni-*` Tokens & Single-Source Modals**:
  - Adapt all views across Phone (`<768px`), Foldable/iPad (`768px–1023px`), and Desktop (`>=1024px`) with `100dvh` and `@container` cards, placing all boot-referenced DOM elements before `<script>`.
  - Keep `THEME_VARS_STYLE` (`apps/web/src/bridge.ts`), `STANDALONE_PAGE_STYLE` (`apps/server/src/http/server.ts`), and `apps/web/src/shell.css` 100% synchronized. Never put white text on `--omni-accent` or `--omni-danger` (use `--omni-accent-solid` / `--omni-danger-solid` + `--omni-on-solid`), and use 3-tuple status tokens (`--omni-{ok|warn|danger|ai}` + `*-soft` + `*-border`).
  - Open cross-app modals (such as `accounts/ui/connect.html`) exclusively via `await window.omni.openModal({ appId, entry, params })`.

## 3. Verification

```sh
npm run skills:sync
npm run check
npm test
npm run build
npm run docs:build
```
