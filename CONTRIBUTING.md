# Contributing to OmniWeaver

Start with [Overall Architecture & Design Philosophy](docs/guide/architecture.md), [Microkernel Overview](docs/base/overview.md), and [AGENTS.md](AGENTS.md) before proposing changes.

## Architectural Boundaries

1. **Pure Microkernel Base (`apps/server`, `apps/web`)**:
   - The base microkernel stays 100% domain-agnostic: Principal & object-capability enforcement, `platform_edges` dependency DAG, virtual `@omniweaver/apps/*` & `@omniweaver/records/*` compiler, single-owner `app_data` PostgreSQL table & `data/files/apps/` isolation, 8-field Pub/Sub event bus, `/files/apps/:appId/*` streaming gateway, `/p/:appId/:pageId` standalone page host, and dual `/mcp` + `/api/mcp` gateways.
   - Never add business domain logic, ORMs, external message brokers, DI containers, or backward-compatibility shims to the Platform Base.
2. **Upper-Layer Applications & Configuration Records**:
   - All functional domains (`accounts`, `browser`, `ingest_sdk`, `ingest`, `repair`, `discover`, `agent`, `pipeline`, `op_enrich`, `op_cluster`, `datasets`, `notify`, `pages`), site drivers, protocol adapters, data sources, workflows, datasets, notification channels, and topic pages are authored and evolved dynamically through `/mcp` (`SkillGate` enforced).
3. **Canonical Skills (`skills/`)**:
   - Edit canonical developer and operator Skills under `skills/` and run `npm run skills:sync` to mirror them into `.agents/skills` and `.claude/skills`.

## Local Setup & Verification

Requires Node.js `>= 24.12.0` and PostgreSQL 17 with `pgvector` (or Docker Compose):

```sh
npm ci --ignore-scripts
npm run skills:sync
npm run check
npm test
npm run build
npm run docs:build
```

Never commit secrets, cookies, tokens, `.env` files, host-specific paths, or runtime data snapshots.

## License

OmniWeaver is licensed under the [MIT License](LICENSE). Contributions are submitted under the same license.
