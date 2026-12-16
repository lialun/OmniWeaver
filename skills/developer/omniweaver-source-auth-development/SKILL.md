---
name: omniweaver-source-auth-development
description: Develop the platform kernel of OmniWeaver's dynamic source authentication, including collector-sdk/auth, AuthService, event execution, AuthRef, the computation sandbox, OAuth/device code/refresh, connection credential transactions, Web/MCP login views and management APIs. Not for writing individual site drivers.
metadata:
  omniweaver-references: 'omniweaver-overview:references/architecture.md'
---

# OmniWeaver dynamic source authentication kernel development

Before acting, read `omniweaver-overview:references/architecture.md` for the stable-platform/dynamic-artifact boundary. Use `skills_read` with that owner ID and relative path; repository agents may read the canonical file directly.

Read first:

- This Skill's `references/dynamic-auth-spec.md`: use its reading map for the affected security/lifecycle path (`docs/dynamic-auth-spec.md` is only a pointer)
- `docs/capability-spec.md` for current Skill/tool ownership; executable auth shapes live in `packages/collector-sdk/src/auth/` and `platform_contract`.
- `apps/server/src/auth/`
- `packages/collector-sdk/src/auth/`

## Boundary

- Reusable login declarations/code live in `auth_drivers`; `auth_connections` holds account configuration and one encrypted credential bundle. Sources select `{ driverKey, connectionId }`; adapters may declare `authRequirement: { driverKey }` without selecting an account.
- No site provider, site SDK or frontend method branches.
- No provider URLs, protocol fields or site encryption/signing algorithms hardcoded into the host; standard protocol machinery remains generic.
- `AuthHandler` spawns a fresh VM per event; the host holds sessions, refs, browser, cookie, timer, callback and protocol state.
- Sensitive values remain AuthRef in ordinary orchestration; `compute` is the sole no-IO plaintext exception; `browser.evaluate` is a separately authorized path with page IO.
- OAuth state/PKCE/exchange/device/refresh are implemented by the host and standard libraries.

## Must check

- Every input/output/state/interaction/ref has a schema and size limit.
- Secret plaintext never appears in logs, errors, public interactions, MCP text or state; opaque refs follow their explicit lifecycle.
- Requests recheck origin/path/method/HTTPS hop by hop; secret destinations are the intersection of policy and `ref.useAt`.
- `complete` atomically replaces one connection's credential bundle; on failure old values are kept. Source secrets never replicate managed login credentials.
- New-login drafts exist only in memory. Verified account identity plus driver and authorization context deduplicate on commit; existing-connection login must reject a different verified account.
- Credential validity and optional account identity are independent. Identity lookup failure must not invalidate an otherwise accepted credential. Unknown re-login cannot silently erase an established identity: the host must request an explicit replacement/clear or save separately. Identity-only evidence never substitutes for required verification or OIDC checks.
- Evidence must bind to the actual candidate/stored bundle; normalize before checks, propagate secret dependencies through transformations, and reject unrelated candidates or unbound observations. Account resolution supports sealed HTTP/page/computation observations, typed unavailability, and names without stable identity. Scope keys by authority/subject.
- Verify and trusted refresh preserve established identity without new evidence; manual imports into identified connections require explicit identity reset. Keep HTTP, MCP and Web semantics identical, including the host-owned confirmation step.
- Active sessions use code/definition/binding snapshots; driver updates affect new sessions only.
- Late results after cancel/expiry must not commit.
- Identity-bearing completion coordinates lookup through finalization before using the selected connection's normal lock; concurrent new logins still converge, and unrelated authorization contexts stay independent. Confirmed credential commits do not depend on optional read refreshes.
- Session sealed-content and SDK-call limits span event VMs; reject reference expansion before allocating combined host values and check output bytes before persistence. Retire volatile session payloads and own both deadline and terminal-receipt timers through close.
- OAuth callback stable path, wrong state, duplicate callbacks, callbacks after cancel.
- Device code `slow_down` and `device_code` confidentiality.
- Custom renewal recipes have complete runtime validation before persistence: JSON without session refs/secrets and a valid timezone-bearing timestamp. Reject malformed stored recipes explicitly without exposing them; preserve valid due timestamps and ordinary JSON data.
- Same-connection refresh is coalesced and updated atomically; old refresh tokens are never replayed concurrently.
- Unknown blocks/controls are code errors; only legal unknown capabilities for old clients fall back.
- Web and MCP return the same InteractionView.

## Tests

For auth-kernel behavior changes, keep the seven fixture categories in `dynamic-auth-spec` §8 passing. Add targeted coverage for the affected paths: QR→OTP, Token verification, the compute secret boundary, page evaluate, CAPTCHA, stale steps, cancel/timeout, OAuth rejection/wrong state, device-code `slow_down`, concurrent refresh, and no secret leakage. Cover optional identity timeout/unavailable/missing data, identity-only evidence misuse, policy-error propagation, unknown re-login cancel/save-separately/replace, source preservation, and verify/refresh identity continuity.

Follow the general development Skill's checks and contract/tool documentation workflow. Real-site acceptance is required for changed site behavior and cannot be replaced by mocks; guidance-only edits do not require unrelated account logins. Do not change production drivers/accounts as a side effect of a kernel or documentation test.

Before changing the auth kernel, read the [dynamic authentication contract](references/dynamic-auth-spec.md) and check it against the real SDK/schema.
