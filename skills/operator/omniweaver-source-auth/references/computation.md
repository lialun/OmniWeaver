# Computation and page execution

## Pure computation

Use `sdk.compute` when an algorithm needs selected secret plaintext but no network, DOM or database.

```ts
const result = await ctx.sdk.compute({
  name: 'site_sign',
  input: { password, challenge },
});
```

Literal npm imports are resolved inside the isolated executor. The current auth-driver save schema has no separate dependency-version map; do not invent a `dependencies` field or claim explicit version pinning was saved. Inspect the live contract if reproducible version selection is required.

Input is resolved recursively from AuthRefs. The computation receives the approved input, `now` and the registered `randomBytes` capability. Guest Node/npm and disposable memory-backed files remain inside the configured isolated executor. It has no network connector, persistent workspace, host HTTP/browser/DB/file/log capability or host environment. Do not mistake guest Node availability for host access.

Output is re-sealed. Its useAt is the intersection of all secret inputs. It cannot be displayed or put into state/params.

Use `platform_contract` for exact limits. The current implementation grants 5 seconds and 256 MiB per compute, bounded JSON input/output, at most 10 host calls and a cumulative compute-time/call budget per session. Random reads have per-read and cumulative limits. These are execution limits, not package-admission approvals.

## Page execution

Use `sdk.browser.evaluate` when the site function must run in its page.

```ts
const result = await ctx.sdk.browser.evaluate(page, {
  expression: '(input) => window.siteEncrypt(input.password, input.challenge)',
  input: { password, challenge },
});
```

The expression is a function; input is a separate argument. The page origin must be in `browserOrigins`; secret input also requires `secretPageOrigins`. The result is sealed. Page scripts and network are not a no-IO sandbox.

## Protocol private

Authorization code, PKCE verifier, raw device code and OAuth client secret are protocol-private. They cannot enter compute/page, and no select/format operation can downgrade them.
