# Account identity and re-login

Credential verification and optional account identity are separate. Read this when authoring identity evidence or changing an established connection.

## Site accounts and display identity

Use `auth_sites_list` to see website groups, every account, safe credential previews and the available add-login methods. `auth_sites_login` creates an in-memory new-account draft from the site's saved installation configuration; it does not copy an account ID or credentials. Deleting the last unused account retains the website configuration. Use `auth_connections_rename` for a local remark; it never changes username or authorization. Referenced accounts must be unbound from sources before deletion.

For usernames, add `accountNamePointer` alongside `accountPointer` in `credentials.verify`; explicitly approve the display path in that request grant's `publicResponsePaths`. Return the identity evidence as `complete.account`. Only an authenticated observation may provide a name. A verified name can exist without a stable account ID and never enables deduplication. Missing names remain unknown; never infer one from Cookies/Tokens, a remark or an unverified response. Existing drivers without this declaration keep showing masked credentials. Verified OIDC `preferred_username`/`name` claims are also supported. Names are display metadata, never deduplication keys.

## Optional account identification

Credential validity and account identity are independent. `AuthConnectionView.identity` and `LoginResult.identity` are `identified` or `unknown`; neither implies that credentials are valid/invalid. Missing names do not imply missing identity. An application Token may have no personal account at all. Do not invent a subject from a Cookie field, parsed JWT, nickname, email, input or secret equality.

When credential acceptance and profile lookup are separate, require real credential verification first and use the optional host capability `credentials.identify` for the profile request. Declare it in requiredCapabilities. Use credentials from the same candidate bundle and approve the request and username projection in installation policy:

```ts
const evidence = await ctx.sdk.credentials.verify(checkRequest, {
  status: 200,
});
const resolution = await ctx.sdk.credentials.identify(profileRequest, {
  status: 200,
  accountPointer: '/id',
  accountNamePointer: '/login',
});
return {
  outcome: 'complete',
  credentials: { access_token: candidate },
  verification: { status: 'verified', evidence },
  ...(resolution.status === 'resolved' ? { account: resolution.account } : {}),
};
```

`identify(source, rule)` resolves account metadata from an approved request or an existing sealed response. It returns `{ status: 'resolved', account, source, identity }`, or `{ status: 'unavailable', reason }`. Safe reasons distinguish transport, permission, unauthenticated, response mismatch, and missing profile; they contain no site response or secrets. A verified display name can be returned when the stable ID is absent (`identity: 'unknown'`); it never deduplicates records. To reuse a successful login/profile response, pass its `ref` to `verify` and `identify`; no duplicate network call is needed. A controlled page observation or a computation derived from one controlled observation is also supported. Raw inputs, callbacks, arbitrary values, and unsigned JWT decoding are not account evidence.

The optional HTTP request has a four-second ceiling with event deadline headroom. HTTP_TIMEOUT/HTTP_FAILED, response mismatch, permission failures, and missing profile degrade to an unavailable result. Invalid grants/projections/rules, network policy denial and computation errors still throw. Never catch all SDK errors. Identity-only evidence cannot satisfy credential verification. Required checks and OIDC signature/issuer/audience/nonce validation remain mandatory.

Normalize each credential before making authenticated checks. The host tracks candidate contents and every secret dependency through approved transformations. Credential and account evidence must bind to the credentials being committed; another candidate or unrelated response fails with `AUTH_EVIDENCE_CREDENTIAL_MISMATCH`. An unbound observation fails with `AUTH_EVIDENCE_UNBOUND`. Protocol evidence binds to its own issued bundle. Browser evidence binds to the actual cookie snapshot, rather than merely a page handle. Secret equality is used internally only for evidence binding; it never supplies an account ID.

Identity keys hash `{ authority, subject }`. Set `accountAuthority` consistently across methods; the default is the approved response origin. Verified OIDC uses its validated issuer as authority and `sub` as subject. Never equate API IDs and OIDC subjects without an authenticated mapping. `accountNamePointer` selects an approved publicResponsePaths field from the original observation, including when the source is a computation. Computations cannot rename private fields into public names or rewrite the original public values. They preserve the controlled observation and cannot turn arbitrary user input into trusted identity. A driver still owns the correctness of its authenticated endpoint, success predicate and transformations: a public timeline with HTTP 200 does not prove login.

Read-only check/profile policy changes at permitted credential origins preserve the existing bundle/identity/source bindings. Cookie injection may additionally align to an origin already permitted by both the previous browserOrigins and cookieDomains; Token destinations cannot expand. Changing other credential destinations, parameters, OAuth installation, write grants or other authorization policy clears old credentials. Upgrade existing connection configuration with shared service validation before using new checks; never decrypt/replay production credentials in a script or expand useAt to bypass a denial.

An unidentified new login remains an independent record even if a secret looks identical. Re-login of an identified connection without identity evidence pauses for a host-owned interaction: save separately, or explicitly replace and clear the former identity/name. Closing/cancelling retains the original credentials and source references. Present these choices to the owner; do not automatically submit replacement on their behalf. Advanced `auth_credentials_set` likewise requires explicit `confirmIdentityReset: true` for an identified connection. A different verified account is rejected, rather than offered an identity reset. Existing unidentified connections can be explicitly reauthenticated without requiring identity.

Verify and trusted refresh keep an established identity when no new evidence is returned; conflicting verified identity is rejected. Existing historical records stay unknown until a real check identifies them. Do not delete or merge records from masks or dates; an identity collision during historical verification requires review of source references and authorization contexts. Acceptance must include identity-unavailable behavior as well as a real login/collection; fixtures alone do not prove a site's ID endpoint.
