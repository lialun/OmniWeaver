---
name: omniweaver-source-auth
description: Add or repair an OmniWeaver site's dynamic login driver and accounts. Research native login methods, implement the requested coverage and verify real login and collection; Cookie import is a fallback, not a substitute for feasible native login. Not for modifying the platform kernel.
metadata:
  omniweaver-tools: 'settings_policy_get settings_policy_preview settings_policy_change platform_contract platform_tool_describe skills_read sources_update sources_get platform_adapters_save auth_sites_list auth_site_setup_get auth_site_setup_save auth_application_secrets_list auth_sites_login auth_connections_rename auth_connections_list auth_connections_get auth_drivers_list auth_drivers_get auth_drivers_save auth_drivers_delete auth_connections_save auth_connections_delete auth_login_new auth_credentials_set auth_credentials_clear auth_verify auth_refresh auth_login_start auth_login_get auth_login_submit auth_login_cancel auth_application_secrets_set auth_application_secrets_delete secrets_list secrets_set secrets_delete browser_session_open browser_session_close browser_navigate browser_snapshot browser_find browser_network_requests browser_network_request browser_take_screenshot'
  omniweaver-references: 'omniweaver-overview:references/architecture.md omniweaver-overview:references/source-standard.md'
---

# OmniWeaver source authentication

The accounts application owns external login. For OAuth refresh behavior, inspect settings_policy_get for accounts-renewal and preview all supplied cases before a requested change. Limit vendor-specific changes to the approved tokenHost and profileId. The rule can reuse valid credentials, refresh under a provider-specific form field or request reauthorization. It sees no tokens. Never request a token in chat. Validate a real renewal separately from login. Application deactivation cancels outstanding logins and pauses dependent operations without erasing stored accounts.

For an existing installation, inspect auth_site_setup_get and auth_application_secrets_list before asking for a new application. Reuse only the owner's selected public client IDs and current driverHash with auth_site_setup_save. The tool does not accept clientSecret. Use Add sign-in for required confidential input. Verify setup, account login and a bound collection separately.

Before acting, read `omniweaver-overview:references/architecture.md` for the stable-platform/dynamic-artifact boundary. Use `skills_read` with that owner ID and relative path; repository agents may read the canonical file directly.

Authentication separates reusable site code, installation/account configuration and the source's selected connection:

```text
auth_drivers       reusable definition, code and computations, identified by key
auth_connections   driverKey, installation policy/parameters and encrypted credentials
sources.auth       { driverKey, connectionId }, referencing the chosen connection
```

Read driver/connection tool schemas before writing. Driver code is shared; accounts and installation authorization are explicit connections. Never copy credentials into a source or adapter. A shared display name does not select an account.

Read before starting:

- `platform_contract` auth types, capability catalog and limits; overview `references/source-standard.md` for source binding.
- [Method selection and delivery](references/method-selection.md) before choosing methods, a default or a fallback.
- `references/event-model.md` and `references/interactions.md` for driver authoring.
- `references/computation.md` only for signing/encryption; `references/oauth.md` for OAuth/device/redirect; `references/captcha.md` for image CAPTCHA.
- `references/identity.md` when authoring account recognition, migrating check policy or handling an identified account's re-login; `references/binding-policy.md` for authorization policy and `references/errors.md` / `references/testing.md` for diagnosis/verification.

The full kernel contract of the dynamic authentication platform (`dynamic-auth-spec`) is maintained by development sessions at `skills/developer/omniweaver-source-auth-development/references/dynamic-auth-spec.md`. Operators do not read that path; on rule conflicts, `platform_contract` is authoritative — report the difference.

## 1. Research first; never write code first

For a general request to add or improve a site's login, investigate native methods and implement the feasible methods in scope. Do not finish with Cookie import merely because it is easier to write. A request for one specific method can stay scoped to that method. Distinguish the user journey from the credentials produced: QR/OTP login that captures Cookies is native login, not manual Cookie import.

Record:

- Login entry URL and the final source domain
- Methods observed on official entry pages: QR, SMS/OTP, account/password, OAuth, redirect, device code and other site-supported paths; separately record manual Cookie/Token import
- Per method: current evidence, prerequisites, compatibility with the actual collection resource, request order, success/failure determination and disposition (implemented, awaiting real verification, blocked or outside the requested scope), with a concrete reason for omissions
- Independently of credential validity: whether a stable account ID is available, the authenticated identity endpoint and optional public display-name path; record unsupported/limited identity lookup explicitly
- Page algorithms: encryption, signing, timestamps, nonce, encoding
- Credential uses: Cookie header, browser cookies, Bearer Token, OAuth bundle
- Authorization domains, OAuth endpoints, clientId, scope, redirect URI

You may use the Browser tools and public HTTP for research. Do not read browser Cookies, Authorization or local storage and display them to the model.

Prefer a usable native method as the default, based on resource authorization and the owner's prerequisites rather than a universal method ranking. Official API Tokens can be the correct primary method for an API. When manual Cookie import is the only delivered path, explain the observed limitation or the user's explicit choice and mark omitted native coverage as incomplete. A capability gap is not permission to silently downgrade the user experience.

## 2. Driver and connection

Use `auth_drivers_list/get/save` for the reusable implementation, and `auth_connections_list/get/save` for selected account/installation configuration. Read their current schemas rather than copying an obsolete embedded `sources.auth.code` object. The first validated `auth_login_new` saves a non-secret site default if one is missing, then starts a draft. Cancellation or a failed login retains that default for retry from **Add sign-in**. Only successful login creates or reuses an account connection.

Rules:

- Driver `key` identifies the reusable implementation; connection IDs identify authorization/account selection
- One driver may declare multiple methods; never add a platform enum for a login method
- `defaultMethod` must exist and be usable
- Method declarations and defaults must match implemented flows and installation configuration. A label, skeleton or generated QR image alone does not make a method usable. Label manual import explicitly as import, rather than implying ordinary site login.
- Methods with `verification: "required"` must submit host evidence; use `optional` to allow unverified imports
- Connection `credentialTargets` declare allowed credential names, formats and injection origins
- To recognize repeat logins, verify a stable platform account ID with `credentials.verify(..., { status: 200, accountPointer: '/id' })` and return that same evidence as `complete.account`. The host hashes this private ID. Verified OIDC issuer/subject is also supported; nicknames, email, user input and token equality are not account identity. Without verified identity, a new login cannot safely deduplicate. Account identification is optional and must not become an accidental requirement of a working login method. Use one canonical site subject consistently across methods; OIDC subjects and API IDs cannot be assumed equivalent without an authenticated mapping.
- New login for the same driver/account/authorization context updates the existing connection and preserves its ID/source bindings. Existing-connection login rejects a different verified account. A different authorization context is a separate connection.
- Host operations use only registered `AuthContext` capabilities. Guest Node/npm and disposable files run inside the configured executor; host files, environment, database and Node objects are unavailable. Ordinary orchestration cannot read secret plaintext; compute/page execution follow their separate rules.

## 3. Login code contract

```ts
export default async function auth(ctx: AuthContext): Promise<AuthOutput>;
```

Event types: `begin`, `input`, `timer`, `callback`, `protocol`, `verify`, `refresh`. A submitted interaction produces an `input` event, not an event named `interaction`. Details in `references/event-model.md`.

Return values:

- `wait` + `interaction`: a user action is needed (scan QR, enter OTP, click authorize)
- `wait` + `state`: waiting for a timer or protocol event
- `complete` + `credentials` + `verification`: credentials are ready to commit
- `fail` + `code` + `message`: an explainable failure; never swallow exceptions

Sensitive submitted fields and SDK results are host-issued `AuthRef` handles; there is no `ctx.ref` constructor. Ordinary orchestration passes those handles through approved SDK calls and may retain handles in state according to the event contract. Secret plaintext must never enter state, logs, public interaction text or ordinary return data. See `references/interactions.md`.

Interaction titles, button labels and user-facing failure `message` values are shown to end users; write them in the product's end-user language (Chinese), as in the assets templates.

## 4. Site JS encryption / signing

Run site algorithms with `ctx.sdk.compute` inside the isolated computation environment; both inputs and outputs must be JSON. Never hardcode site private keys in the host. See `references/computation.md`.

## 5. OAuth and device code

Prefer `ctx.sdk.oauth2` and `ctx.sdk.protocol`: callback URLs are generated by the host, authorization codes are redeemable once, and refresh is handled automatically during credential resolution. For a custom redirect, use a protocol event and declare `callbackIssuers`. See `references/oauth.md`.

For first-time OAuth application setup, a driver may declare `definition.setup` with reviewed installation defaults, instructions and an HTTPS developer-console link. The platform includes application selection/setup in Add sign-in, stores client secrets encrypted on the deployment server and proceeds to ordinary user authorization. Each connection retains its own application configuration; accounts may share an app or use different apps. `auth_sites_login.templateConnectionId` reuses a matching existing connection installation without copying user credentials. The most recently configured default is only a convenience for new logins, never permission to rewrite existing connections. Client identifiers/secrets are owner inputs, never template literals. Guide users to that form; do not make terminal commands or pasting secrets into chat a prerequisite. Inspect the live driver schema before authoring a setup declaration. Drivers without a declaration still use the existing installation tools.

## 6. Save and verify

1. `auth_drivers_save` validates and compiles a reusable driver before replacing it
2. Save/select a connection with `auth_connections_save` or start a draft with `auth_login_new`; inspect existing connections before creating duplicates
3. `auth_login_start` starts a selected connection's session, `auth_login_get/submit` inspect and submit interactions; use the current input schema
4. Bind a source with `sources_update({ id, expectedUpdatedAt, patch: { auth: { driverKey, connectionId } } })`
5. Inspect the committed connection and verification evidence, then verify a bound source with a real run — never by looking only at the login session's `succeeded`

Before telling the user to click **Add sign-in**, call `auth_sites_list` and verify `canLogin` plus the requested method's availability. A saved driver alone can appear with a disabled button. When a valid active session already exists, provide its actual login card or fallback URL. For browser collectors, choose the managed `browser_cookies` target in `browser_cookies_json` format where the driver captures a browser session. A Cookie-header target does not supply browser-session credentials.

Before calling the site's login complete, compare delivered methods and defaults with the research and verify each delivered flow through its real interaction. Distinguish saved/compiled, startup-tested, awaiting phone/OTP confirmation and fully verified states. Reuse saved credentials in a later independent check/collection, rather than proving only the initial login response. A working Cookie fallback does not validate missing native methods. See [the test checklist](references/testing.md).

Credentials are only written under the names declared in `credentialTargets`; never write Tokens directly into `auth`, a source's config or logs.

### Source binding and credential rotation

Re-login updates one connection's shared credential bundle; it cannot update unbound sources or independent source secrets. For a report that rotation did not restore collection, inspect the complete relevant source inventory as well as the connection's linked subset. Compare source bindings and source-local secret **names** without reading values. A matching name, label, domain or singleton account alone is not authorization to bind a source; unrelated sources may retain the same secret name. Verify the requested source with an explicit connection override, then save that binding and run it. Binding a different account is preflighted before saving, and the binding transaction removes only same-name local copies owned by the selected connection. Other secrets remain. At collection time, a local copy matching a managed credential name and its exact permitted destination fails with `AUTH_CONNECTION_REQUIRED`; it never silently chooses an account or sends the stale copy. `AUTH_CREDENTIAL_MANAGED` rejects attempts to recreate account-managed source copies; update the account through login instead. Verify affected sources independently after rotation and distinguish old run evidence from the current result.

### Credential status lifecycle

A successful import means **saved**, not necessarily verified. Current connection views distinguish `not_configured`, `unverified`, `verified`, `expired` and `invalid`. `verified` requires host-accepted evidence; optional imports can finish as `unverified`. The view derives status from configured credentials, the last credential failure and verification timestamp; use `auth_connections_get` rather than inferring it from session success.

- Collection code owns login-wall detection. Return `SOURCE_AUTH_REQUIRED` only with actual evidence of a logged-out state. A raw HTTP 401/403 is not universally an expired credential: inspect the upstream meaning; permission, rate limits and anti-bot blocks differ.
- The source service records collection-triggered credential failure for `SOURCE_AUTH_REQUIRED`. Auth verification/refresh have their own stable credential-failure classification. Do not assume every network error invalidates the connection.
- A later successful collection does not itself verify credentials or clear a saved auth failure. Use real verification/refresh evidence or re-login and inspect the resulting connection status.
- User-facing failure messages are one safe, understandable sentence in the product language. Never include response JSON, secrets or stack traces.

### Cookie formats

- HTTP login requests reuse approved, scoped cookies from their session jar. Both HTTP and browser capture return individual cookie records with their scope and expiry. A collector can send a managed browser-cookie target through HTTP using `credential: { name: TARGET_SECRET_NAME, header: 'cookie', prefix: '' }`; the trusted host converts and scopes it for that destination, without exposing values to the collector. Browser auto-injection still uses the documented `browser_cookies` target.
- `browser_cookies` is stored as a Playwright cookie array. A login import also accepts the browser's `Cookie` request header, with or without a leading `Cookie:` label and with line breaks; the host attaches the credential target's first `useAt` origin and stores JSON.
- A request header has no path/expiry/Secure/SameSite metadata. When the site needs those (or uses `__Host-`/`__Secure-` cookies), capture from the logged-in browser with `sdk.cookies.capture` instead of pasting a header.
- For a source-specific credential that is not managed by a linked account, manually writing the secret (`secrets_set`) is the raw path: it must already be a Playwright cookie array.
- `AUTH_CREDENTIAL_INVALID` means the value could not be read as the declared format. For a manual import, ask the user to copy it again. For a native login, check whether the driver's captured browser session matches the saved credential target and help the user retry the native login.

## 7. Common errors

| Symptom                                             | Handling                                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `AUTH_NOT_FOUND`                                    | Read the driver/connection IDs; save the missing driver or connection                 |
| `AUTH_CONNECTION_REQUIRED` / `AUTH_DRIVER_MISMATCH` | Select a connection belonging to the source's requested driver                        |
| `INVALID_PATH` / `AUTH_REF_FORBIDDEN`               | Sensitive values cannot be passed across steps or methods                             |
| Login succeeded but collection fails                | Check that `credentialTargets.useAt` permits the actual resource request origin       |
| OAuth callback 404                                  | Use the host-generated callback URL and inspect the connection/protocol configuration |

## 8. Do not

- Do not invent provider aggregation or embed login code into source auth references
- Do not copy login code into every source: shared logic belongs in a driver
- Do not bypass CAPTCHA, Cloudflare or login
- Do not write plaintext Tokens into code, config, logs or conversation
- Do not modify host providers or frontend method branches for a single site

## Account management and identity

`auth_sites_list` groups website installations and accounts; `auth_sites_login` starts a new-account draft from saved installation configuration. Use `auth_connections_rename` for a local remark, not account identity. Source references must be removed before deleting an account; deleting the last unused account retains the website configuration.

Read [identity and re-login](references/identity.md) for authenticated subjects/names, optional lookup, evidence binding and policy changes. Missing identity must not block valid credentials or cause invented account IDs. Preserve established identity during trusted verify/refresh. Unknown re-login of an identified connection requires the host-owned save-separately/replace choice; never silently submit replacement or merge accounts by names, masks or token equality.

## Generic starters and completion

Assets illustrate SDK mechanics, not method selection or completed site drivers. Do not choose Cookie import just because its starter is runnable. Show success, "code sent" or "scan now" only after the corresponding upstream operation succeeds and the real challenge is available.

Use only the starter matching the observed method: [Token](assets/token.ts), [Cookie import](assets/cookie.ts), [OAuth](assets/oauth.ts), [device code](assets/device-code.ts), [OTP interaction](assets/otp.ts) or [computation](assets/computation.ts). Token/OAuth starters demonstrate reusable control flow; endpoints, success predicates, required capabilities, outputs and installation policy must match the researched site. The OTP skeleton deliberately fails before its unimplemented send step; the computation example implements only standard HMAC-SHA256, not a site login. For QR use the image-card contract in interactions.md with a real host asset and the researched polling flow; never present that as a completed login or replace it with fabricated evidence.

A working driver handles the selected method's real events, including stored-credential `verify` and supported refresh when promised. Avoid inventing account identity for a method that can only verify validity. Keep unrelated methods and established accounts unchanged. After save/login timeouts inspect the existing driver/session/connection before retrying; do not create duplicate accounts or submit irreversible replacement choices automatically. For an unknown creation acknowledgement, follow [creation acknowledgement recovery](references/interactions.md#creation-acknowledgement-recovery).

Deliver driver/connection/source references, the observed final status, the real check/collection evidence and any missing owner action. Saving/compiling a driver is not authentication. If required request/grant/SDK behavior is unavailable, identify the exact gap and use the canonical architecture's development path rather than provider branches or host execution.

When updating or deleting a login driver pass expectedUpdatedAt exactly as read by `auth_drivers_get`. Omit it only on creation. Conflicting changes require a fresh comparison of code, methods, installed configurations and declared credential destinations. Never submit a prior deletion against a newly read timestamp.
