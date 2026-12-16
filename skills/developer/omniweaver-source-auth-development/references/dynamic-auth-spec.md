# Dynamic authentication drivers and host SDK

> **Status**: the kernel and contract tests for apiVersion=1 are implemented; real site/client acceptance records are still to be added per §11.  
> **Updated**: 2026-10-29  
> **Goal**: adding a new site requires only registering database dynamic code and installation configuration; it must not modify platform source code, frontend site-specific branches, or MCP tools. Supported: QR, Cookie, Token, OTP, OAuth 2.0, redirect authorization, device code, site-custom JavaScript encryption/signing, and manual image CAPTCHA, as well as combinations of these steps.  
> **Adjustments this round**: standard protocols are handed to the host; non-standard algorithms run via DB computations or on the page; manual image CAPTCHA is included, while hardware/enterprise proprietary authentication and remote takeover are excluded. Callback URIs, shared refresh, and method capability discovery are corrected in sync.  
> **Related**: [AI capability layer design](../../../../docs/ai-capability-layer.md), [Public capability spec](../../../../docs/capability-spec.md). This document is the sole detailed definition of dynamic authentication code, the restricted SDK, protocol mechanisms, and execution rules.  
> **Current storage**: reusable login code lives in `auth_drivers`; account configuration and a single encrypted credential bundle live in `auth_connections`. Sources select `{ driverKey, connectionId }`; adapters declare only `authRequirement: { driverKey }`. “Binding” below means connection authorization policy, never a credential copy per source.

## Reading map

Public TypeScript/schema and `platform_contract` own executable shapes and limits; this document owns security/lifecycle invariants and acceptance intent. Read §§1, 3, 5.1 and 7 for kernel changes, then the relevant path below. Examples illustrate generic contracts, never an installable provider implementation or a substitute for compiled validation.

| Change                                                   | Sections                                                              |
| -------------------------------------------------------- | --------------------------------------------------------------------- |
| Driver/connection save, policy and source binding        | §2, §7, website account management and optional identity near the end |
| Event execution, cancellation and interaction submission | §3, §4, §7                                                            |
| AuthRef, HTTP, credentials and verification evidence     | §5.1–5.2, §7, optional identity                                       |
| Browser, computation, secret injection or CAPTCHA        | §5.3–5.6 plus §5.1                                                    |
| OAuth/callback/device/refresh                            | §6 plus §5.1–5.2 and §7                                               |
| Regression/acceptance planning                           | §8, §11–12 and current tests                                          |

## 1. Extension boundary

The platform maintains generic capabilities; dynamic code maintains site-specific flows. It must not be possible to build a `xueqiu/generic/...` host provider enumeration, add an SDK method for a single new site, or stuff site fields into the platform form protocol.

| Platform kernel is responsible for                                                                          | Database dynamic driver is responsible for                                                                |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Isolated Node compilation/execution, isolated computation, limits, HTTP/browser proxying, and network control | Login entry points, interface parameters, selectors, page judgments, custom encryption/signing algorithms |
| User input, session events, waits and timeouts, callback entry                                              | Current step, next step, business handling after errors, resending verification codes                     |
| Secret references, allowed destinations, Cookie format, encrypted storage                                   | Which credentials are output, how to judge that site authorization succeeded                              |
| OAuth state/PKCE, authorization code exchange, device code polling, refresh                                 | Which protocol mechanism to use, endpoint/client binding, scope and site-specific extra parameters        |
| Generic rendering of text/image/link/input/action                                                           | Display text, field names, action names, and combinations of these elements                               |

A "login method" is a dynamically defined method id plus a display label, not an SDK enum. `qr`, `sms`, `password_then_otp`, `oauth` are just driver data; the frontend must not switch(method).

"Supporting more scenarios" is achieved through stable composition capabilities; we do not promise that any future hardware, browser, or new cryptography protocol can run with zero kernel changes. The seven categories listed in this document, special computations, and image CAPTCHA must be implementable through composition under this contract. A change in a pure JS algorithm cannot be treated as an SDK gap; report a gap only when a device/browser/cryptography primitive outside this contract is genuinely required, and never patch per website.

### 1.1 Scope and complexity boundary of this round

- Standard OAuth 2.0 authorization code + PKCE, device authorization, and refresh are implemented by the host as standard; prefer maintained protocol/cryptography libraries so that no dynamic driver has to rewrite state, exchange, and polling.
- Site-specific non-standard interfaces/steps/challenges/password encryption/signing are implemented by dynamic TS/JS code, including algorithms that can only be determined by studying the site's frontend JavaScript. The platform must provide generic computation and controlled page execution, not enumerate site encryption methods exhaustively.
- Manual image CAPTCHA, SMS/email OTP, TOTP input, and recovery codes are handled through composite interactions. Automatic recognition/solving is out of scope this round. A user entering a one-time TOTP is not the same as the platform hosting a TOTP seed generator.
- No general remote browser takeover/desktop streaming, platform-native WebAuthn/Passkey/hardware keys/client certificates/smart cards, SAML/Kerberos/NTLM, or native-app proprietary authentication. When a third-party OAuth page itself uses these methods, the platform still receives the standard callback and need not support its internal device flows.
- Slider/click/puzzle-style CAPTCHAs may require an interactive view of the same browser screen and precise input. This round returns AUTH_INTERACTION_UNSUPPORTED with a safety explanation, and does not pretend that images plus links can complete them; if they are included later, review their value and complexity separately first.
- A full OIDC identity platform (discovery/login policies/user directory/logout federation, etc.) is not required. If the configuration requests and relies on the ID Token, the necessary validation of the ID Token is a mandatory condition; an implementation cannot support OIDC parameters while omitting signature verification. Pure OAuth API authorization does not depend on an ID Token.

Interface complexity is measured by genuinely required capabilities, not by the number of start/resume calls or how hard it is for AI to write. Keep the stable contract for events and composite interactions, and reduce per-site host code and references to specialized operation DSLs.

## 2. Data and installation

### 2.1 Drivers, connections and source references

1. `auth_drivers`: reusable definition, code, computations and canonical code hash, identified by driver key.
2. `auth_connections`: one selected account/authorization context, policy, non-secret protocol parameters, status and one encrypted whole credential bundle. Credentials and connections use the same table; there is no separate credentials table.
3. Sources declare `auth: { driverKey, connectionId? }`. Missing/null auth means public. A declared driver without a connection is an authoring draft that cannot be enabled or run. The host validates that a selected connection belongs to that driver.

Changing an existing source to a selected account preflights collection with that binding before commit. Saving the binding and removing source-local copies of the selected connection's credential names is one transaction; a failed check or cleanup preserves both the old binding and its credentials. Other source secrets remain independent. Source-secret writes serialize with binding and reject account-managed names (`AUTH_CREDENTIAL_MANAGED`). A local credential requested at an exact destination already managed by a configured account requires explicit binding (`AUTH_CONNECTION_REQUIRED`), rather than sending a stale copy. Neither this diagnostic nor re-login selects accounts by name, domain or singleton inventory. Re-login updates the selected connection's single bundle for its linked sources; it does not rewrite unbound sources.

Adapters may declare `authRequirement: { driverKey }` as an authoring hint. They carry no login code, secrets or selected account. Source binding is authoritative; collectors keep using the credential names declared in credentialTargets.

Saving a driver compiles it without performing a real login. Many sources and adapters can reuse the same connection. Display names never choose an account; no new tenant system is introduced.

```ts
interface LoginDriverDefinition {
  apiVersion: 1;
  methods: Array<{
    id: string; // ^[a-z][a-z0-9_-]{0,63}$, unique within the driver
    label: string;
    description?: string;
    verification: 'required' | 'optional';
    outputs: string[]; // the subset of definition.outputs this method produces
    requiredCapabilities: string[]; // required only by this method, e.g. oauth2.authorization_code
  }>;
  defaultMethod: string;
  requiredCapabilities: string[]; // required capabilities shared by all methods; method-exclusive ones go in methods[]
  outputs: Array<{
    name: string;
    label: string;
    kind: 'secret' | 'cookies' | 'oauth2';
    required: boolean;
  }>;
}
interface LoginDriverRecord {
  key: string;
  name: string;
  description: string;
  definition: LoginDriverDefinition;
  code: string; // orchestration module TypeScript, default export AuthHandler
  computations: Record<string, string>; // name -> computation module source, default export AuthComputation; {} when there is no algorithm
  codeHash: string;
  updatedAt: string;
}
```

The definition is JSON-schema-validated data; arbitrary code must not be executed to read its methods. Growing method counts/names must not require SDK changes; apiVersion is the execution contract version, not a per-driver historical version. The first version implements only apiVersion=1; an unrecognized version is rejected explicitly and never guessed at.

### 2.2 Installation binding and permissions

Minimal connection fields: id, label, driverKey, params, policy, credentialTargets, useProxy. defaultMethod may override the driver default, but must be a declared method. params is JSON and must not contain Cookie/Token/client secret.

policy is written by the owner's administrative action; the driver may only read its safety summary and cannot modify it. Endpoint/field requirements proposed by the driver in its code do not constitute authorization; all requests are again subject to the host's network policy checks, including an explicit private-IP allowlist where configured. Approving authorization domains for a new source remains installation data and must not become site-specific host code.

```ts
interface AuthBindingPolicy {
  network: Array<{
    id: string;
    origin: string; // exact HTTPS origin; ordinary public research may allow HTTP; sending secrets requires HTTPS
    pathPrefix: string; // path-boundary matching, not arbitrary string startsWith
    methods: Array<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'>;
    publicResponsePaths: string[]; // JSON Pointer; only public business metadata may be exposed, no credential subtrees
    displayResponse?: 'image'; // explicitly allows using an image response of that endpoint for an interaction; arbitrary secrets-to-image conversion is not allowed
  }>;
  browserOrigins: string[];
  cookieDomains: string[]; // exact host/domain set; parent domains or public suffixes are not inferred automatically
  externalOrigins: string[]; // origins of authorization endpoints the user can open
  callbackIssuers: string[]; // allowed issuers; an empty array means the flow claims no issuer validation
  secretCompute: boolean; // default false; whether ordinary site credentials may be fed into isolated computation, set explicitly by the installer
  secretPageOrigins: string[]; // exact HTTPS origins allowed to receive ordinary site secrets injected into page execution; default []
  maxSessionSeconds: number; // installation default 600, upper bound 1800
}
interface CredentialTarget {
  output: string; // a name in definition.outputs
  secretName: string; // the collector references it by this name; the guest must not rename it on the fly
  format: 'secret' | 'cookie_header' | 'browser_cookies_json' | 'oauth2';
  useAt: string[]; // exact destination origins; secrets may only be sent to these sites
}
```

- Non-secret protocol parameters such as the callback/token endpoint, OAuth clientId, and scopes go into the binding's protocol configuration; clientSecret only references an encrypted secret name that the platform stores in settings, and it must not be stuffed into params, the driver definition, or tool output.
- credentialTargets may write the same cookies output as both browser_cookies_json and cookie_header under two approved secret names. A multi-domain Cookie header must be filtered by the concrete destination origin; concatenating the full jar and sending it to all domains is forbidden.
- Connection login, configuration changes, credential writes and refresh use the same connection lock. Source binding edits use the source lock and validate the referenced connection; no source credential replication occurs.
- The binding supports public OAuth clients (no client secret) and confidential clients; registering the third-party application/redirect URI is deployment data and an external service requirement, not a modification of the OmniWeaver kernel.
- LoginDriver does not live in the platform_adapters collection-module space: their execution contracts, authorization scopes, and lifecycles differ. The two may reuse compiler/store infrastructure functions, but never mix code entry points.

### 2.3 Saving and updating

Drivers may declare optional `definition.setup`: reviewed installation defaults (`params`, `policy`, `credentialTargets`, `oauthProfiles` without clientId/clientSecretName, `useProxy`) plus plain instructions and an HTTPS developer-console link. This is installation data, never executable UI code or driver-granted permissions. Saving a driver validates the complete template against the normal binding contract before publishing it. The generic Web application form collects only standard OAuth client identifiers and secrets; dynamic site branches are forbidden. `GET/PUT /api/auth/sites/:driverKey/setup` use shared AuthService validation. PUT requires the displayed driver hash and exact profile IDs, derives destinations exclusively from the saved declaration, and atomically saves the non-secret `auth_sites` default and encrypted application secrets. It creates no account, never rewrites account credential bundles and rejects a changed driver snapshot. A blank secret preserves only the same application's saved secret; changing client or protocol configuration cannot replay another application's secret. Application forms return readiness flags, never secret values. These dedicated credential-bearing form methods are host-only; AI authors inspect `auth_drivers_get` and use existing installation/secret tools rather than asking users for secrets in chat. Missing application secrets disable OAuth methods until configured. The server that receives the form and executes the protocol owns the credentials regardless of the user's browser location.

The minimal table columns are fixed as follows; actual SQL is written only to apps/server/schema.sql:

```text
auth_drivers              key, definition, code, computations, code_hash
auth_connections          id, driver_key, config, credentials_encrypted, account_key,
                           auth_context_key, last_completed_method, status timestamps
sources                   auth_driver_key, auth_connection_id
platform_adapters         auth_requirement
app_settings              encrypted auth:<driverKey>:app:<secretName> values
```

Orchestration code is at most 64 KiB; computation modules at most 16, each 256 KiB, 1 MiB total for all modules; definition at most 32 KiB; binding params/policy/profile each at most 64 KiB. methods 1..20, outputs 1..20, each method.outputs non-empty with at least one output whose required=true, network grants 0..50 (may be empty for purely offline imports); fields id/name unique. Method/output/capability references must be validated at save time; bindings failing type or URL/destination validation are not persisted.

When saving a driver, the definition, TypeScript AuthHandler contract, all AuthComputation modules and capability names are validated together; no real login is performed. Connection save separately validates policy/targets/profiles against that driver. New sessions read current code; active sessions keep their code/definition/connection snapshots.

The first version stores no driver history table; the active snapshot lives in memory and is cleaned up on expiry. Connection changes require the connection lock; a code update does not replace an old session waiting for a verification code. codeHash is a normalized content hash over the orchestration source, the definition, and the computation sources sorted by name; any module change produces a new value. codeHash is used for snapshot and refresh consistency, not as a historical version system.

The capability catalog distinguishes platform support from what this binding has approved; each method's required set = global requiredCapabilities ∪ this method.requiredCapabilities, then compared against host-resolvable and binding-allowed capabilities. A missing OAuth capability only disables the corresponding method and must not make the same driver's Cookie import unusable too. A pure compile-save may accept a capability the platform knows but currently has not enabled; unrecognized names are rejected at save.

Published apiVersion=1 semantics stay stable; capability additions only extend the discovery list and optional fields. When a breaking change is genuinely needed, use a new apiVersion; old drivers must not be executed directly under new semantics.

## 3. Dynamic execution contract

### 3.1 Events and results

The number of entry points is not a design goal. The dynamic module's default export is one event-handling function covering begin, user action, timers, callbacks, protocol completion, verification, and refresh. All sites reuse the same event/result model.

```ts
type AuthJson =
  null | boolean | number | string | AuthJson[] | { [key: string]: AuthJson };
type AuthRef = { ref: string }; // randomly generated by the host; type and purpose come from the server's table lookup; JSON shape does not imply validity
interface AuthInputEvent {
  type: 'input';
  interactionId: string;
  actionId: string;
  values: Record<string, string | boolean | AuthRef>;
}
type AuthEvent =
  | { type: 'begin'; method: string }
  | AuthInputEvent
  | { type: 'timer'; key: string }
  | { type: 'callback'; channel: string; response: AuthRef }
  | {
      type: 'protocol';
      operation: AuthRef;
      status: 'completed' | 'denied' | 'failed';
      result?: AuthRef;
      errorCode?: string;
    }
  | { type: 'verify'; credentials: Record<string, AuthRef> }
  | { type: 'refresh'; credentials: Record<string, AuthRef>; data: AuthJson };

type AuthOutput =
  | {
      outcome: 'wait';
      state: AuthJson;
      interaction?: InteractionDraft; // omit to keep the existing interaction; clearing is controlled explicitly via clearInteraction
      clearInteraction?: boolean;
      wake?: { key: string; afterMs: number }; // a single timer; event/protocol listeners are maintained through host handles
    }
  | {
      outcome: 'complete';
      credentials: Record<string, AuthRef>;
      verification:
        { status: 'unverified' } | { status: 'verified'; evidence: AuthRef };
      refresh?: { data: AuthJson; notBefore: string }; // custom refresh: JSON without session handles/secrets; ISO timestamp with time zone
    }
  | {
      outcome: 'fail';
      code: string;
      message: string;
      details?: Record<string, string | number | boolean>;
    };

type AuthHandler = (ctx: AuthContext) => Promise<AuthOutput>;
interface AuthContext {
  event: AuthEvent;
  state: AuthJson;
  method: string;
  params: AuthJson;
  now: string;
  sdk: AuthSdk;
}
```

`InteractionDraft` and `AuthSdk` are defined below. Dynamic code is never allowed to set session.status, database primary keys, permissions, or expiresAt directly; the host derives the public status from results and transactions.

Failure diagnostics use the declared string code/message and a details record of finite primitive JSON values; nested objects/arrays are invalid driver output. Redact actual known sensitive string values before clipping diagnostic text, including codes and detail keys/values. Codes containing such values fall back to AUTH_FAILED. Failure diagnostics also redact short submitted strings; do not infer that a short OTP or credential is public. Schema field names remain structural unless they literally echo a known sensitive value. The existing event-output byte budget still applies.

### 3.2 How it connects to the existing runtime

Production composes bounded execution capacity separately: up to 100 collection/report guests, four processing-workflow guests, one auth-event guest and one nested no-IO computation guest. Verification computations use that same dedicated computation pool. A driver may await computation while its event guest holds capacity, so those two calls must not share a saturated pool. The aggregate maximum is 106 guests at these defaults. Low-memory mode shares one collection/workflow slot, while auth events and nested computations retain their independent slots (three guests in total). These are admission ceilings, not a throughput or memory-size guarantee. Existing injected executors remain supported for fixtures; production wiring provides independent child execution.

Login creation is a service-owned lifecycle, independent of acknowledgement delivery. Each of the three start entry points accepts optional `requestId` (a client-generated UUID) and `retry` through the named start options. One authenticated client and request ID bind to exactly one operation kind and supplied intent, including the method and selected template. Duplicate creation requests join preparation or read the current session; changed intent returns `INPUT_CONFLICT`. Explicit restart, method change and a different account use a new ID. Requests without an ID retain ordinary start semantics. `retry:true` requires the ID and is lookup-only: an unknown/expired request or a service restart returns `LOGIN_SESSION_UNAVAILABLE`, never silently starts authorization. Check saved accounts before explicitly beginning again. Recovery preserves active code/config snapshots and terminal credential outcomes; it cannot roll back an acknowledged or unacknowledged commit.

Web drains its own earlier start and cancellation before reopening the same existing connection, because the shared start entry point deliberately resumes an active session. This fence does not merge another account's intent or block unrelated new-account starts. Closing a waiting window prevents its not-yet-dispatched creation; late known commits refresh the real account inventory without reopening or taking over another window. Stop and start preparation remain owned until all earlier client callbacks settle.

The host retains at most 128 start receipts in process memory, scoped by authenticated client. It stores only a keyed intent digest and the session association, not raw installation parameters; the digest key is service-local and erased on close. Terminal receipts expire with their session after ten minutes; shutdown drains preparation and clears them. Four active login slots reserve before the first asynchronous driver/template or connection preparation read, transfer once to the published session and release on rejected preparation. A duplicate recorded intent is resolved before reserving another slot. Reading a known receipt remains possible at capacity. Client revocation also stops pending preparation, rejects new starts during that cleanup and drains owned events/credential writes before reporting completion. No pending preparation may publish a session after its owner is revoked. An already started credential commit retains its actual outcome; other clients remain independent.

Event and nested computation admission wait for runtime capacity within their existing abort deadlines; waiting does not extend event/session or computation budgets. Cancellation and host shutdown abort queued work and prevent late credential commits.

Shutdown also waits for asynchronous login/verification preparation and standard-protocol requests, then releases session resources before storage closes. An event settles every host capability it has already started before publishing an interaction, accepting completion or advancing to the next event. A guest returning without awaiting a capability does not transfer ownership out of that event. Dynamic computations, verification computations and built-in value matching share the same session call counter and per-event computation time budget; failed computations consume their elapsed time too. A computation exception never becomes a public error merely because its text starts with `AUTH_`.

- AuthHandler is `(ctx) => Promise<JSON>`, which matches runtime.execute's current default function entry; no OAuth/login state machine needs to be added to the runtime.
- collector-sdk gains the public type entry `@omniweaver/collector-sdk/auth` with matching host/guest constructors; the contract remains typed while guest Node/npm imports run only inside the isolated executor; host Node objects, files, env and database are never exposed.
- Every event gets a fresh isolated Node guest execution, released when execution ends; while waiting for the user there is no pending JS Promise/call stack. State is passed back by the host; the browser/secret/callback/protocol handles are held by the host session. A returned wait must have at least one of: a pending interaction, a valid wake, a callback still being listened to, or a protocol task; otherwise AUTH_DRIVER_OUTPUT_INVALID, and it must not be allowed to sit forever in a state with no advancing condition.
- Per event: 30 seconds, 256 MiB, 100 host calls, at most 256 KiB of output; state 64 KiB; driver code 64 KiB. Per session at most: 2048 sealed handles, 16 MiB of sealed content, 3 browser pages, 4 callback receivers, 2 protocol tasks; exceeding limits yields AUTH_RESOURCE_LIMIT, with all resources released at terminal states. Per session at most 512 events and 3000 host calls. A single network operation is capped at 15 seconds; timer wakes are at least 1 second and at most 60 seconds, rate-limited by the server.
- Inputs and outputs are validated by schema; state must be JSON only — opaque session handles are allowed, but functions/DOM/Promises are not. The orchestration VM only touches secret references; the isolated computation VM is the single controlled exception for plaintext computation defined in §5.4, and its results/exceptions must not flow back as plaintext. The sizes of input, state, response refs, and output are all validated before and after serialization; unknown fields are not passed through.
- The host dispatches events for the same session serially; while waiting for the user it may listen for timer and callback simultaneously, but each event is processed exactly once. Consecutive events must not re-enter the same VM.
- clean-up is performed by the host uniformly closing the resources it created, without relying on malicious/broken dynamic code running finally. Normal/failure/cancel/expiry all clean up; after an abnormal restart the session is lost and the result is reported honestly as unavailable.
- Driver updates during wait/commit do not switch code; a service restart does not restore old sessions. Resumable long-term credential refresh uses a persisted refresh recipe and never revives a user login session.

### 3.3 Server-side events and interaction errors

- Dynamic output violating the schema, referencing an invalid handle, or containing block/control types the host does not support: `AUTH_DRIVER_OUTPUT_INVALID` or `AUTH_SDK_UNSUPPORTED`; the current session fails and old credentials are preserved. Diagnostics include driverKey/codeHash/safe field paths and can be handed to AI to fix the dynamic code.
- Error codes are not automatically converted into a fallback page or a different login method. An AI fix must pass compile/preview validation again before a new session adopts the fixed code; failures do not trigger unbounded automatic code rewriting/re-login.
- When server output is legal but some external client does not understand a new optional display capability: the client opens the same platform session via fallbackUrl; this is compatibility handling.
- New method ids, site field names, or action ids are not "unknown protocol types"; they are dynamic strings by design and do not trigger SDK changes.

## 4. Composable interactions

### 4.1 One interaction type, several generic elements

`qr/form/oauth/device_code` are not made into top-level mutually exclusive interaction enums. The unified Interaction is one interaction card that may contain multiple display blocks, fields, and actions: e.g. "QR code + expiry note + refresh button + switch to Cookie method" needs no new kind.

```ts
interface AuthAssetView {
  assetId: string;
  resourceUri: string;
  mimeType: string;
}
type DisplayBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; image: AuthAssetView; alt: string }
  | { type: 'code'; text: string; label: string; copyable: boolean }
  | {
      type: 'link';
      href: string;
      label: string;
      purpose: 'authorize' | 'help';
    };
interface InputField {
  name: string;
  label: string;
  control: 'text' | 'password' | 'textarea' | 'select' | 'checkbox';
  sensitive: boolean;
  required: boolean;
  inputMode?: 'text' | 'email' | 'tel' | 'numeric' | 'url';
  autocomplete?: 'off' | 'one-time-code' | 'username';
  minLength?: number;
  maxLength?: number;
  options?: Array<{ value: string; label: string }>;
  help?: string;
}
interface InteractionDraft {
  title: string;
  blocks: DisplayBlock[];
  fields: InputField[];
  actions: Array<{
    id: string;
    label: string;
    submitFields: string[]; // which fields this button collects; may be empty for resend/refresh
    cooldownMs?: number;
  }>;
  expiresInMs?: number;
}
```

The host adds interaction.id, expiresAt, and validates all URLs/assets/lengths. Field names and action ids are site data; phone/email/otp/totp/recovery_code do not need to be added to a platform enum. Business format validation happens in the dynamic code and reference-based operations, never by sending arbitrary regex/JavaScript/HTML down to the frontend for execution.

- 1..20 blocks, 0..10 fields, 0..8 actions; at most 64 KiB per field, 256 KiB of total input; titles 200 characters, text blocks 4000 characters. Links must be host-approved; images must be temporary assets of the current session.
- required applies only to the fields selected by that action.submitFields; the “重发验证码” (“resend verification code”) action must not become unclickable because another field is required. Password/OTP/Token/Cookie default to sensitive=true; a driver setting false cannot change how the platform treats an already designated secret.
- `code` is for displaying a device user_code or public pairing instructions; the OAuth device_code is a secret and must never be placed here.
- Links are URLs the user opens explicitly and never auto-request authorization sites; MCP image/code/link/text becomes standard content blocks plus structured fields, and the Web uses the generic renderer.
- QR is an image; device code is code + link (optionally plus a QR image); OAuth/redirect authorization is a link; OTP is a sensitive text/password with inputMode=numeric; all of these can be combined with other blocks.

### 4.2 Submission dedup and step updates

The public submit input gains `{sessionId,interactionId,actionId,submissionId,values}`. submissionId is a UUID generated by the client for each user action; a network retry reuses the same ID. Within the current session the host caches received IDs and a digest of the parameters; a duplicate with identical values returns the current view without sending another OTP or exchanging an authorization code again; the same ID with different values returns INPUT_CONFLICT. The secret value digest uses an HMAC with a session-random key, kept only in memory; a low-entropy OTP hash must never hit logs.

Different actions must use a new submissionId. Action cooldown and the session-wide input limit (30 accepted actions) are enforced by the host; wrong verification-code attempts are managed by the dynamic state, alongside the host's cap of 10 sensitive inputs. Resends count against the action count; format errors do not consume the site's verification attempts.

The host-generated interactionId is single-use; accepting a submission consumes that step, and new input/resend must come from a new interaction returned by the handler. A duplicate submissionId for an already consumed step can be looked up against the current state; other older steps return INTERACTION_STALE.

QR/web auto-refresh can be handled by a timer returning a new Interaction, with the old card expiring. Cancel is a separate tool, not an action that dynamic code could hide.

## 5. Secrets, HTTP, and browser capabilities

### 5.1 Reference model

The AuthRef's real table entry records kind, session/binding, allowed purpose/destination, and validity. Copying the JSON shape cannot forge a valid entry; cross-session references and expired references always fail. Only non-secret public values can be read directly by the guest.

Sensitive input, Cookies, Tokens, authorization codes, refresh_token, client_secret, PKCE verifier, and device_code are held in escrow by the host. The orchestration module receives AuthRefs and cannot read plaintext through the ordinary SDK; allowed site-specific computation resolves designated inputs in the independent VM of §5.4, and when a page genuinely must handle secrets, the controlled path of §5.5 is used. "Dynamic code never reads any plaintext" must not be proclaimed as an absolute promise coexisting with custom algorithms.

State may store these references, but references are valid only within the current session/authorization scope. When persisting credentials, store the host-resolved encrypted value; a random reference string must never be mistakenly stored as a Token.

```ts
type SecureValue =
  | null
  | boolean
  | number
  | string
  | AuthRef
  | SecureValue[]
  | { [key: string]: SecureValue };
interface AuthRequest {
  timeoutMs?: number; // optional lower deadline, 1..20000 ms; host/event ceilings still apply
  grant: string; // an approved id in policy.network
  path: string; // relative path; the host builds the URL and prevents escaping the origin/pathPrefix
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, SecureValue>;
  oauth2?: AuthRef; // host injects the access token of an opaque OAuth bundle as Bearer; requires an approved HTTPS resource origin and no explicit Authorization header
  cookies?: AuthRef; // the host generates the Cookie header from the Cookie reference according to the target URL
  query?: Record<string, SecureValue>;
  json?: SecureValue;
  form?: Record<string, SecureValue>;
  body?: SecureValue;
}
interface SealedResponse {
  ref: AuthRef;
  status: number;
  public: AuthJson; // only the JSON Pointer projection allowed by binding policy
}
interface AuthSdk {
  application: { credentials(profile: string): Promise<{clientId: string; clientSecret: AuthRef}> };
  compute(options: { name: string; input: SecureValue }): Promise<AuthRef>;
  crypto: {
    digest(
      algorithm: 'sha256' | 'sha1' | 'md5',
      value: SecureValue,
    ): Promise<AuthRef>;
    hmac(
      algorithm: 'sha256' | 'sha512',
      key: AuthRef,
      value: SecureValue,
    ): Promise<AuthRef>;
  };
  http: { request(request: AuthRequest): Promise<SealedResponse> };
  values: {
    select(value: AuthRef, pointer: string): Promise<AuthRef>;
    format(
      value: SecureValue,
      encoding: 'text' | 'json' | 'form' | 'base64' | 'url',
    ): Promise<AuthRef>;
    test(
      value: AuthRef,
      rule: {
        op: 'exists' | 'equals' | 'matches';
        expected?: string;
        pattern?: string;
      },
    ): Promise<boolean>;
  };
  assets: {
    image(
      input: { response: AuthRef } | { qrText: string | AuthRef },
    ): Promise<AuthAssetView>;
  };
  cookies: {
    capture(options: { from?: AuthRef; output: string }): Promise<AuthRef>; // from=current browser page; omitted=session HTTP jar
  };
  credentials: {
    normalize(
      value: AuthRef,
      format: 'secret' | 'cookie_header' | 'browser_cookies_json',
      output: string,
    ): Promise<AuthRef>;
    verify(
      source: AuthRequest | AuthRef,
      expect: AuthVerificationRule,
    ): Promise<AuthRef>;
    identify(
      source: AuthRequest | AuthRef,
      expect: AuthVerificationRule,
    ): Promise<AccountResolution>;
  };
  browser: {
    open(options: { url: string; credentials?: AuthRef }): Promise<AuthRef>;
    command(
      page: AuthRef,
      name:
        | 'navigate'
        | 'click'
        | 'fill'
        | 'press'
        | 'wait'
        | 'extract'
        | 'network'
        | 'screenshot',
      args: Record<string, SecureValue>,
    ): Promise<SealedResponse>;
    evaluate(
      page: AuthRef,
      options: { expression: string; input: SecureValue },
    ): Promise<SealedResponse>;
    close(page: AuthRef): Promise<void>;
  };
  callbacks: {
    create(
      options: CallbackSpec,
    ): Promise<{ receiver: AuthRef; url: string; state: AuthRef }>;
  };
  links: {
    create(options: {
      origin: string;
      path: string;
      query?: Record<string, SecureValue>;
    }): Promise<string>;
  };
  oauth2: { begin(options: OAuthBegin): Promise<ProtocolStart> };
  protocol: { status(operation: AuthRef): Promise<ProtocolStatus> };
}
```

`CallbackSpec`, `OAuthBegin`, and protocol results are in §6. SealedResponse.status is the actual status for HTTP; for browser commands with no HTTP, success is 200; errors go through SDK error codes, never faking third-party statuses. The SDK adds reference-passing capability on top of the existing HTTP/browser broker and never exposes Node/Playwright objects to the guest. Only the host resolves references inside templates, which are then injected by field position and allowed purpose.

`application.credentials` requires the declared capability of the same name and a configured profile on this connection. It returns the public client ID and a sealed client-secret reference, authorized only for POST to that profile’s exact HTTPS token endpoint. Select/format/crypto/computation preserve this restriction; the token response itself uses ordinary sealed-response rules. Missing secrets fail explicitly. This supports native application credentials without importing a site protocol into the host.

### 5.2 Responses and custom protocols

Subsequent HTTP requests reuse the session jar's cookies within approved cookie domains and the cookies' domain, path, Secure and expiry restrictions. An explicit Cookie header or cookies reference takes precedence. HTTP `cookies.capture` returns individual browser-format cookies, preserving scope, expiry, HttpOnly and SameSite; it never substitutes a domain plus an entire Cookie header for the individual records. Stored browser-cookie bundles are decoded into the same sealed representation for independent verification and refresh.

The root value of an HTTP ref is the JSON body parsed per content-type; non-JSON is UTF-8 text; values.select uses RFC 6901 JSON Pointer, so /access_token inside JSON denotes the corresponding field. HTTP status is exposed separately; response headers are sealed by default and Set-Cookie goes into this session's Cookie jar. The root value of a callback ref is an object built from acceptedParameters; duplicate keys are rejected rather than picking one arbitrarily. The root value of browser.command.ref is that command's JSON result; extract/evaluate default public to an empty object (except approved public projections), and network returns a list of sealed response references, statuses, methods, and sanitized URLs without showing sensitive headers/body to the guest; the same select/format/test set can operate on these references.

- http.request always preserves the original response as a sealed ref. `public` only projects non-secret fields approved by the installation policy; the driver must not widen the public scope itself by passing different JSON Pointers. Error codes/status, QR code URLs/challenge ids can be approved by the owner once the interface is understood.
- select yields an AuthRef even when extracting a single value; format keeps the output of splicing/encoding secrets as a reference. values.format's text encoding only permits scalars or scalar arrays (concatenated in array order); json/form/base64/url encodings build references by the standard rules; a reference object itself must not be treated as a string to encode. values.test returns a boolean and is only for conditional judgment; the pattern is at most 256 characters, the input at most 64 KiB, matching runs only in an isolated execution with a bounded deadline, never on the Node main thread with untrusted backtracking regexes; it reuses the computation execution facility and returns AUTH_COMPUTE_LIMIT on timeout. These capabilities are not a guarantee of an information-flow proof against a fully malicious authorization code; trusted destinations and the absence of a raw-value API are the practical boundary.
- Whether a field returned by an unknown API is sensitive cannot be proven automatically from its name. Everything is sealed by default, and any install-time change to a public projection is reviewed as a credential-purpose change; a JSON Pointer root path may not expose an entire credential-bearing response.
- Even when the target is the public internet, a secret ref must not be sent to an arbitrary public address. References carry useAt; only the intersection of policy and reference authorization may be sent to. Every redirect hop is re-checked, and sensitive headers/body are not forwarded across destinations.
- Custom OTP/challenge response interfaces use ordinary HTTP + SecureValue. sdk.crypto.digest/hmac and values.format/select are common convenience primitives, not a whitelist of what dynamic algorithms may do; when a site needs AES/RSA/SM2/SM3, custom encodings, sorting, signing, or multi-round computation, use sdk.compute to run ordinary dynamic algorithms. SHA-1/MD5 are for compatibility with site-published protocols only, not for platform cryptography. An SDK change must not be demanded just because an existing convenience method does not cover some algorithm.
- Derived references inherit the intersection of the original value's purpose and useAt. Sensitive input is by default usable only for this binding's authentication requests and declared outputs; the OAuth client secret may only be used for the designated token endpoint, and value transformations must never turn it into a displayable URL.
- credentials.verify returns a host evidence reference recording the request/candidate credential reference lineage and the judgment result; on verification failure it throws LOGIN_INVALID_CREDENTIALS. Dynamic code is still responsible for choosing an identity check with business meaning; the host does not claim it can prove that any API response implies the correct user.
- `complete verification=verified` must carry valid evidence for the current candidates or standard OAuth protocol evidence; a guest merely returning true is not sufficient. Only methods that permit unverified may explicitly import unvalidated values.

### 5.3 Browser security and formats

The browser context belongs to the session; navigation, subresources, proxy, and Cookie domains are constrained by the host's policy. On failure there is no fallback to a default shared context. Browser authentication does not expose raw CDP/Node/Playwright objects. Controlled command/extract uses selectors/attributes/text; sdk.browser.evaluate is a separate page-execution entry whose parameters are injected independently via input and whose result is sealed; its network/leakage risk differs from pure computation, so the rules in §5.5 apply. network only reads sealed responses of requests authorized in the current session; request ids from other origins must not be forged. Images/text allowed for display must be converted safely per the rules.

browser.command arguments generate a strict schema per name: navigate={url}, click={selector}, fill={selector,value}, press={selector?,key}, wait={selector?,text?,timeoutMs?}, extract={selector,attr?,text?}, network={requestId?,limit?}, screenshot={selector?,fullPage?}; unknown commands/arguments are refused. The public projection of sealed extraction data follows installation rules; screenshot is a host exception that only returns an asset reference. When an HTTP API returns a QR code image, assets.image({response}) only accepts the current response whose policy marks displayResponse=image; when the API returns a public QR text, assets.image({qrText}) generates a temporary PNG. The complete resolved public text must be well-formed Unicode and no more than platform_contract.authLimits.qrTextCharacters (4096 UTF-16 units); larger or malformed input fails with AUTH_IMAGE_INVALID before image generation. Never truncate a URL or signed authorization payload to make it fit. Encoding an ordinary secret ref into a displayable QR code is refused. The screenshot command's public result is a temporary asset reference; field filling may use OTP/password AuthRefs and does not return the filled values. Cookie extraction uniformly uses sdk.cookies.capture — with from omitted it reads the session's HTTP jar, and with from=page it reads that browser context; both return references with a bound purpose. Cookie extraction and format conversion are handled by the host, preserving domain/path/expiry/HttpOnly/SameSite, and unrelated domains and public suffixes are rejected. Tokens do not change character semantics; OTPs keep leading zeros and must not be Number()'d first.

sdk.cookies.capture / credentials.normalize may only output an output declared in the definition and already mapped by the binding. `credentials.normalize` converts between cookie formats: a pasted `Cookie` request header becomes Playwright cookies with the target's first `useAt` origin as `url`, an array becomes a semicolon-joined header, and any other shape fails with `AUTH_CREDENTIAL_INVALID`. Credential commit rejects a `browser_cookies_json` value that is not a non-empty array of `{name, value, url|domain}`, so a malformed import never replaces usable browser cookies with something the browser host cannot inject. Phone numbers may be treated as sensitive input. Manual CAPTCHA is in §5.6; the scope for complex CAPTCHAs and hardware authentication follows §1.1, and an external page link must not be used to pretend a remote browser has been verified.

### 5.4 Generic dynamic computation: secret input, pure algorithms, sealed output

This is a base capability of this round, not a list of per-algorithm host functions. A driver's recorded computations is an object mapping names to TypeScript module sources; each module default-exports an AuthComputation. The orchestration module calls `sdk.compute({name,input})` and the host selects the module from the current session snapshot; it must not be allowed to pass function closures, arbitrary file paths, or ad-hoc source code for the host to eval. compute returns an ordinary result reference with no administrative powers like evidence/browser/protocol; a computation result that happens to look like {ref:...} is not recursively parsed into a host handle.

```ts
interface AuthComputationContext {
  input: AuthJson; // only inside this isolated VM; approved references are resolved to their JSON plaintext
  now: string; // the host injects the call time; site time deltas are passed as explicit input
  randomBytes(length: number): Promise<number[]>; // the only host capability: system CSPRNG, 0..4096 bytes
}
type AuthComputation = (
  ctx: AuthComputationContext,
) => AuthJson | Promise<AuthJson>;
```

#### Saving, execution, and return

1. When saving a source's or adapter's `auth`, code/definition/computations are accepted. All computation modules are checked by a separate CompileContract for the AuthComputation default entry, and the orchestration module is checked for AuthHandler; neither is a Node module the host can import.
2. The host confirms that name exists in the snapshot, that the compute capability is declared, that binding.policy.secretCompute=true (when secret references are included), and recursively validates every reference's session/purpose/expiry/size. Public JSON does not need secretCompute authorization but is still subject to the compute capability and limits.
3. A separate runtime.execute call is made; the computation VM's capability table registers only the random byte source. The login orchestration's http/browser/log/callback/credential capabilities must not be reused. The host resolves references in the designated input and injects them according to the actual object/array structure; it must not stuff the whole session or all secrets in.
4. Inside its own VM the dynamic computation may read that plaintext and run ordinary TS/JS, BigInt, TypedArray, etc. It may import Node/npm crypto inside the configured isolated executor. Dependency installation runs in a separate bounded installation phase with no input, host business capabilities or persistent workspace. Computation receives no execution network and no persistent filesystem; its writable paths are disposable memory-backed storage. Input stays in host memory, Docker logging is disabled and no host library/DOM/database is exposed.
5. All normal return values are re-stored in the host reference table as an AuthRef; the orchestration module never gets plaintext, and structured results can keep taking references via values.select. The return must be bounded JSON; bytes go into integer arrays or explicit hex/base64 strings, and ArrayBuffer/BigInt/class instances must not be silently serialized. BigInt must be explicitly converted to string/bytes by the module.
6. The result ref produced by compute inherits the intersection of useAt and purpose restrictions of all secret inputs; values do not automatically become public because they were encrypted, digested, or encoded into something that looks unreadable. Output must not flow directly into display blocks, params, plaintext state, logs, or generic tool results.

#### Credential boundary

- Allowed inputs: passwords/OTP/Tokens collected in this session, authorized site challenges, candidate responses, and ordinary credential references that the verify/refresh events grant to this computation. String rearrangement, serialization, encoding, AES/RSA/SM-family operations and other site-specific algorithms may run inside the computation; a new algorithm only updates the computations sources.
- The standard OAuth module's client_secret, PKCE verifier, raw authorization code, device_code, etc. are marked protocol_private and cannot be compute/page inputs; there is no function for reading them publicly. The standard refresh_token is used by the protocol module; a custom non-standard refresh receives an explicitly authorized custom credential ref. protocol_private must not be downgraded via select/format/compute.
- `sdk.crypto.digest/hmac` can serve as a fast path so that a computation module does not have to be written for every SHA operation; but they do not bound what algorithms may be written. Installation policy only decides which secrets may be used where, and does not enumerate AES/RSA or per-site algorithms.
- Isolated computation permits plaintext; it is the precisely defined exception to "credentials are not exposed in ordinary collection/orchestration code" — this set of code with the power to handle secrets must not be mixed with the generic collection guest. The collector's ctx still has no readSecret or computeSecret power.

#### Limits, randomness, and errors

- Each compute is separately time-limited to 5 seconds and 256 MiB, with a parse-of-input size of at most 256 KiB, output of 256 KiB, a maximum of 4096 bytes per random read, and 16 KiB cumulative per computation. Per login event the cumulative computation wall clock is at most 10 seconds, and per session at most 100 compute calls, both counted against the total event/session budgets; exceeding them yields AUTH_COMPUTE_LIMIT.
- Randomness must use ctx.randomBytes; Math.random must not generate cryptographic randomness. now is injected ordinary data. Guest process/env and Node crypto are container-owned, not host objects; host environment, persistent files and execution network are unavailable. Node crypto may be used for secure randomness. The JS environment is declared by platform_contract; Each Node executor requires the separate real smoke suite.
- The size cap for pure JS libraries embedded in source comes from the record/module limits. The compiler uses a host-specified maxSourceBytes of 256 KiB for computation modules while ordinary collection/orchestration remains 64 KiB; this is a generic compile configuration, and guests cannot raise their own quota.
- The computation VM has no console/log; exception message/stack and pre-return debug data are never forwarded to the orchestration, AI, or regular logs. Compile diagnostics may report module name and line/column; execution errors return only AUTH_COMPUTE_FAILED, module name, code hash, safe line/column, or timeout type — never exception text that might contain passwords. Errors do not automatically retry side-effectful login requests.
- References and buffers are released at the end of the VM/Worker lifecycle; secret input/output must not be written to host disk, Docker logs or persistent workspaces; guest writable paths remain disposable memory-backed storage. No reliance on JS GC to provide verifiable physical memory erasure. The platform guarantees restricted access and no active logging, but does not claim to prove that no side channel exists for an arbitrary malicious algorithm.

#### Which execution environment to use when

| Condition                                                                               | Choice                                                            |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Only public parameters, ordering/paths, etc. are processed                              | Ordinary AuthHandler TS/JS                                        |
| The algorithm needs password/Token/challenge plaintext but not the DOM                  | sdk.compute, an isolated pure-computation VM                      |
| The algorithm must call functions already on the page, DOM/WebCrypto/page session state | sdk.browser.evaluate, in the authorized third-party page context  |
| Standard OAuth state/PKCE/exchange/refresh                                              | the oauth2 protocol module, not rewritten as a computation module |

#### Custom success judgment and evidence

Sites may express login success with nested JSON, HTML, or multiple conditions; hardcoding one equals must not become a new SDK bottleneck. verify supports simple conditions and a dynamic judgment module; in both cases the host issues the request and correlates the candidate credentials.

```ts
interface AuthVerificationRule {
  status: number;
  pointer?: string;
  equals?: string | boolean | number;
  computation?: string;
  accountPointer?: string;
  accountAuthority?: string;
  accountNamePointer?: string;
}
type AccountResolution =
  | {
      status: 'resolved';
      account: AuthRef;
      source: AuthRef;
      identity: 'identified' | 'unknown';
    }
  | {
      status: 'unavailable';
      responseStatus?: number;
      reason:
        | 'transport'
        | 'permission'
        | 'unauthenticated'
        | 'response_mismatch'
        | 'missing_profile';
    };
```

Dynamic judgment uses the same computations mechanism; the input is fixed as `{response:{status,body}}` containing only the sealed observation being checked. Only when the function returns boolean true does the host issue this evidence reference; an unsuccessful predicate fails verification or yields an unavailable optional resolution. Declaring a computation requires the compute capability; network/log/output boundaries are not loosened just because this is a verification function.

Evidence records driverHash, module name, response and candidate reference lineage, and time; it proves "this dynamic check judged this response successful", not that the platform can independently prove any site identity correct. Dynamic code can still judge wrongly; evidence must not be used to demand another per-site host verifier, and reviewers must not be misled into thinking a fixed HTTP 200 is more trustworthy than dynamic judgment.

### 5.5 Page execution: generic interface and visibility boundary

`sdk.browser.open({ url, provider })` supports selecting an installed provider for a fresh session. The optional provider changes the browser backend only. Origin policy, opaque references and credential capture are enforced identically.

`sdk.browser.evaluate(page,{expression,input})` executes the function defined by expression on the currently authorized page, with input passed as an independent argument. expression must be a function expression, e.g. `(input) => window.siteEncrypt(input.password,input.challenge)`, and passwords must never be written into the source via string concatenation. It is not a host eval and receives no Node/Playwright objects.

- expression is fixed in the orchestrated code snapshot, at most 64 KiB; syntax/purpose are validated by the host schema. The page's current top-level origin must be within both policy.browserOrigins and the secret reference's useAt; an input containing secrets additionally requires the origin to be in secretPageOrigins.
- In-page execution can directly reach functions the site's page already provides and browser built-ins; there is no page-specific site SDK. The return value is still a SealedResponse whose ref is an AuthRef (its public defaults to empty). Browser data refs are sealed as secret by default, including when selected or passed to computation; public projections do not make the raw response public. Plaintext must not be returned to ordinary orchestration. Page exceptions uniformly return AUTH_PAGE_EXECUTION_FAILED, never passing through error text/stack; records contain only the command name/code hash/safe locations.
- Only ordinary site credentials are injected; protocol_private refs are refused. Navigation and session state are checked before and after execution, and results are discarded after a cancel or an escape from the origin. Executing in a cross-origin iframe is not implicitly supported this round; if needed, there must be an explicit frame selection and an independent origin check.
- The page has network, DOM, storage, and third-party scripts; this path cannot provide the no-IO guarantee of the pure computation VM. After a password is fed to a page or page function the page can observe it, and scripts may send requests; this matches the actual behavior of submitting a password to an authorized site, but one cannot still claim that AuthRef keeps the password hidden from the site itself.
- The network broker and browser routes continue to constrain navigation/requests. Page Cookies/scripts/screenshots can still leak site data, and log sanitization is not full information-flow isolation. If the browser implementation cannot enforce the required network policy, secret page execution is explicitly refused rather than downgraded to an unconstrained browser.
- One page command at a time per session. evaluate is capped at 10 seconds; when page JS runs an infinite loop, canceling the Promise alone is not enough to stop execution — the page must be closed, and if that fails, its isolated context/process is closed, releasing the session rather than continuing to use a stuck page. Closing a browser shared with other sessions must not cause cross-session impact; if isolated termination is impossible, that capability is unavailable.
- Source executed on the page must be self-contained or call functions the site has loaded; when a pure JS algorithm needs injection, it is passed as part of that same expression, never dynamically loaded from arbitrary host paths or npm. Risk-control outcomes caused by browser environment/fingerprinting are recorded separately, and "the function can execute" is not treated as a guarantee that the site will always accept the login.

### 5.6 CAPTCHA and input combinations

Base support for manual image CAPTCHA and one-time codes, without introducing new interaction kinds.

1. The dynamic driver obtains the current challenge image from an authorized HTTP image response or a browser screenshot, and returns an image plus a sensitive text/password field plus submit/refresh actions; OTP keeps leading zeros.
2. The challenge ID/browser page/Cookie jar/expiry stay in references inside state. A new image produces a new interactionId; a client submitting an answer to the old image gets INTERACTION_STALE.
3. If the old answer event is still executing when the timer returns a new image, the host uses a short critical section to decide ordering: an already accepted answer is processed against its old challenge, and the new display event executes serially afterwards; the old answer must not be applied to the new challenge.
4. Clicking refresh/resend uses submissionId dedup and action cooldown; the driver must not reset the same actionId's cooldown immediately by emitting a new interactionId — the server tracks deadlines by session/actionId. A wrong answer may return a new card with a safe error; past the attempt/session budget it fails, and requests are not sent automatically forever.
5. Web and MCP render the same image and fields, and the user can enter answers on the platform session page. The screenshot region should contain only the challenge, not password/Token inputs or sensitive account pages; the returned image cannot be auto-sanitized, so the driver must choose a sensible region.
6. Manual sliders, click-selects, puzzles, and challenges requiring real device interaction exceed this round's scope: return AUTH_INTERACTION_UNSUPPORTED, clearly state the limitation, and keep the old credentials. Remote desktop/browser takeover will not be introduced automatically, and it must not be claimed that a single screenshot can complete these.

## 6. OAuth, redirect authorization, and device code

### 6.1 Protocol capabilities and site data

OAuth is a host protocol mechanism; site endpoints, clientId, scopes, and extra parameters are binding data, and flow selection and result mapping are dynamic code. The platform's MCP-connection owner pairing authentication and a source's third-party OAuth are two independent paths.

The shared `oauth2.begin` entry does not grant both flows: the host checks `oauth2.authorization_code` or `oauth2.device_code` for the requested grant against the effective driver/method capabilities, including raw capability calls. For `client_secret_basic`, form-encode the client identifier and password independently before building the Basic credential, as required by RFC 6749 §2.3.1; raw concatenation breaks identifiers/secrets containing colon, plus, space or non-ASCII characters.

Device authorization, device polling, authorization-code exchange, refresh and OIDC JWKS retrieval use the shared host HTTP broker, including resolved-address policy, private-IP allowlists and the connection's explicit proxy choice. Read the current proxy configuration per request. These standard-protocol requests have a 15-second ceiling (also bounded by the remaining session/event or JWKS timeout) and a 1 MiB response limit. They refuse redirects: a configured endpoint is not permission to replay a credential-bearing request at its Location. Ordinary auth HTTP retains its existing declared response limits while sharing the same destination/proxy selection. Cancellation/expiry aborts owned protocol requests; shutdown drains them and coalesced refreshes. Keep the existing encrypted credential bundle on failure.

```ts
interface OAuthBegin {
  profile: string; // an approved OAuth profile id within the binding
  grant: 'authorization_code' | 'device_code';
  scopes?: string[]; // a subset of the profile's approved scopes
  parameters?: Record<string, string>; // only non-secret parameter names the profile allows
}
interface ProtocolStart {
  operation: AuthRef;
  blocks: DisplayBlock[]; // links / code / optional image; host-generated, no secrets
}
type ProtocolStatus =
  | { status: 'pending' }
  | { status: 'completed'; credentials: AuthRef; evidence: AuthRef }
  | { status: 'denied' | 'failed'; errorCode: string };
interface CallbackSpec {
  channel: string;
  stateParameter: string;
  expectedIssuer?: string;
  acceptedParameters: string[];
  mode: 'query' | 'form_post';
}
```

The OAuth profile is stored by the owner: authorizationEndpoint?, tokenEndpoint, deviceAuthorizationEndpoint?, issuer?, clientId, clientSecretName?, clientAuthentication (none/client_secret_basic/client_secret_post), scopes, allowedParameters, resourceOrigins, and extra non-secret token request parameters. All endpoints must satisfy the binding network policy and HTTPS. A profile enum is not added for every new site.

The profile's fixed schema:

```ts
interface OAuthProfile {
  id: string;
  authorizationEndpoint?: string;
  tokenEndpoint: string;
  deviceAuthorizationEndpoint?: string;
  issuer?: string;
  clientId: string;
  clientSecretName?: string;
  clientAuthentication: 'none' | 'client_secret_basic' | 'client_secret_post';
  scopes: string[];
  allowedParameters: string[];
  resourceOrigins: string[];
  tokenParameters?: Record<string, string>;
  oidc?: { issuer: string; jwksUri: string; audience: string };
}
```

The profile's endpoints, JWKS, and resource origins are approved through the owner's installation policy. credentialTargets.useAt must not be broader than profile.resourceOrigins. tokenParameters/allowedParameters must not override host protocol fields such as state, nonce, redirect_uri, code, code_verifier, grant_type, client_secret, and client_id. The profile is saved via the binding API; clientSecretName points to separately encrypted application credentials, and the source guest never gets the plaintext.

### 6.2 Authorization code and callback

1. The driver calls oauth2.begin; the host generates state, PKCE verifier/challenge (S256), and an OIDC nonce when necessary, binds session/operation/profile/current step, and returns the authorization URL in blocks.
2. Web/MCP display the same authorization link. The redirect URI is fixed to PUBLIC_BASE_URL + `/api/auth/callback/oauth2/:bindingKey/:profileId` (path parameters use deterministic URL encoding) and is independent of the login session/receiverId. The owner registers this stable URI once in the third-party application. The authorization server calls back to this entry, which requires no platform Bearer; the host associates the unexpired receiver/session via the high-entropy state, and receiverId is used only in memory.
3. The host checks the full state, validity, expected issuer (the profile's fixed value and the response's iss must match), redirect URI, and error/code; duplicate callbacks, wrong state, wrong issuer, or callbacks after cancel are rejected. The binding/profile in the query is never treated as authorization; it must match the object associated with the state. A legal callback is consumed once inside the lock before exchanging; the same callback is not exchanged twice. The callback page records no parameters and never displays the authorization code, using no-store and Referrer-Policy:no-referrer.
4. The authorization code and PKCE verifier are exchanged entirely by the host; request parameters/response tokens never enter the model or the guest. A user submitting `done=true`, clicking a link, or navigating to some URL does not constitute authorization success.
5. On successful exchange a sealed OAuth bundle and evidence are generated and a protocol event is delivered; the driver maps it to the output and completes, and the host saves in a single unified transaction. Denials/errors also deliver an explicit result; unbounded polling is not allowed.

Dynamic code must not dictate an arbitrary redirect URI or override state/nonce/code_challenge/grant_type/client_secret. The redirect URI must exactly match the registered value and contain no random session segment; PKCE is not turned off to accommodate a site. When an unsupported authentication extension is required, a protocol capability gap is reported explicitly.

If a profile uses OIDC and relies on identity claims, the host must verify the signature, issuer, audience, expiry, and nonce before generating identity-related evidence; merely base64-decoding a JWT is not verification. Obtaining a pure OAuth access token proves authorization only, and does not automatically prove the full user identity.

### 6.3 Custom redirects

Non-OAuth redirects can use callbacks.create + links.create: the host generates the receiver and a confidential state, and the callback URL is the stable `/api/auth/callback/custom/:bindingKey/:channel`; at most one valid receiver exists at a time for a given binding/channel. The driver inserts the state reference into parameters of the approved authorization URL. The callback only hands the sealed response of acceptedParameters to the driver, which then uses APIs to exchange/verify candidate credentials.

CallbackSpec.expectedIssuer must belong to binding.policy.callbackIssuers (or be the profile's fixed issuer), and channel is a driver-local name; acceptedParameters must not read arbitrary request headers. Third parties must be guaranteed to return the bound state; sites that do not support state can use an authorization poll keyed to their own transaction id, and an arbitrary callback is never treated as success. receiverId by itself is not sufficient authorization. URL queries may only carry references with a "publishable to the user's browser" purpose (state/challenge); ordinary Token/Cookie/OTP references are forbidden from entering displayable links.

Merely opening an external login page usually cannot give the platform the user's local Cookies. The dynamic flow must have an explicit callback, a device code/transaction poll, or a next step that imports Cookies safely; do not promise "once the user finishes logging in in their browser, the platform automatically shares the login state".

### 6.4 Device code

- The host requests the device endpoint, keeps device_code private, and shows the user only verification_uri, user_code, validity, and the optional verification_uri_complete (origin must be validated).
- blocks are an explanatory text + copyable code + authorize link; the host may generate a QR image from the URL, with no new interaction protocol.
- The host requires a positive safe-integer expires_in and an optional positive safe-integer interval (default 5 seconds); do not coerce arbitrary strings or allow overflow to become a 1 ms timer. It polls per that interval, authorization_pending continues, slow_down adds at least 5 seconds persistently, and transient network/429/5xx errors back off. access_denied/expired_token end the flow. Every timer and late response observes the smaller device/session deadline, including a device that expires before its first allowed poll; terminal cleanup clears the timer. Timer callbacks recheck their due time instead of allowing early wakeups to issue early polls.
- Higher client get rates must not increase token requests, and device_code must never reach the AI. The host delivers completion/failure protocol events, exactly like the authorization code flow.
- The session's total validity is the smaller of the binding cap and the authorization server's expires_in. Exceeding the default 10 minutes requires the owner to set up to 30 minutes; dynamic code cannot renew indefinitely.

### 6.5 Refresh and invalidation

The standard OAuth bundle stores access token, refresh token, expiry, token type, profile id, granted scopes, and other encrypted fields. Collection still references them through the existing ctx.http.request's credential.name, so collection code never handles bundle JSON; the host credential resolver takes the access token per metadata and injects it per token type, handles refresh 60 seconds before expiry, and never exposes the refresh_token to source code. Tokens without expires_in get no guessed lifetime; upon an explicit 401, at most one refresh followed by a retry is performed; non-idempotent requests such as POST must not be replayed automatically, and an error stating credentials were updated/that the caller must decide is returned.

- For the same binding only one refresh of the credential set may run at a time; requests from all sources/outputs wait on the same result; after acquiring the lock the latest value is re-read, and a second refresh must not be initiated with the old refresh token from before the request started. The refresh result and the rotated refresh_token atomically update the single connection bundle, with old values replaced wholesale only after success.
- invalid_grant is marked as requiring re-authorization; transient network failures do not overwrite old values and return a recognizable error. Unbounded automatic re-login is not done. When a third party has already rotated the refresh token but the local transaction fails, the old refresh token must not be replayed: the new candidate is kept only briefly within the current refresh object, while holding the connection lock, for at most two attempts of the exact same database commit/credential-set ID (one short backoff, no second token request). If both commits fail, the current process blocks refreshing that unchanged bundle again and reports re-authorization; a changed credential bundle is a new authorization state. Raw persistence diagnostics are never returned; if the process crashes before persisting, re-authorization may become necessary — the platform cannot roll back third-party token rotation.
- After an OAuth profile/policy change, old refresh tokens must not be sent to new endpoints; re-binding/re-authorization is required.
- OAuth profile fingerprints use canonical JSON with recursively sorted object keys, preserving array order. A schema parse or PostgreSQL JSONB round trip must not invalidate an unchanged profile; changed profile values still require re-authorization.
- Custom refresh uses the same AuthHandler's refresh event, with credentials passed in as references. A single background refresh has a total deadline of 60 seconds; a timer wait (at least 1 second) is allowed but interaction cards/callbacks are forbidden; it returns the relevant outputs that need updating this time (e.g. access/refresh token), updates the single connection bundle atomically, and leaves outputs it did not return untouched. A single token rotation must not be split across multiple inconsistent writes. When user participation is required, AUTH_REAUTH_REQUIRED is returned and the user starts another session.
- For non-OAuth outputs with a stored `refresh.data`/`refresh.notBefore` recipe, managed credential resolution triggers a due custom refresh before injection. This is on-demand and does not create a periodic login task. Concurrent resolutions share the connection's in-flight refresh; failures retain the stored bundle and share a one-minute automatic retry cooldown scoped to that credential version. The refreshed bundle is re-read before returning the selected output. No recipe means no custom refresh. The standard OAuth path remains separate.
- Custom refresh.data stores only non-secret JSON, never session refs. The refresh recipe records driverKey/codeHash, binding/output, the original method, and public data; after a code update, on hash mismatch it first re-verifies/re-authorizes rather than quietly handing the old recipe to new code. No historical code table is added.
- For the verify event the state starts empty and method is the originally authorized method; credentials are read-only references to existing credentials, and complete returns the same reference set plus evidence. Evidence is produced by credentials.verify/standard protocol results; a pure compute output is not evidence-typed even if its content is true. The host only updates the connection check status and does not rewrite secrets. No interaction may be presented during verify; when user participation is required, AUTH_REAUTH_REQUIRED is returned.
- A verify/refresh returning wait must have arranged a timer; unattended callbacks/interactions are not allowed. The background execution cap of 60 seconds applies strictly to the authorized outputs.
- Authentication/refresh never infer from ordinary collection successes; the verify event uses the same dynamic contract as well. New refresh/verify logic only updates the DB code.

References: [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700) (OAuth Security Best Current Practice), [RFC 7636](https://www.rfc-editor.org/rfc/rfc7636) (PKCE), [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628) (Device Authorization Grant). Implementations must use vetted cryptography/JWT libraries and must not implement signature algorithms themselves.

## 7. Completion, persistence, and failure

complete does not write the database directly. The host checks output names, ref ownership, required items, verification evidence and connection snapshot, then atomically replaces the connection's encrypted bundle, status and metadata. A login replaces previous method outputs wholesale; refresh updates returned outputs and preserves omitted ones; verify updates check status. Failure retains old credentials. There is one current value and no history.

A new-login draft exists only in memory until success. To deduplicate, credentials.verify may extract a stable private account ID with accountPointer; complete.account references host-issued identity evidence from that verification, or a separate credentials.identify request using the current candidates. The host hashes the identity. Validated OIDC issuer/sub is another trusted identity. User input, nicknames, email and token equality are never identity evidence. Without identity, new logins cannot be safely merged. A unique (driver_key, auth_context_key, account_key) constraint makes concurrent repeated logins converge on the existing connection ID, preserving its source references and configuration. Explicit re-login of an existing connection rejects another verified account. Different authorization contexts remain separate.

Within one host, identity-bearing login, verify and refresh completion serialize by that same identity tuple from lookup through completion. Database uniqueness remains the final identity invariant; the selected connection still requires its ordinary connection lock. A stale empty lookup must not bypass a connection that another draft has since created and occupied. Waiting completions recheck cancellation and the session deadline before persistence. A confirmed commit's returned connection ID acknowledges the saved credentials; an optional subsequent read cannot change that confirmed success into a failed login.

Status comes from the connection's persisted verification/check result. An unverified import is saved; a successful evidence-based verification is verified. An explicit SOURCE_AUTH_REQUIRED collection failure expires that connection; arbitrary HTTP 403 and ordinary collection successes do not establish or clear login state. Failure codes are stable, private response bodies and stack traces never enter status. No source login-status replicas exist.

Custom renewal recipes are validated before credential persistence: require data and a valid ISO timestamp with a time zone, reject unknown recipe fields and nested/bare session references. Existing malformed persisted recipes fail safely with AUTH_REAUTH_REQUIRED rather than silently disabling renewal or returning parser diagnostics. A past timestamp remains legal for due-on-next-resolution renewal. Public embedded JSON Schemas must compile from the serialized platform_contract result and accept/reject the same renewal cases as host validation; root-relative recursive references cannot be left pointing at a nested definition.

Credentials, expiry, driver hash and refresh metadata are stored together in credentials_encrypted. Host-managed last_completed_method determines which method's outputs are required. OAuth client secrets remain encrypted in app_settings under driver key and secret name; different clients use different secret names. APIs expose masked previews and names, never plaintext bundles.

All bound sources resolve the current connection bundle. An explicitly requested managed credential must be present in that bundle. Implicit browser Cookie injection starts with an empty Cookie context if the managed browser Cookie is absent. In either case, a source-local secret cannot replace an absent managed credential. source_secrets remains for unrelated source-local secrets only. Deleting a source leaves its connection intact; deleting a referenced connection is rejected. Changing authorization policy/profile/useAt invalidates credentials, except for the narrowly validated read-only checks and previously authorized Cookie-origin alignment described under Optional identity and reauthentication. Display label, proxy and default method changes do not alter identity.

For old embedded declarations, the one-time development conversion runs in one transaction: conflicting same-name code/configuration or credential copies abort without deleting old data. It extracts drivers/connections, rewrites source references/adapter requirements, preserves unrelated secrets and removes obsolete columns only after successful conversion. schema.sql remains the sole schema definition.

cancel/expiry first marks the session cancelled and aborts, then blocks late result submission; once the final transaction has begun, its actual result determines succeeded/cancelled. Recheck the session deadline after asynchronous event execution and owned calls settle, before parsing returned references or applying another interaction: a delayed result must become expired rather than a misleading credential-reference failure. clean-up is done by the host reclaiming all resources; terminal state stays in memory for 10 minutes, and after a restart querying yields unavailable, with the caller reading the current credential state first.

Terminal cleanup waits for an owned credential/verification persistence operation and its result finalization before releasing the connection lock. Cancellation during that operation cannot admit a competing login/import while it is still writing. Recheck cancellation after asynchronous identity/preparation reads and immediately before starting persistence; a late preparation must not begin a new write. Background verify/refresh retains its lock through persisted failure/check metadata, not only through guest execution. On persistence failure keep the previous bundle and report the actual terminal outcome without raw database diagnostics.

The sealed-content budget is cumulative within a session, charging the larger of a value's UTF-8 payload and its retained raw response bytes. Resolved reference inputs are bounded before concatenation/formatting; responses are checked against remaining capacity before text/JSON decoding. Session call limits span fresh event VMs. Host-recorded budget violations cannot be hidden by catching the SDK error and returning another interaction or completion. Enforce the event output-byte limit before processing completion or persisting renewal data. `platform_contract.authLimits` publishes the corresponding host limits.

Terminal cleanup retires sealed values, cookies, protocol state and compiled code while preserving the status/result view for its ten-minute receipt lifetime. Session deadline, driver wake and receipt-retention timers have separate owners. Service close cancels the retained receipt timers after draining session dispatch and persistence; unref alone is not cleanup. JSON pointers select actual data members, including a legitimate own field named __proto__, and never inherit host prototype properties.

Computation and command registries likewise accept only their actual registered entries, before invoking a backend or executor. An own computation module named constructor remains ordinary artifact data; an inherited constructor function is not an installed module or browser command.

Static compile checks cannot prove business login judgments are forever correct. verified records driverHash, check time, and evidence type for diagnosis; private responses inside evidence are never output to the model. An unknown interaction/SDK output is a code error, while an authentication rejection/invalid OTP is a business result — the two must not be conflated as automatic repair triggers.

## 8. Same-contract verification of the seven scenarios

| Scenario               | Dynamic steps                                                               | Display elements                      | Events/host capabilities                             |
| ---------------------- | --------------------------------------------------------------------------- | ------------------------------------- | ---------------------------------------------------- |
| QR                     | Open the site, locate the QR, poll the login endpoint, extract Cookies      | text + image + refresh action         | begin/timer/input, browser/http/cookies              |
| Cookie                 | Collect the chosen format, normalize, optional account check                | textarea/password + submit            | input, normalize/verify                              |
| Token                  | Collect the Token, request an identity or permission endpoint               | password + submit                     | input, HTTP reference injection/verify               |
| OTP/second factor      | Enter phone number → send → enter OTP → continue/resend/recovery code       | text/password/select + actions        | multiple input/timer, state stores the challenge ref |
| OAuth                  | Start the profile, wait for the callback, map the OAuth bundle              | authorize link + text                 | protocol event, host state/PKCE/exchange             |
| Redirect authorization | Create the receiver/transaction, user authorizes externally, verify via API | link + text + optional confirm action | callback/timer; a click is not success               |
| Device code            | Start the device flow, display code+link, wait for authorization            | code + link + optional image          | protocol event, host interval/slow_down              |

These scenarios must not be made into seven station-specific endpoints. Method ids and field/action names can grow arbitrarily; UI and MCP add no site branches.

Verification cases must at least include: QR→OTP, Cookie→verification, device code slow_down, OAuth deny/wrong state/duplicate callback/callback after cancel, Token expiry refresh, same-input retry, old-session snapshot retention across a dynamic code update, unauthorized secret destinations, unknown block rejected server-side, and fallback when a legal block is unsupported by the client.

## 9. Modules and delivery

- `runtime`: unchanged in business positioning, reusing compile/execute; only necessary generic limit/cancel improvements.
- `collector-sdk/auth`: dynamic declarations, guest constructors, independent computation declaration/constructors, and host capability implementations; the platform contract API simultaneously returns authDeclarations/authDefinitionSchema/authEventSchema/authOutputSchema/authComputationSchema/capabilities/limits.
- `apps/server/auth`: AuthService, BindingPolicy, event dispatch, in-memory session, callback receiver, protocol task, unified credential transactions; no xueqiu-style site catalog.
- `auth_drivers` / `auth_connections`: code and account configuration are saved independently through validated AuthService actions; sources store explicit references, and new driver methods need no service restart.
- Concrete login drivers, installation configurations and computations are database artifacts only. No provider implementation is stored in repository files, installers, examples or fixtures; see overview references/architecture.md for the canonical boundary. Tests exercise generic auth capabilities using fictitious providers.
- `web/mcp`: render/transport through the same InteractionView; the OAuth callback route is a host protocol entry, not exposed to the model as an ordinary forgeable tool.

The first round of implementation must have the above generic primitives all at once, and use seven-scenario fixtures to drive contract verification; real-network work must at least complete one usable path for a Cookie/QR site and one standard OAuth/device service. Test services can validate protocol boundaries, but must not pose as real-site compatibility. Computation modules run in an independent context of the existing runtime, the compiler gains host limit parameters, and no site algorithm implementation is added. The capability catalog is updated only when something is genuinely beyond this document's base technical primitives; a new site's pure JS algorithm must not demand a new SDK.

## 10. Dynamic code and computation module examples

### 10.1 Token import and verification (orchestration module)

The function below is a login driver's default entry; when saving the module, import AuthContext/AuthOutput from collector-sdk/auth as type-only imports and `export default tokenImportExample`. The definition declares method=token_import, output access_token, capability=http.request/credentials.normalize/credentials.verify. The binding has approved the identity query GET /me and the credential useAt.

```ts
async function tokenImportExample(ctx: AuthContext): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    return {
      outcome: 'wait',
      state: {},
      interaction: {
        title: '导入 Token',
        blocks: [
          {
            type: 'text',
            text: 'Token 仅用于已配置的来源；可在平台页面填写。',
          },
        ],
        fields: [
          {
            name: 'token',
            label: 'Token',
            control: 'password',
            sensitive: true,
            required: true,
            maxLength: 4096,
          },
        ],
        actions: [
          { id: 'verify', label: '保存并验证', submitFields: ['token'] },
        ],
      },
    };
  }
  if (ctx.event.type !== 'input' || ctx.event.actionId !== 'verify') {
    return {
      outcome: 'fail',
      code: 'UNEXPECTED_EVENT',
      message: '当前步骤不接受此事件',
    };
  }
  const value = ctx.event.values.token;
  if (!value || typeof value !== 'object' || !('ref' in value)) {
    return {
      outcome: 'fail',
      code: 'INVALID_INPUT',
      message: '请重新提供 Token',
    };
  }
  const candidate = await ctx.sdk.credentials.normalize(
    value,
    'secret',
    'access_token',
  );
  const bearer = await ctx.sdk.values.format(['Bearer ', candidate], 'text');
  const evidence = await ctx.sdk.credentials.verify(
    {
      grant: 'account',
      path: '/me',
      method: 'GET',
      headers: { authorization: bearer },
    },
    {
      status: 200,
      pointer: '/authenticated',
      equals: true,
      accountPointer: '/id',
    },
  );
  return {
    outcome: 'complete',
    credentials: { access_token: candidate },
    verification: { status: 'verified', evidence },
    account: evidence,
  };
}
```

### 10.2 Site-specific parameter transformation (computation module)

The module below demonstrates site parameter computation where the secret password participates in UTF-8, XOR, and Base64; **it only demonstrates a conversion algorithm compatible with some site and is not to be treated as platform-grade security encryption**. AES/RSA or other pure JS implementations recovered from actual reverse engineering can replace the function body with the same input/output. Save it as computations.encode_password, with no site host function.

```ts
const encodePasswordExample: AuthComputation = (ctx) => {
  const input = ctx.input;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('INVALID_INPUT');
  }
  const { password, challenge } = input;
  if (
    typeof password !== 'string' ||
    typeof challenge !== 'string' ||
    !challenge
  ) {
    throw new Error('INVALID_INPUT');
  }
  const utf8 = (text: string): number[] => {
    const encoded = encodeURIComponent(text);
    const bytes: number[] = [];
    for (let i = 0; i < encoded.length; i++) {
      if (encoded[i] === '%') {
        bytes.push(parseInt(encoded.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(encoded.charCodeAt(i));
      }
    }
    return bytes;
  };
  const key = utf8(challenge);
  const bytes = utf8(password).map(
    (value, index) => value ^ key[index % key.length],
  );
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const block =
      (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    result += alphabet[(block >>> 18) & 63] + alphabet[(block >>> 12) & 63];
    result += i + 1 < bytes.length ? alphabet[(block >>> 6) & 63] : '=';
    result += i + 2 < bytes.length ? alphabet[block & 63] : '=';
  }
  return { ciphertext: result };
};
```

The orchestration module only ever sees references to the password and the transformation result:

```ts
async function passwordRequestExample(
  ctx: AuthContext,
  password: AuthRef,
  publicChallenge: string,
): Promise<SealedResponse> {
  const encoded = await ctx.sdk.compute({
    name: 'encode_password',
    input: { password, challenge: publicChallenge },
  });
  const ciphertext = await ctx.sdk.values.select(encoded, '/ciphertext');
  return ctx.sdk.http.request({
    grant: 'login',
    path: '/session',
    method: 'POST',
    form: { password: ciphertext },
  });
}
```

The password never appears as a plain string in the orchestration VM, code concatenation, logs, or public results. The computation function's dynamic code genuinely reads the designated password; the isolation boundary is the independent computation VM plus sealed output, and "no dynamic code ever reads plaintext" can no longer describe this scheme.

### 10.3 Scenario mapping

- The OTP driver stores the current step and the challenge reference in state, then returns a new card; the verification code image and the answer are bound to the same challenge. Resend is an action, not a new SDK method.
- The OAuth driver's begin calls oauth2.begin and returns blocks generated by the standard module; after the protocol event it receives the bundle/evidence and completes; it does not reimplement state/PKCE.
- Page algorithms call site functions via browser.evaluate(page,{expression,input}), with secrets passed as independent arguments and results remaining sealed; this path explicitly owns page IO and does not pose as a pure computation environment.

## 11. Development completion criteria and interface freeze

The kernel is implemented; this document records its contract and acceptance criteria. Consult `platform_contract` and current code for exact schemas/limits, and report discrepancies. Fixture acceptance and real Node/gVisor/browser/site validation are separate evidence; neither implies a completed security audit.

Before freezing apiVersion=1, the database code must run through the §8 seven-scenario fixtures and the special-computation/CAPTCHA scenarios, at least including QR-code scanning then OTP, OTP resend, dynamic password encryption followed by a request, and signing via functions the page already provides. If any step forces a developer to add a site enum, a site-specific host if, an algorithm enumeration, or a frontend schema, the existing contract is incomplete and must not be passed by temporary branching.

Review/test checklist:

| Scope                  | Required result                                                                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standard authorization | a stable redirect URI can be pre-registered; state/PKCE/issuer are correctly associated; duplicate/after-cancel callback is rejected                                                                                                     |
| Device code            | slow_down increases the polling interval; device_code does not enter public results                                                                                                                                                      |
| Group-shared refresh   | concurrent expiry across multiple sources on the same binding triggers only one request, with all copies and metadata updated atomically; the old refresh token is never reused                                                          |
| Dynamic algorithms     | pure JS modules are validated against an AES/RSA implementation with public vectors or an equivalent site fixture, without modifying the SDK; the example XOR can only validate the mechanism, not substitute for real algorithm vectors |
| Computation isolation  | no network/persistent workspace/host HTTP/browser/DB/file/log capability; infinite loops terminate; exceptions containing secrets are not echoed back                                                                                    |
| Encoding/randomness    | Unicode, NUL bytes, OTP leading zeros, BigInt explicit serialization, correct CSPRNG padding/nonce behavior                                                                                                                              |
| Reference purposes     | computation results keep the purpose intersection; cross-session/protocol-private references cannot enter computation or pages, and do not become public through encoding                                                                |
| Page execution         | input is separated from source; navigation/timeout/infinite loop closes the isolated page; console/exceptions do not record secrets and do not disturb other sessions                                                                    |
| CAPTCHA                | image refresh is correctly associated with the old answer; refresh/resend dedup and cooldown; on error the old credentials are not overwritten                                                                                           |
| Verification evidence  | both simple response conditions and dynamic composite judgment work; on error a plain compute true is never treated as evidence                                                                                                          |
| Method capabilities    | the Cookie method remains usable when OAuth is not enabled; only missing capabilities shared by all methods affect the whole driver                                                                                                      |
| Dual channel           | a card's image/input/action is semantically consistent on Web and MCP; legal unknown display falls back; illegal driver output is rejected                                                                                               |

Structural checks and protocol fixtures cannot substitute for real-site acceptance. Real paths must at least record one QR/Cookie site, one standard OAuth/device service, and the result of one approved site that requires special JS computation. When offline, concrete unverified items are retained rather than claiming all-site compatibility has been proven.

After publication, adding a site prioritizes updating only the driver/computations and binding; new optional fields/generic capabilities keep old semantics. When a genuinely new base device/protocol capability is required, evaluate it against the §1.1 scope; hardware authentication, enterprise protocols, or general remote browser takeover are not introduced this round.

## 12. Review focus of this round

The kernel, SDK, database tables, and composite interactions are implemented; the remaining acceptance focus is real site/client compatibility, not continuing to dwell on type compilation:

1. Do `code + computations` let real site algorithms be expressed in ordinary TS/JS without extending the host per algorithm/site; are module packaging sizes, CSPRNG, and browser environment boundaries explicit.
2. Does the computation VM receive only the designated input, without a network connector, persistent workspace or host file/log/credential access beyond approved input; do results and exceptions always exit through the safe path, and can protocol-private references never be downgraded.
3. Is the difference between page execution's native web capabilities and pure computation accepted; can the implementation isolate and terminate a stuck page without harming other sessions, and has the network policy been verified with a real browser.
4. Can the standard OAuth fixed redirect URI actually be registered, and do the state/PKCE/issuer/denial/duplicate callback paths close; when no ID Token is depended on, is introducing a full identity platform avoided.
5. Are refresh/rotation/transaction failure/restart behaviors for one binding's shared identity true to life, without mistaking "the local transaction is atomic" for the ability to roll back third-party token rotation.
6. Is the association among the CAPTCHA image, answer, refresh action, and old steps explicit; are the boundaries for complex sliders/device authentication clear, and is there any false claim that an ordinary link can take over a server-side session.
7. Are capability requirements of a new method, driver/computations updates, old session snapshots, the two kinds of unknown interactions, and fallback composable while preserving existing semantics.

This round retains the interfaces and limits required by the independent computation VM, and introduces no algorithm registry, cryptography expression DSL, hardware authentication plugin, or general remote browser. Adding a site should only submit dynamic modules and installation data; when a genuinely new base capability is needed, a concrete scenario that existing primitives cannot express must be cited and then reviewed.

### Implementation and verification record (2026-10-29)

- `collector-sdk/auth` provides AuthHandler, AuthComputation, AuthSdk, and event/output/composite interaction/binding types.
- `AuthService` implements event execution, AuthRef, secret compute, controlled page execution, OAuth authorization code/duplicate callback, device code polling, custom callback, connection credential transactions, and OAuth refresh.
- Current storage is auth_drivers/auth_connections with source foreign-key references; schema.sql is authoritative.
- MCP provides auth_drivers_list/get/save/delete, auth_connections_list/get/save/delete, auth_login_new and auth_login_start/get/submit/cancel; Web uses the same composite interaction view.
- Tests cover Token import, composite interaction, secret compute, OAuth authorization code exchange, duplicate callback rejection, and MCP v2 tools/list/call.
- Real Xueqiu QR code, GitHub/X/Google OAuth, Douyin login, and image CAPTCHA still require real-network acceptance per §11; contract tests cannot substitute for real-site compatibility.

### Website account management

`auth_sites` stores the default non-secret installation config per driver separately from `auth_connections`. It survives deletion of the final account; existing connections retain their own policy and authorization context. Site login starts a new in-memory draft using that configuration, with the same identity deduplication and commit rules as `auth_login_new`. Account rename changes only the local remark. Referenced accounts cannot be deleted.

The first validated login draft initializes a missing site default from the owner-approved configuration before running the authentication event. The insert is conditional on the current driver revision and preserves an existing site default. Cancellation, expiry and failed authorization retain the site default without writing account credentials.

The generic login view renders the driver's acquisition steps, help links and field hints without provider-specific branches (authoring guidance: operator `omniweaver-source-auth:references/interactions.md`). Users may inspect or cancel method selection without discarding the current form. A confirmed method change first cancels the previous session; cancellation failure retains its form, and an already committed success wins over starting another method. Keep recovery details available without competing with the primary login action. Code-copy actions honor `copyable` and provide a manual-selection fallback for clipboard failures.

Application setup belongs inside **Add sign-in**: choose a previously configured application or enter standard client identifiers/secrets, then continue to the driver's normal authorization interaction. There is no independent provider-specific setup button. `siteSetup` returns deduplicated public application identifiers from the default and existing accounts, never secrets or user credentials. `siteLogin` accepts an optional `templateConnectionId` to copy that same-driver account's installation configuration into a new draft; it never copies its credential bundle or changes its source bindings. Without a selection it uses the site default. A new application updates only the future-login default and its encrypted application secret. Account details show their own application identifiers. Driver `definition.setup` controls whether this step exists; sites without application setup keep their usual login flow. Web and MCP share the same validation and lifecycle.

`AuthConnectionRecord.accountName` is optional verified display metadata. `AuthVerificationRule.accountNamePointer` may extract a string of at most 200 characters from a successfully verified response even when a stable account ID is unavailable, provided the display path is explicitly approved in that request grant's `publicResponsePaths`. Return the identity evidence as `complete.account`. Verified OIDC `preferred_username` / `name` claims also populate it. Missing display names stay unknown; they are never inferred from a secret or used as identity/deduplication keys. Names and credentials are committed atomically. Account views include host-generated masked summaries; cookie previews mask a cookie value and OAuth previews mask only the access token, never refresh material.

### Optional identity and reauthentication

Account identification is optional, independently of a method's required/optional credential verification. Public connection views and login results expose `identity: identified | unknown`, derived from the committed account key; no extra persisted identity status or user directory is introduced. A known identity may have no public username; an application credential may have no user identity at all.

`credentials.identify(source, rule)` accepts an approved AuthRequest or an opaque sealed observation AuthRef. It returns `AccountResolution`: `resolved` contains an identity-only `account` ref, the reusable `source` ref and `identity: identified | unknown`; `unavailable` contains only a safe reason (transport, permission, unauthenticated, response_mismatch, missing_profile). A verified display profile does not require a stable ID. The optional HTTP request has a four-second ceiling and deadline headroom; only availability/response/profile failures degrade. Rule, grant, projection, computation and network policy errors still fail. `credentials.verify` accepts the same source union, so an already obtained response can be checked and reused without another request. Controlled browser observations and computations derived from one controlled observation carry host-owned observation metadata; raw values/input/callbacks do not.

The host keeps candidate fingerprints/lineage and observation metadata outside the guest value. Normalization establishes a fingerprint of the exact candidate contents; formatting/digest/HMAC/computation preserve all secret dependencies. HTTP observations record secret dependencies actually submitted; cookies obey both the request grant and ref.useAt. Browser observations and captures bind to cookie snapshots, not page IDs. `complete` checks credential evidence and account evidence against the committed candidate bundle (or stored bundle for verification) before any write. Extra or missing candidate dependencies fail with AUTH_EVIDENCE_CREDENTIAL_MISMATCH; unbound observations fail with AUTH_EVIDENCE_UNBOUND. Protocol proofs bind to the specific issued OAuth bundle; mandatory OIDC verification still runs before issuance. Candidate equality is used only for proof binding, never as account identity. Driver code owns the correctness of approved endpoint semantics and transformations; HTTP 200 from a public resource is insufficient.

The stable key is the host hash of canonical `{authority, subject}`. `accountAuthority` defaults to the approved observation origin and can declare a consistent site namespace across methods. OIDC uses the validated issuer and subject; never assume an API ID equals an OIDC sub without an authenticated mapping. Name extraction is independent of identity, restricted to approved publicResponsePaths, and cannot deduplicate. `accountNamePointer` always selects the original observation's approved public value, even when the source is a computation; transformed output cannot relabel a private field as a public name. An identity-only ref cannot become verification evidence.

Connection saves preserve credentials/identity for display-link-only `externalOrigins` changes and for GET/HEAD check/profile policy changes at permitted credential origins and approved display projections. Display links do not authorize network requests, browser access or secret injection. Cookie target origins may also align to origins already permitted by BOTH previous browserOrigins and cookieDomains; Token destinations cannot expand. Broader changes keep the existing clearing behavior. The new authorization context and retained encrypted bundle update atomically; shared service locks and database uniqueness still apply.

New logins with unknown identity create separate records without guessing equality. A login into an identified connection with no current identity evidence first validates the candidate outputs, then pauses before any database write for a host-owned InteractionView. Its actions save separately or explicitly replace and clear the old account key/name; source references stay on the original connection in both cases. Replacement warns that those sources will use the new credentials. Cancellation/expiry keeps the original bundle/identity. The pending complete output stays in host memory; driver timers/protocol events cannot bypass the decision, and stale submissions retain normal replay rules. Verified different-account re-login is rejected before commit.

The store rejects identity loss during whole-bundle replacement unless an explicit host confirmation flag is present. HTTP/MCP manual imports expose confirmIdentityReset, default false, for the same reason. Explicit replacement commits credentials and cleared identity atomically. Verify keeps prior identity without new evidence because it checks the same bundle; trusted refresh keeps it because it continues that connection's refresh chain. Conflicting verified identity is rejected in both cases. Historical records are not inferred or merged without verified evidence; existing uniqueness/source-reference protections remain in force.

### 独立身份服务验证

改动协议传输、回调或续期时，使用 [独立身份服务联测](../../../../docs/development.md#独立身份服务联测) 分开验证首次交换、续期轮换和受保护资源。HTTPS 直连 IP 时不发送 IP 作为 SNI，证书仍必须覆盖目标 IP。经由固定解析地址访问域名时仍使用原域名校验证书。测试同时覆盖同一证书匹配 IP 和拒绝错误域名。一次登录成功无法证明后续续期可用。
