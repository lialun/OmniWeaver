# Data source abstraction standard (platform adapters)

Platform adapters live in `platform_adapters` (database dynamic code) and are imported by source code as `import ... from '@omniweaver/adapters/<key>'`. This standard answers two questions: **which data sources should be abstracted into a platform adapter**, and **what the abstraction's interface should look like**. Source semantics and security red lines are in source-standard.md; the storage/inlining framework mechanics are in the source-sdk-development guidance; the currently available keys are authoritative in `platform_adapters_list` and `platform_contract`.

The mandatory execution and repository-artifact boundary is maintained once in [architecture.md](architecture.md). Read it before choosing an implementation location. “Source code” below means database dynamic collector code.

## When a data source should be abstracted into an adapter

Use one shared adapter for substantial collection logic that is reusable across sources. Either of these paths qualifies:

1. **Observed reuse across sources.** When two or more real sources use the same request, authentication or parsing logic, extract that logic into an adapter and migrate the affected sources.
2. **Reusable platform protocol at first intake.** Assess the platform while researching its first source. A documented API, common channel or account entry structure, or parameterized search interface can establish that the platform exposes the same collection operation across independently selectable channels, accounts, groups or queries. Use an installed adapter or register one for the first source when the evidence establishes a common contract and the scope can be expressed through parameters. Preview and verify the first real source. Exercise additional representative variants as evidence becomes available.

In both paths, give the adapter a clear platform operation and explicit options such as a channel ID, query or pagination. Keep subscription-specific decisions in the source. Shared request construction, authentication, signing or content normalization should provide a concrete maintenance benefit.

## When NOT to abstract (write source code)

Use source code and the simplest verified host capabilities for the following cases:

- A single-entry site section or special topic page whose extraction is specific to that page.
- A structure tightly bound to the current page and extremely unstable; parameterizing it would only leave long-term dead code.
- One-off tasks or temporary verification needs.
- Cases already covered by host capabilities: RSS/Atom goes straight to `ctx.rss.read`; a simple public API can use `ctx.http.request`. Avoid wrappers that add no shared protocol semantics.

## Share a complete collector

When multiple sources use exactly the same collection method and differ only in public configuration or URL, export a named `collect(ctx: CollectorContext)` from their shared adapter. Read each source's URL and configuration from its own context. Keep credentials and scheduling on each source. Check `platform_adapters_validate({key, code, asCollector:true})` for the collector entry signature and read every page of consumers. A successful compile does not prove upstream behavior.

Save the adapter using the reviewed code, expectedReview and the previously read expectedUpdatedAt for updates. Use the returned collectorCode from validation as the whole source entry for sources_preview. Preview each representative configuration, check identities and fields, then create or update the sources through their own reviewed operations. A change specific to one source belongs in that source. Recheck consumer pages if the review changes.

## Interface design

- Export ordinary named functions, never a default export: `channelMessages(ctx, { channelId, ... })`, `searchEntries(ctx, { query, window })`. Naming semantics: function name = platform object/action, first parameter is always `ctx`. Verify that consumer named imports match real exports; standalone adapter compilation and a source with type-suppression comments do not prove that the composed entry is callable.
- Explicit parameters: pagination, limits and toggles are passed through `options` with defaults; no global state reads, no caller-specific hidden behavior.
- Return `CollectedItem[]`, or submit completed polling items through `ctx.items.commit(item)` and return `null`. Identity and field semantics follow source-standard.md; platform-specific information goes into `extra`.
- Resolve an account's or channel's official display name in the shared protocol when the upstream provides it. Document the output field that carries the name. Keep the display name separate from the stable handle or ID and the post's own title so new consumers can derive the right registration name from a real preview.
- Shared adapters may import guest Node/npm packages under the same Node executor isolation as source code. Never import host project internals or use plaintext host credentials. Prefer the `ctx` capabilities for managed authentication and host-validated IO. Declare versions in source dependencies; literal npm imports can be resolved automatically. Network, filesystem, browser and output remain host-limited.
- Credentials go through `credential: { name }` using a declared credential name; the adapter itself never reads plaintext.
- An adapter may declare `authRequirement: { driverKey }` to guide source authoring. This carries no driver code or account choice; each source explicitly selects its own matching connection. Different adapter functions may share one connection.
- Failures are classified per error-codes.md; the adapter never swallows errors, never hides structural failure behind `catch` returning `[]`, and never writes upstream error text or Cookies into logs.
- After any adapter change, verify with the real sources referencing it; successful compilation does not mean site compatibility.

Publishing checks all saved consumers. For an incompatible interface change, first add a compatible intermediate export or a new adapter key, migrate each consumer through its normal validated save, then retire the unused contract. Do not bypass consumer checks or discard retained sources to force publication. Compilation protects declared interfaces; field meanings, item identity and real-site behavior still require the source verification above.

## Migrating to an adapter

When existing source implementations meet the criteria above, promote their shared logic into an adapter:

1. Compare the involved source implementations and extract the common request/parsing path; differences must collapse into parameters, not logic branches.
2. Extract semantic functions per the interface design and register `<key>` plus self-contained dynamic code in `platform_adapters` (operation flow in the `omniweaver-source-sdk` Skill).
3. Switch each source to imports and confirm the `externalId` derivation is unchanged — a migration must not change the identity of already-stored items.
4. Verify item counts and fields per source through preview and real runs, then delete the duplicated implementation from sources.
5. Query `platform_adapters_list` to verify the saved artifact; do not hardcode a parallel adapter catalog in documentation.
