---
name: omniweaver-source-development
description: Develop OmniWeaver's source collection framework and core modules (runtime, collector-sdk, collector-engine, server business layer, web workbench). Use when modifying the engine, SDK, scheduling, storage, API or frontend; not for writing a single data source's collection code (use operator add-source), and not for the source-auth or shared adapter framework specialties (each has its own Skill).
metadata:
  omniweaver-references: 'omniweaver-overview:references/architecture.md'
---

# OmniWeaver framework development

Read `omniweaver-overview:references/architecture.md` before choosing where to implement behavior. It owns the stable-platform/dynamic-artifact boundary. Runtime agents use `skills_read` with that owner and relative path; repository agents read the canonical file directly.

This Skill covers the general runtime, SDK, engine, server and Web framework. Use `omniweaver-source-auth-development` for authentication-kernel changes and `omniweaver-source-sdk-development` for shared-adapter compilation/storage changes. Concrete collectors, report parsers, login drivers and shared provider adapters are platform operation through the corresponding operator Skill, even when the same agent can edit the repository.

Explicit user requirements take priority. Resolve implementation choices from the current architecture and task evidence; do not preserve an inferior design solely because it already exists.

## Decide how much change is justified

Start with one real user action and trace its data, result, side effects and recovery. Identify the authoritative writer. For instance, when changing an event schedule, check whether editing the time can also change the filter or advance the cursor. Compare the options in the repository development instructions against that same scenario. Leaving a low-impact problem alone can be correct. State what evidence would change that choice.

Use the language or an existing library for ordinary application code. A host capability needs an actual platform responsibility such as using a protected credential, enforcing grants or resuming durable work. Do not wrap a library just to make it look like a platform feature.

## Understand the affected path

Read `DESIGN.md`, the relevant parts of `docs/development.md`, and the affected module's source/tests/public exports. Use the [module reference](references/architecture.md) to locate the owner. At the start of a defect investigation or after a user correction, read [verified experience in the same change](references/quality.md#verified-experience-in-the-same-change); apply it during the work, not only while writing the final reply. Read `platform_contract` when changing dynamic-code contracts.

Dependency direction is `runtime ← collector-sdk ← collector-engine ← server`; Web uses public contracts/HTTP. Runtime handles generic compilation, Node/gVisor execution, dependency installation, capability bridging and limits. Collector SDK provides generic contracts/host capabilities. Collector engine owns source validation, adapter inlining, execution and scheduling/storage interfaces. Business services own authorization, locks and commit semantics; HTTP/MCP adapters stay thin.

## Develop the capability at its owner

- Apply the overview architecture reference's "Choosing the change" procedure before proposing or modifying a host contract, including for platform-wide defaults. Review the same proposed definition with an unrelated input or workflow. Keep source-specific selection, analysis and display mappings in the artifacts that configure them.
- For a shared lifecycle change, trace the ordinary execution path from input through validation, commit, downstream delivery, failure and retry. State how existing callers and stored artifacts move to the new contract and test normal entry points. Keep proposed semantics distinct from current behavior until the full path works.
- Keep all provider implementations/registrations out of the repository, including examples, installers and fixtures, per the canonical architecture rule. A generic SDK addition needs independent verification using fictitious protocols, followed by separate real-provider verification through database code.
- SDK changes synchronize definitions, runtime validation, guest/host APIs, public exports, generic examples, guidance and meaningful tests. Node/npm imports stay inside the configured executor; host secrets, files, environment and database remain inaccessible. Use `packages/runtime/README.md` for execution setup and bounds.
- Data changes synchronize `apps/server/schema.sql` (the only schema), stores, shared services, APIs and the development database without destroying local data or adding an incidental migration framework.
- A platform business action belongs in a shared service. Classify public methods in `ai/tools/exposure.ts`, expose a tool/resource or give a concrete host-only reason, and supply operator guidance or explain why the tool schema suffices.
- Use the shared registry in `ai/tools/` for MCP and the internal AI SDK agent. Official apps declare operations in the package manifest. Read `docs/modules/operations.md` for existing bindings, sandboxed computations and reviewed upgrades. Prefer workflow publications for instance tools. After tool contract changes run `npm run ai:contract:update` and inspect the reviewed schema diff. No per-client installers or duplicated tool contracts.
- Model entry points and workflow guidance follow the overview architecture reference's "Model selection for extensible capabilities": use the shared resolver, declare per-call needs/scopes, preserve owner overrides, and synchronize guest contracts, tools, Prompts and meaningful routing tests. Never add a fixed business-function catalog or infer model quality from names.
- Prompt changes use `ai/prompts/base.md`, the relevant scene and `ai/context.ts`. Required guidance must fail explicitly when unavailable. Keep interactive management instructions out of background repair/research methods; host tool grants still enforce their scopes.
- New presentation forms use a common data contract and generic rendering. They do not decode provider protocols in Web. Current `CollectedItem` fields and discussed future forms are different implementation states; inspect code rather than treating a proposal as shipped.

## Quality and scope

Apply **KISS, SOLID and Occam's razor** to requirement design, implementation and review. Choose the simplest design that satisfies the confirmed requirements, correctness, safety and maintainability. When an existing field or option is sufficient, use it; add pages, navigation, configuration, state or dependencies only for a current need. Keep responsibilities and module boundaries clear without adding interfaces or layers merely to demonstrate SOLID.

For an application request, follow the reuse procedure in `skills/operator/omniweaver-overview/references/business-services.md`. Inspect installed capabilities, publications, workflow handoffs and installable packages before proposing new framework code. Keep business contracts with their providers. Document any missing platform guarantee and check compatibility with existing consumers before changing a shared interface.

Implement the current requirement in existing modules. Do not over-engineer with speculative queues, DI, ORMs, one-implementation registries or compatibility layers. Before adding an abstraction, identify the concrete requirement it serves and prefer the simpler implementation when both meet that requirement. Delete obsolete files and consumers after a migration; moving a provider implementation to another directory is not a migration to dynamic operation.

Keep types explicit; do not hide contract errors with `any`. Preserve resource cleanup/cancellation, bounded execution, credential injection, IP/redirect policy and source/auth locks. Errors/logs never expose raw secrets, SQL, host paths or sensitive upstream responses. Skills guide behavior and cannot replace host enforcement. No Role configuration layer.

Use the [quality reference](references/quality.md) for the affected risks rather than turning every small change into unrelated work.

## Specialty paths

- Auth kernel: read the auth-development Skill and its canonical dynamic-auth contract, especially evidence binding, account identity, credential transactions and cancellation.
- Adapter framework: read the SDK-development Skill. Reuse criteria/interface design belong to overview `references/sdk-standard.md`; concrete protocol edits belong to the operator SDK Skill.
- Processing tasks: read overview `references/tasks.md` and `docs/tasks.md`. Keep graph edges, compiler inputs, run snapshots and displayed steps on one definition. Preserve host tool grants, revisions, idempotent submission, cancellation and dirty Chat-card state. Do not incidentally move source discovery into this executor.
- Research/repair: preserve host-owned scope, budgets, candidate/commit evidence and final status. Automatic eligibility is not an operator instruction or a reason to widen tool access.

## Verify and deliver

Run `npm run check`, `npm test` and `npm run build`. For layout and interaction changes, follow [responsive design acceptance](references/quality.md#responsive-design-acceptance), including the actual user viewport and the declared supported width interval. Web changes also run `npm run test:web`; Docker changes validate compose with a nonempty API_TOKEN. Run appropriate focused checks during iteration; broaden again only for new changes/failures or unresolved risks.

Use meaningful regressions for the changed behavior; documentation edits do not need tests that merely match wording. Actual site login, real browser/egress and Node/gVisor validation are separate smoke checks when those paths change. Record exactly what ran, what it proves and any blocked acceptance. A fixture does not prove real-site compatibility or isolation on the user's machine.

Keep required runtime instructions in Skills/Prompts, not disposable notes. Update affected user docs/contracts in the same change; do not require every small edit to touch all documentation. Confirm no dead consumers, leaked secrets or accidental local-data changes. To add an operator Skill, start from [the task template](assets/task-skill-template.md) and declare actual tool/reference metadata; quality is judged by behavior, not file size or line count.

## Preserve verified experience

When a fix or operating investigation exposes a reusable lesson, follow [quality reference — verified experience](references/quality.md#verified-experience-in-the-same-change) in the same change. Review relevant platform feedback when available. Correct the owning code/test or guidance and verify the result; a chat summary or new feedback record alone does not finish the work.
