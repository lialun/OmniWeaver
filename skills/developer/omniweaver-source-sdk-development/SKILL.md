---
name: omniweaver-source-sdk-development
description: Develop the framework side of OmniWeaver's shared source platform SDK, including the platform_adapters table, adapter inlined compilation, MCP management tools, source migration and tests. Not for operating concrete production adapters, and not for deciding which data sources deserve adapter abstraction (see the overview sdk-standard).
metadata:
  omniweaver-references: 'omniweaver-overview:references/architecture.md omniweaver-overview:references/sdk-standard.md omniweaver-overview:references/source-standard.md'
---

# Shared source platform SDK (framework side)

Before acting, read `omniweaver-overview:references/architecture.md` for the stable-platform/dynamic-artifact boundary. Use `skills_read` with that owner ID and relative path; repository agents may read the canonical file directly.

The platform SDK is database dynamic code, not a `collector-sdk` host implementation. It abstracts **platform-level data protocols reusable across multiple sources** into functions that sources import directly; which data sources deserve abstraction is decided by `omniweaver-overview:references/sdk-standard.md`. This Skill only covers the framework mechanics that carry that abstraction.

## Boundary

```text
platform_adapters(key, code)
  → collector-engine prepare() supplies separate dynamic modules to runtime compilation
  → sources import @omniweaver/adapters/<key>
  → dynamic code execution
```

Platform adapters run inside the configured Node executor and may use guest Node/npm dependencies; managed IO and credentials use registered `ctx` capabilities. The canonical execution and artifact-distribution boundary is overview references/architecture.md; read it before editing host code. The host no longer provides `ctx.platform`.

## Key paths

- `packages/collector-engine/src/runner.ts`: adapter import inlining
- `apps/server/src/source/adapters.ts`: shared authoring validation for HTTP, Chat and MCP
- `apps/server/src/ai/tools/settings.ts`: `platform_adapters_list/get/validate/save`
- `apps/server/src/http/server.ts`: adapter HTTP management
- `apps/server/src/persistence/collection-store.ts`: adapter storage
- `platform_adapters` DB records: the only runtime source of the platform SDK; the host never imports implementations or falls back to repository artifact files

## Framework work

Use this Skill for compiler, storage, validation or management-tool mechanics. The creation/migration of an actual provider adapter belongs to the operator `omniweaver-source-sdk` Skill and changes database code, not this framework.

When changing inlining or persistence, verify that imports resolve from the current database artifact, a missing artifact fails explicitly, and new previews/runs use updated code without host redeployment. Preserve active-run snapshots, public named exports, dependency declarations, auth requirements and source item identity. Test with small fictitious protocols, not copied production implementations.

Await sourceAdapterKeys and the runtime moduleImports inspection for adapter consumers and repair scope. Forward the caller signal when available. Keep TypeScript parsing in the same disposable compiler process as type checking, including during publication and deletion. A comment or quoted/template source example is not a dependency; an actual import/require call with a no-substitution template literal is a literal dependency. Keep scope inspection and compilation on the same syntax definition, including aliases and literal module references.

Resolve explicit type-only adapter imports too: they need database declarations during compilation and protect those exported contracts. Erased type imports do not create npm installation requirements. Adapter saves compile all current consumers, then atomically compare the adapter and consumer snapshots at publication. Source saves compare the adapter code actually used by compilation at commit. Serialize source bindings, adapter deletion and publication under the shared database owner; compilation and previews stay outside that transaction. Do not rely on timestamp precision alone when checking a validated consumer. Ordinary collection records the actual prepared code hash before item execution, retaining failed-preparation evidence.

Keep adapter keys extensible rather than a host enum. Interface reuse criteria and field semantics are owned by overview sdk-standard/source-standard. Query the running adapter catalog instead of maintaining a list in Skills. Update compiler/storage contracts, tool schemas and consumers together; follow the general development Skill's checks.

Forbidden:

- Adding `ctx.platform` methods
- Writing adapter code back into `collector-sdk`
- Copying an adapter for a single source
- Letting an adapter read plaintext Cookies/Tokens
