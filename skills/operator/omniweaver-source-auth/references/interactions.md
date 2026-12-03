# Interactions

A single composable card replaces top-level `qr/form/oauth/device` kinds.

## Blocks

- `text`
- `image { image: {assetId, resourceUri, mimeType}, alt }`
- `code { text, label, copyable }`
- `link { href, label, purpose: authorize | help }`

Links must be in `binding.policy.externalOrigins`. Images must be host-generated assets.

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
