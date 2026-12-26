# OmniWeaver

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

**A data-driven personal application workbench built for the AI era.**

OmniWeaver provides a **business-free microkernel** on top of a single, unified peer-package ontology (**Application → Configuration Record**). Every capability—whether an official preinstalled engine (`accounts`, `browser`, `search`, `ingest`, `repair`, `discover`, `agent`, `pipeline`, `op_enrich`, `op_cluster`, `datasets`, `notify`, `pages`), a stateless shared library (`ingest_sdk`), a topic bundle, or the protected default user container (`workspace`)—is a first-class **App** under `registry/apps/<appId>/`. **Uninstall it and it is gone; install it and every capability appears cleanly.** Through a single unified **`/mcp` gateway** guarded by `SkillGate`, AI coding agents can author, verify, hot-reload, and evolve apps, sources, pipelines, datasets, notification channels, and standalone public pages without modifying the kernel or redeploying.

## Workbench Preview (Light / Dark Themes)

| Light Theme | Dark Theme |
| --- | --- |
| ![OmniWeaver Workbench Light](docs/public/screenshots/workbench-light.png) | ![OmniWeaver Workbench Dark](docs/public/screenshots/workbench-dark.png) |

## Key Features

- **Single-Tier Peer App Marketplace (`registry/apps/*`)**: No artificial split between system core and store apps. The 14 official packages ship with `preinstalled: true` and `protected: false`, obey `apt`-style reverse-dependency DAG checks on uninstall, and can be removed and reinstalled from the Marketplace (uninstalled preinstalled apps are tracked via `preinstalled_seeded_apps` and never force-reinstalled on restart).
- **Unified `/mcp` Gateway + `SkillGate`**: External AI clients (Claude Code, Cursor, Codex, etc.) generate a single Bearer token in **Settings → MCP Access** to connect to `http://<host>:8080/mcp`, progressively discovering actions (`app_actions_list → read_skill → app_action_call`) and safely evolving apps and configuration records.
- **Object-Capability Virtual `import` & Automatic DAG**: Backend `.ts` and frontend `<script type="module">` share isomorphic virtual imports (`@omniweaver/apps/<id>` and `@omniweaver/records/<app>/<type>/<key>`), automatically binding calls, maintaining `platform_edges`, and granting least-privilege capabilities. Local UI CSS (`<link rel="stylesheet" href="./...">`) is inlined and relative ES modules are bundled and recursively security-scanned at compile time.
- **Declarative Single-Owner Table Isolation & `datasets`**: App tables evolve declaratively via `manifest.tables` with strict `TABLE_NOT_OWNED` SQL isolation, a built-in read-only table inspector, and dynamic `datasets` warehouses (`ds_<key>` + `extra jsonb`).
- **8-Field Pub/Sub Event Bus & Concurrent Pipelines**: Standard `{ id, time, type, app, record, origin, trace, data }` envelopes flow through per-subscriber in-memory concurrency lanes (default `concurrency: 32`, `bufferSize: 4096` FIFO, zero DB queue churn), powering multi-task LLM enrichment (`op_enrich`) and calibrated cross-lingual clustering (`op_cluster`).
- **Isolated Physical Files & `/p/:appId/:pageId` Standalone Hosting**: Each app writes strictly inside `data/files/apps/<appId>/` with signed `FileGrant` physical copy and HTTP 206 Range streaming. Standalone public pages are delegated cleanly via the `platform.page_host` extension point (returning `404` when `pages` is uninstalled).

## Official Preinstalled Apps (14 Peer Packages)

| Category | Apps | Responsibility |
| --- | --- | --- |
| Connectivity | `browser`, `accounts`, `search` | Browser engine pool, connector-free account credential framework, and unified 2-in-1 search engine with 12 bundled search providers (plus lightweight built-in browser self-healing) |
| Ingestion & Self-Healing | `ingest_sdk`, `ingest`, `repair`, `discover` | Stateless SDK utilities (including Readability body extraction), protocol-only ingest engine (`rss_articles` & `web_search`), automatic failure repair, and continuous source discovery |
| AI & Pipelines | `agent`, `pipeline`, `op_enrich`, `op_cluster` | Multi-provider LLM gateway & usage console (`smart` / `fast` / `embedding` logical slots), event-driven DAG pipelines, enrichment, and cross-lingual clustering |
| Storage & Delivery | `datasets`, `notify`, `pages` | Dynamic datasets warehouse, multi-channel notifications, and standalone public topic page host |

## Quick Start (Single-File Docker Compose)

On Windows, macOS, Linux, or NAS, drop [`compose.yaml`](compose.yaml) into any directory and run:

```sh
docker compose up -d
```

This starts all three services out of the box:
- **`omniweaver`**: Single-port microkernel, Web Workbench, and unified `/mcp` gateway;
- **`db`**: PostgreSQL 17 + `pgvector` with automatic idempotent schema migrations;
- **`embedding`**: Local `Qwen3-Embedding-0.6B` multilingual embedding server with multi-mirror resumable downloads and SHA-256 verification.

Then:
1. Open **`http://127.0.0.1:8080`** in your browser.
2. Configure model providers and logical slots in **Settings → AI Models & Usage**.
3. Create a Bearer token in **Settings → MCP Access** and connect your AI client to `http://127.0.0.1:8080/mcp`.

See [Getting Started](docs/guide/getting-started.md) and [Self-Hosted Deployment](docs/operations/deployment.md) for external PostgreSQL or cloud embedding options.

## Development & Verification Commands

```sh
npm run check           # TypeScript type checks + module boundary audit
npm test                # Microkernel, sandbox, packaging, and modular UI tests
npm run build           # Full check + Web Workbench Vite build
npm run registry:index  # Rebuild registry/index.json marketplace catalog
npm run docs:dev        # Preview VitePress docs locally
npm run docs:build      # Build static VitePress docs site
```

## License

MIT
