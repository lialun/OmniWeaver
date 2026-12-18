# OmniWeaver repository instructions

## Non-Negotiable Engineering Rules

1. **ZERO compatibility code — do it right in one shot (绝不写任何兼容代码，一步到位做到最好)**:
   - NEVER add backward-compatibility layers, legacy shims, compatibility adapters, fallback branches, or deprecated aliases — neither in the Platform Base nor in upper-layer System Apps, adapters, drivers, or data sources.
   - When refactoring or migrating (e.g. migrating legacy adapters, login drivers, or data sources), ALWAYS rewrite cleanly onto the new native contract in one shot and delete obsolete code completely.
2. **Apply KISS and Occam's razor strictly**:
   - Do not introduce virtual table layers, heavy DinD/gVisor sandboxes, external queues, ORMs, DI containers, or workflow engines into the base.
   - Keep all business logic (`agent`, `browser`, `accounts`, `ingest`, independent login drivers, protocol adapters, data sources, dashboards) as upper-layer Modules developed via MCP.
   - Keep System Applications (`accounts`, `ingest`, etc.) purely generic and extensible: concrete site login drivers, protocol adapters, and data sources MUST be independent pluggable modules, never hardcoded inside a system app.
3. **Strict contract quality for AI**:
   - Native PostgreSQL `app_data` tables MUST follow `snake_case`, mandatory table/column comments, explicit primary key, and `EXPLAIN`-verified indexes.
   - Every `manifest.json` `actions[].inputSchema.properties` field MUST include a clear `description` and explicit `required` list. Actions are internal-by-default (`public: false`) and opt-in for external `agent`/MCP exposure (`public: true`).
4. **Secrets hygiene**:
   - Never commit secrets, cookies, tokens, host paths, or local `.env` files. Store runtime credentials in the encrypted Vault (`public.platform_secrets`).

## Architecture Overview

OmniWeaver is **「AI 时代，数据驱动的个人定制应用工作台」** — an ultra-thin, stable, MCP-driven open-source platform base running in a **non-privileged Docker container** with **in-process ESM plugin hot-reload**.

- **Two core concepts only**: Native PostgreSQL tables in `app_data` (`apps/server/src/db/service.ts`) + unified Modules in `platform_modules` (`apps/server/src/modules/`).
- **Five atomic base capabilities**:
  1. Governed native PostgreSQL (`app_data` schema isolation, mandatory `snake_case`, table/column comments, primary key, auto `created_at`/`updated_at`, anti-pattern rejection, `db_explain` + `db_index_create`).
  2. Unified Module store, in-process ESM hot-reload (`esbuild` + cross-module `@omniweaver/modules/<id>` imports) & internal `Module Actions` (`ctx.actions.call` + `public` visibility flag).
  3. Minimal in-memory Pub/Sub event bus (`apps/server/src/events/bus.ts`) + SSE `/api/events/stream` + Cron/Event/Webhook triggers.
  4. Encrypted `Vault` (`public.platform_secrets`) + optional global `PROXY_URL` setting (modules use native Node `fetch()` directly).
  5. Minimal Web Shell (`apps/web/src/`: sidebar & settings slots + right-side `sandboxed iframe` canvas with `window.omni` Bridge) + orthogonal IDE-MCP development tools (`apps/server/src/mcp/server.ts`).

## Key paths

| Path | Responsibility |
| --- | --- |
| `apps/server/schema.sql` | Single SQL schema (`public` 4 platform tables + `app_data` business schema) |
| `apps/server/src/db/service.ts` | Native PG `app_data` governance, DDL, index creation, `EXPLAIN`, safe SQL |
| `apps/server/src/events/bus.ts` | Minimal in-memory Pub/Sub event bus |
| `apps/server/src/modules/` | Unified Module contracts, TS diagnostics, in-process ESM hot-reload, `Module Actions` & triggers |
| `apps/server/src/mcp/server.ts` | Orthogonal IDE-MCP development tools |
| `apps/server/src/http/server.ts` | Authenticated HTTP API, `/api/actions`, `/api/events/stream`, `/hooks/:moduleId/:hookId` and `/mcp` |
| `apps/web/src/` | Minimal Shell (`main.ts`, `bridge.ts`, `shell.css`) |
| `docs/` | VitePress open-source documentation site |

## Verification

```sh
npm run check
npm test
npm run build
npm run docs:build
```
