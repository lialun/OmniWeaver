# OmniWeaver repository instructions

## Architecture & KISS principles

OmniWeaver is a minimal, stable, MCP-driven open-source data and application platform base.

- **Two core concepts only**: Native PostgreSQL tables in `app_data` (`apps/server/src/db/service.ts`) + unified Modules in `platform_modules` (`apps/server/src/modules/`).
- **Five atomic base capabilities**:
  1. Governed native PostgreSQL (`app_data` schema isolation, mandatory `snake_case`, table/column comments, primary key, auto `created_at`/`updated_at`, anti-pattern rejection, `db_explain` + `db_index_create`).
  2. Unified Module store & isolated TS sandbox (`packages/runtime`, cross-module `@omniweaver/modules/<id>` imports).
  3. Minimal in-memory Pub/Sub event bus (`apps/server/src/events/bus.ts`) + Cron/Event/Webhook triggers.
  4. Secure host connectors (encrypted `Vault` with host-side header injection, anti-SSRF HTTP Broker + DoH).
  5. Minimal Web Shell (`apps/web/src/`: sidebar & settings slots + right-side `sandboxed iframe` canvas with `window.omni` Bridge) + 22 orthogonal IDE-MCP tools (`apps/server/src/mcp/server.ts`).

Apply KISS and Occam's razor strictly:
- Do not reintroduce virtual table layers, external queues, ORMs, DI containers, workflow engines, or legacy compatibility shims into the base.
- Keep all business logic (collectors, adapters, workflows, dashboards) as upper-layer Modules developed via MCP.
- Dynamic module code and iframe UI are untrusted: never expose host Node objects, `public` tables, plaintext secrets, or `API_TOKEN` to guest code.
- Never commit secrets, cookies, tokens, host paths, or local `.env` files.

## Key paths

| Path | Responsibility |
| --- | --- |
| `packages/runtime/src/` | Generic TS compiler, Node/gVisor sandbox, limits and capability bridge |
| `packages/collector-sdk/src/host/` | Anti-SSRF HTTP Broker, DoH resolver, proxy support |
| `apps/server/schema.sql` | Single SQL schema (`public` 4 platform tables + `app_data` business schema) |
| `apps/server/src/db/service.ts` | Native PG `app_data` governance, DDL, index creation, `EXPLAIN`, safe SQL |
| `apps/server/src/events/bus.ts` | Minimal in-memory Pub/Sub event bus |
| `apps/server/src/modules/` | Unified Module contracts, cross-module compiler, sandbox runner & triggers |
| `apps/server/src/mcp/server.ts` | 22 orthogonal IDE-MCP tools |
| `apps/server/src/http/server.ts` | Authenticated HTTP API, `/hooks/:moduleId/:hookId` and `/mcp` |
| `apps/web/src/` | Minimal Shell (`main.ts`, `bridge.ts`, `shell.css`) |
| `docs/` | VitePress open-source documentation site |

## Verification

```sh
npm run check
npm test
npm run build
npm run docs:build
```
