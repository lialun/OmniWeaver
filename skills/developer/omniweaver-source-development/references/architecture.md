# Framework module reference

The shared boundary and artifact-location rules are owned by operator overview `references/architecture.md`; read that first. This reference locates framework implementation, not concrete provider code. `DESIGN.md`, `docs/development.md`, source and executable contracts describe current behavior. Do not duplicate the full SQL schema or an installed-adapter catalog here.

## Execution paths

Polling source execution loads a source snapshot, resolves registered `@omniweaver/adapters/<key>` imports from the database, compiles it with the current SDK contract/dependencies, runs it in Node/gVisor with registered capabilities, validates the complete result and commits through storage interfaces. Preview executes a temporary candidate and does not commit source/items/run. It can still perform requests, credential refresh and temporary asset writes.

External reports enter the server report service, which stores receipt/processing snapshots, runs a dynamic endpoint parser with bounded asset capability, applies each bound source's optional dynamic filter and commits selected items. There is no hidden polling collector. Auth events use the auth service and a fresh isolated execution with sealed references; sensitive computation has separate capability/resource grants. Code-backed processing tasks belong to server `tasks/`, not the collection runner.

## Owners and entry points

| Path                                                                            | Responsibility                                                                                                                                      |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/runtime/src/`                                                         | Compile contracts, isolated dependency installation/execution, workspace/capability/network grants, limits and cancellation; no collection business |
| `packages/collector-sdk/src/contracts/`                                         | Public declarations and runtime schemas                                                                                                             |
| `packages/collector-sdk/src/guest/`                                             | Serializable collector context, never host-object exposure                                                                                          |
| `packages/collector-sdk/src/host/`                                              | Generic HTTP/proxy/HTML/RSS/article/assets/browser/history implementations and capability assembly                                                  |
| `packages/collector-sdk/src/auth/`                                              | Generic auth contracts, guest API and schemas                                                                                                       |
| `packages/collector-engine/src/runner.ts`                                       | Database adapter preparation, compile/preview/execution and result validation                                                                       |
| `packages/collector-engine/src/`                                                | Source validation, scheduling, storage interfaces and failure classification                                                                        |
| `apps/server/src/bootstrap.ts`                                                  | Service/store/tool/HTTP/scheduler assembly                                                                                                          |
| `apps/server/src/source/`, `auth/`, `report/`, `repair/`, `research/`, `tasks/` | Owning business lifecycle, validation, locks and commits                                                                                            |
| `apps/server/src/persistence/`                                                  | PostgreSQL stores, encrypted credentials/settings and shared locks                                                                                  |
| `apps/server/src/ai/`                                                           | Shared tools, MCP adapter, AI SDK agent, scene Prompts and required guidance loading                                                                |
| `apps/server/src/http/`                                                         | Thin authenticated HTTP adapters                                                                                                                    |
| `apps/server/schema.sql`                                                        | Single schema definition                                                                                                                            |
| `apps/web/src/`                                                                 | Generic workbench, settings, login and Chat/task interaction                                                                                        |

MCP and executable processing tasks are implemented. Avoid copying old “not implemented” module lists from archived designs. Deployment guarantees must be verified from the current lock/store/startup paths; an in-memory mutex alone does not establish multi-instance scheduling safety.

## Data and browser lifecycle

Items are identified by `(source_id, external_id)`; `content_hash` represents a revision. A complete returned item replaces its collected fields. Persistence owns transactions; failure can save a run/log while rejecting its collected-item batch. Collector-defined pagination/checkpoints may use history or the source-scoped workspace; the engine does not impose a cursor protocol.

Browser scopes and credential injection are host-owned. Open only when needed, close pages/scopes on every terminal path and preserve configured external-CDP lifecycle. Cookie values stay hidden from ordinary dynamic code. HTTP and browser requests follow their documented host network policy, private-IP allowlist, redirects and proxy routing; inspect provider-specific browser guarantees before claiming subrequest enforcement. Do not use a browser or raw guest package as a way around denied destinations.
