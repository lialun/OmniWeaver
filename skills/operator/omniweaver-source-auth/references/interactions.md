# Interactions

A single composable card replaces top-level `qr/form/oauth/device` kinds.

## Blocks

- `text`
- `image { image: {assetId, resourceUri, mimeType}, alt }`
- `code { text, label, copyable }`
- `link { href, label, purpose: authorize | help }`

Links must be in `binding.policy.externalOrigins`. Images must be host-generated assets.

## Credential acquisition guidance

Manual Token/Cookie input must explain how the user obtains the value before asking for it. Put concise ordered steps and a labeled official acquisition/help link in the driver's interaction blocks; use field `help` for the expected format (for example, the value alone without a `Bearer` prefix). Describe the permissions and prerequisites actually required by the resource, and any verification limitations. Method descriptions help users choose but do not replace instructions in the input step. Keep site URLs, instructions and method-specific behavior in dynamic driver code, never in frontend provider branches. Add only the exact link origins to the installation's `externalOrigins`; this does not grant network, browser or credential-injection access.

Use `purpose: help` for instructions and credential acquisition; reserve `authorize` for the actual authorization handoff. Mark only public user codes as copyable, never secret protocol codes or credentials. Native QR/device flows should explain the next user action and confirmation state; do not add irrelevant Token instructions to them.

## Fields

`name`, `label`, `control`, `sensitive`, `required`, optional `inputMode`, `autocomplete`, `minLength`, `maxLength`, `options`, `help`.

Sensitive values become AuthRef after submit. Passwords, OTP, Cookie and Token must be sensitive.

## Actions

`id`, `label`, `submitFields`, optional `cooldownMs`.

Required applies only to fields selected by the action. A resend action may have no required fields.

## Rules

- 1..20 blocks, 0..10 fields, 0..8 actions.
- No HTML or executable frontend templates.
- Device `user_code` is a code block. OAuth `device_code` is never displayed.
- A QR is an image; the same card may also contain text and a refresh action.
- New step means new interaction id; old answers fail with `INTERACTION_STALE`.


## Creation acknowledgement recovery

For `auth_login_new`, `auth_sites_login` and `auth_login_start`, generate a UUID `requestId` for one login intent and retain its exact input. If the creation response is lost, call the same entry point with the same ID/input and `retry:true`; this only reads the recorded intent and never starts another authorization. Continue the returned session or respect its terminal result. `INPUT_CONFLICT` means the supplied intent changed. `LOGIN_SESSION_UNAVAILABLE` means recovery is unavailable (including after restart or terminal receipt expiry): inspect saved accounts, then explicitly start again with a fresh ID if needed. A method change, explicit restart or another new account is a new intent. Never blindly repeat creation without distinguishing these cases. The bounded receipts are in-memory recovery aids, not durable remote-effect rollback or cross-restart exactly-once execution.
