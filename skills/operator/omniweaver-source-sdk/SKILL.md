---
name: omniweaver-source-sdk
description: Operate reusable provider protocols as database dynamic adapters through MCP. Use for actual shared-protocol changes and adapter reuse decisions; use add-source for one collector and source-sdk-development for compiler/storage framework changes.
metadata:
  omniweaver-tools: 'platform_adapters_list platform_adapters_get platform_adapters_validate platform_adapters_save platform_adapters_delete platform_contract skills_read'
  omniweaver-references: 'omniweaver-overview:references/architecture.md omniweaver-overview:references/sdk-standard.md omniweaver-overview:references/source-standard.md'
---

# OmniWeaver shared source platform SDK

Before acting, read `omniweaver-overview:references/architecture.md` for the stable-platform/dynamic-artifact boundary. Use `skills_read` with that owner ID and relative path; repository agents may read the canonical file directly.

The platform SDK is database dynamic code, not host source code. It abstracts **platform-level data protocols reusable across multiple sources** into functions that sources import directly. Whether a data source should be abstracted into an adapter, which cases must remain source code, and how interfaces are designed: the single source of truth for these criteria and the design standard is `omniweaver-overview:references/sdk-standard.md`. Read it before touching code.

## Where it lives

```text
platform_adapters
  key = a registered lowercase hyphenated name (not a host enum)
  key is also the suffix of @omniweaver/adapters/<key>
```

Source side:

```ts
// Fictitious key and function: use the current instance contract for real modules.
import { listEntries } from '@omniweaver/adapters/example';

export default async function collect(ctx: CollectorContext) {
  return listEntries(ctx, { limit: 20 });
}
```

At compile time the engine reads the code in `platform_adapters` and bundles each adapter as a separate module, so changing the SDK needs no redeploy; active sources run on the current code snapshot, and new previews/runs use the new code. Source and adapter imports, private helpers and type names have separate scopes; named import aliases retain their ordinary TypeScript meaning.

## Management flow

1. `platform_adapters_list`
2. `platform_adapters_get({ key })` to read the current code
3. Per `sdk-standard.md`, confirm this change is a shared-protocol change and not a single-source business issue (the latter belongs to source code; go back to add-source)
4. Modify only the relevant platform logic; interface semantic changes (returned fields, parameter meanings) must be evaluated against every referencing source per sdk-standard
5. `platform_adapters_validate({ key, code })`
6. `platform_adapters_save({ key, name, description, code })`
7. Identify all referencing sources and affected exported operations/auth/config variants. Preview and run changed bindings and representative affected variants; broaden coverage for field/identity changes. Compare counts, common fields and local assets, and state which references remain untested instead of claiming universal compatibility.

Adapter code must be self-contained:

- Guest Node/npm imports are allowed inside Node/gVisor per architecture.md; host project internals are forbidden
- Use registered `ctx` capabilities for managed IO, assets, history and credentials; an absent capability is a framework gap, never permission to add a site-specific host path
- Export ordinary semantic functions (no default export); signatures follow the sdk-standard interface design
- Never read plaintext credentials; use `ctx.http.request({ credential: { name } })` with a declared credential name when credentials are needed
- Network, browser and output remain host-limited

Inspect the saved adapter code, description, authentication requirements and current upstream behavior for protocol-specific details. Do not treat this Skill as a fixed provider catalog.

## Do not

- Do not change an adapter for one source's need (first check sdk-standard's protocol-sharing criteria; otherwise modify the source code)
- Do not add `ctx.platform` methods or host site branches
- Do not write platform SDK code back into `packages/collector-sdk`
- Do not hardcode Cookies, Tokens or CAPTCHA answers in adapters
- Do not write upstream error text, Cookies, Authorization or full responses into logs

Always verify with real sources after a change; successful compilation does not mean site compatibility.
