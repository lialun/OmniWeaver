# Skills and AI capability contract

Current implementation: `apps/server/src/ai/`. Roles have been removed. Source/auth/adapter code is a dynamic platform artifact; framework source changes belong to repository development.

## Owner-editable content

An owner can add scene-specific instructions and on-demand instance-* skills through settings_guidance_get/change. They are versioned and stored in the instance, cannot replace a built-in Skill ID or the base prompt, and grant no tools. The compiled tool registry is shared by internal Chat and MCP. platform_tools_find locates registered operations without reading business tables. platform_runtime reports the current deployment and scope of its metrics. A compact MCP client can call the same operations after discovery via platform_tool_call. Small-context Chat uses the same six discovery and dispatch tools and loads complete manuals through versioned resources. See [the operator entry points](mcp.md) for examples.

## Canonical content

- `skills/operator`: overview, topic-research, add-source, repair-source, source-auth, source-sdk.
- `skills/developer`: source-development, source-auth-development, source-sdk-development.
- `skills/operator/omniweaver-overview/references`: shared source semantics, research, SDK reference and error guidance. Source schema/types come from `platform_contract`, not copied historical limits.
- Root/local AGENTS files: initialization, architecture, paths and hard development constraints.
- The host loads shared rules and chat guidance from `ai/prompts/`. Installed application packages supply repair, research and topic instructions.

A Skill ID exists in exactly one category. Runtime clients only receive operator content. Generated `.agents/skills` and `.claude/skills` contain the union for repository agents and are gitignored. Do not add client-specific Skill directories or duplicate canonical content.

## Skill format and checking

Use [Agent Skills](https://agentskills.io/specification): name and description, optional standard metadata, focused instructions and references/assets/scripts when useful. No file-size/line-count rule is used for guidance quality.

The project uses string-valued metadata:

```yaml
metadata:
  omniweaver-tools: 'sources_get sources_preview sources_update'
  omniweaver-references: 'omniweaver-overview:references/source-standard.md'
```

These are documentation references, not permission grants. YAML is parsed with the same parser used by runtime readers. Checks reject duplicate IDs, malformed metadata, source directory/leaf symlinks, missing references, unsafe links, stale tool names and missing guidance decisions. Ordinary Markdown links remain valid; do not pass cross-Skill `../` paths to MCP. Read the named owner Skill and its internal relative path.

Each task Skill explains applicability, prerequisites, steps, success evidence, failure handling and important limits. Guidance quality is tested with task outcomes; it is not inferred from headings or byte count. A six-part task template is supplied by the development Skill; navigation need not use the same layout.

Interactive task management stays in the main task Skill. Background discovery loads topic-research's `references/research-method.md`; host-run repair loads repair-source's `references/diagnosis.md`. Both receive their scene Prompt and shared source standards without interactive save/run instructions. Topic-specific experience is scoped in references and read only for matching objectives. Required method references missing at runtime fail explicitly.

## Tools: one definition, two adapters

`ai/tools/index.ts` collects domain definitions from sources, auth, settings/adapters and browser. The definition owns name, description, input/output schema, annotations, handler and guidance. `tools/exposure.ts` classifies each relevant service method with `satisfies Record<keyof Service, Exposure>`.

- Internal chat exports JSON schemas for the model and invokes the shared validator/executor.
- MCP exposes the same definitions through Streamable HTTP `/mcp`.
- HTTP routes call the same business services. No MCP handler calls the host's REST routes.
- Platform `effect` explicitly records read/write of business data. Browser navigation and preview can have effect=read while readOnlyHint=false due to external or temporary effects.
- MCP `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` describe effects, not authorization.
- Registered handlers validate outputs too. JSON/schema errors are reported safely, without raw sensitive values.
- A failed collection run can be a successfully returned tool result; `run.status` determines collection success.
- Non-idempotent actions such as create/run/repair must not be blindly repeated after timeout.

A paired Token has owner access; there is no viewer Role or hidden read-only guarantee. Internal automatic repair has additional host-enforced tool and object restrictions, independent of prompts.

Topic discovery adds `research_open_page`, `research_guidance_draft`, `research_tasks_list/get/save/run`, `research_runs_get/cancel` and `research_candidates_save`. These share `apps/server/applications/research/host/lifecycle.ts`; background execution has its own host-enforced tool allowlist, task/browser ownership and timed execution. It cannot call arbitrary source/settings/auth writes. The host verifies new source proposals through the existing source service. Records, schedules and stopping behavior are described in [research-discovery.md](research-discovery.md). `platform_overview.capabilities.research` reports service availability; merely listing tools does not imply an older/mocked host supplies it.

The same service backs the workbench's topic discovery routes. Updates and deletes require the last reviewed task revision. Creation omits both taskId and revision. `research_tasks_save` accepts a full `input` or a `patch` containing `guidance` or `enabled`. Read older runs using `research_tasks_get.runOffset`. New runs record the guidance used at their start, executable search plans, observed pages and snapshots of findings. The host executes planned searches before collector authoring; canonical instructions and the live SDK are supplied directly. The investigation tool set excludes platform introspection. Guidance drafts require approval before the workbench saves or starts a run.

## Discovery

`platform_overview({})` returns version, time, statistics, dynamic capability availability, document index and `groups:[{id,title,when,tools}]`. Group membership comes from actual tool definitions. Names are available from tools/list and full schema from platform_tool_describe.

`context_bootstrap({})` accepts no role/task parameter and returns:

```ts
{
  base: string;
  skills: { id: string; description: string; content: string; files: string[] }[];
  requiredReferences: { skillId: string; path: string; content: string }[];
  contract: { tool: 'platform_contract'; summary: string };
  docs: { id: string; title: string; description: string }[];
  language: { code: 'zh' | 'en'; explicit: boolean; guidance: string };
}
```

The response contains all operator main instructions and the shared source standard. It does not recursively concatenate every reference or expose developer Skills. Internal Chat uses the same context plus chat.md. Required files missing/invalid cause explicit failure. An external client decides its own instruction priority; bootstrap is guidance, not a write precondition.

Internal Chat streams progress over `POST /api/agent/chat/stream` (SSE): `context`, `thinking`, `message`, `tool`, `done`, `error`. Reasoning deltas appear only when the provider returns them; tool events always carry name, status and duration. The non-streaming `POST /api/agent/chat` stays for simple clients and tests.

Budgets are layered: a generous safety backstop (40 model rounds / 120 tool calls, previously 8/20), a per-task token envelope (default 2M, `LLM_TASK_TOKEN_BUDGET`), a dead-loop detector (three identical consecutive tool executions), and the wall-clock timeout. Reaching any layer issues one final tools-disabled round asking for a structured handoff summary instead of `AGENT_TOOL_LIMIT`, so long discovery loops end with a summary instead of silently truncating. The wall-clock timeout still applies.

`skills_list({})` returns operator IDs, descriptions and files. `skills_read({id,path?})` defaults to SKILL.md, returns UTF-8 text, contentType and bytes, and refuses traversal and symlink escape. Use explicit owner ID for shared references.

Task prompts are generated from the operator Skill catalog: `omniweaver:<skill-id without the omniweaver- prefix>` (`omniweaver:overview`, `omniweaver:add-source`, `omniweaver:repair-source`, `omniweaver:source-auth`, `omniweaver:source-sdk`). Adding or renaming an operator Skill changes this list automatically; there is no separate prompt registry to maintain. Docs/Skill/item-body/assets resources are complementary transport surfaces. Role tools, Role resources and Role prompts are gone.

## Automatic repair

Eligibility remains a host decision: enabled model/autoRepair setting, supported classified failures, at least 2 consecutive failures spanning 4 hours, source/credential state and concurrency. Automatic attempts back off 12h → 3d → 7d → 30d (max 5), reset by success, user edits or a new failure code, and pause after unfixable/needs_user. Manual diagnosis can start from any failed run, including network, anti-bot and unknown failures; it is not limited by the automatic threshold or backoff.

The model returns a strict JSON union:

```json
{
  "outcome": "candidate",
  "diagnosis": "evidence and change",
  "code": "complete TypeScript module"
}
```

Or outcome needs_user/unfixable with diagnosis and no code. Markdown code-block extraction is not a supported output protocol.

Research uses a finite allowlist, at most eight research tool calls per repair, at most two candidates and one overall deadline. Only the target source can be inspected; research browser sessions are anonymous and task-owned. The model cannot save, delete, modify settings/credentials or shared adapters. The host compiles/previews and saves target collector code under its lock, then formally runs it without recursively triggering repair.

Repair records expose repairId, status, phase, sourceUpdatedAt, committed and runId. After save, committed remains true even if verification fails. Browser/login/running repairs are in memory; unavailable after restart is an unknown outcome, not proof that nothing changed.

## Regression and change process

`npm run check` validates references/guidance and architecture. `npm run test:ai` runs deterministic context, tools, chat, repair, MCP and Skill tests. `npm test` includes these. `npm run ai:contract:update` updates the reviewed fixture; intentional API changes require reviewing the resulting schema/annotation/guidance diff.

Mock LLM tests verify assembly, validation and execution boundaries. They do not prove real model understanding, real authentication or client QR rendering. Record live smoke evidence separately. No Prompt version service, hash cache protocol or generic evaluation framework is introduced.

Site account management uses `auth_sites_list` and `auth_sites_login` to group accounts and start new login drafts from saved installation policy, with `auth_connections_rename` changing only a local remark. Account views include approved usernames and masked credential summaries; names never replace verified identity keys. Referenced accounts cannot be deleted. These tools share AuthService with the Web routes.

After validating the driver's method and installation policy, the first launch through `auth_login_new` initializes the durable site default. It retains that configuration on failed or cancelled login, leaves existing defaults intact and creates no account before authentication succeeds. Use `auth_sites_list` to check whether **Add sign-in** is available.

Site authentication protocol details remain in [dynamic-auth-spec.md](dynamic-auth-spec.md). Historical capability/Role plans are in archive and do not override this file.

## Authentication identity boundaries

The authentication contract lives in the source-auth-development Skill reference linked by `docs/dynamic-auth-spec.md`. Optional `credentials.identify` resolves account metadata from an approved request or sealed observation, returning a typed resolved/unavailable result independently of credential verification; the host binds account/verification evidence to the exact candidate bundle and namespaces identity by authority/subject; it never replaces OAuth/OIDC security checks. Web, MCP and internal agents receive the same host-owned re-login decision when an established identity cannot be confirmed. Agents must present the choice rather than automatically submit identity reset. Advanced credential import exposes explicit `confirmIdentityReset`; connection/login views expose independent identity state. Operator and developer guidance and reviewed tool schemas change together.

## Processing task operations

`tasks_contract` exposes the current graph schema and typed guest capabilities. `tasks_validate` returns `valid=false` plus safe diagnostics without executing. `tasks_save` compiles and validates again, returning a task reference/revision; updates reject stale revisions. `tasks_run` returns a background run reference and deduplicates the caller's request UUID. `task_runs_get` is execution evidence, including the exact graph/code snapshot, inputs/outputs, trace and committed results. `task_runs_cancel` requests cancellation, never rollback. All Web task actions have equivalent tools; connection credentials are explicitly host-only.

Internal chat task cards are native mounted components derived from structured results of task tools, never arbitrary model HTML. User selections are persisted as `data-task-context` parts and supplied to the model during both live requests and replay. External agents have the same task operations through MCP; no requirement for MCP Apps rendering, no external transcript capture, and no per-client installer/configuration layer is introduced.

The task workspace reuses these cards and the existing chat renderer/composer. Task categories and latest-run filters use lightweight task summaries. Per-task conversation bindings are browser preferences; server transcript persistence and task mutation remain the shared agent/tool/service paths. A reply arriving after a task switch must remain associated with its original conversation, and unsaved code edits must survive the switch.

Managed task HTTP authentication uses explicit node connection grants, connection HTTPS path/method grants, stored credential destinations and public JSON projections. Host code resolves refresh and injection, refuses redirects and never returns credentials. Native application login code may obtain a sealed `application.credentials` reference authorized only for POST to its configured token endpoint; transformations preserve that destination and it cannot be exported as a credential.
