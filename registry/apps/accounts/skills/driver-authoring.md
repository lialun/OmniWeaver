# Site Account Driver Authoring Guide

## 1. Goal & Scope
Register and maintain site authentication drivers (`accounts.register_site`) so data sources can safely verify, refresh, and lease site credentials without leaking secrets to prompts or logs.

## 2. Core Actions
- `accounts.list_sites` / `accounts.get_site`: Inspect existing site drivers and required credential fields.
- `accounts.register_site`: Create or update a site driver with credential schema and optional verify/refresh script.
- `accounts.list_connections`: List configured account connections (status and masked identity only—zero secrets).
- `accounts.inspect_connection_meta`: Zero-Token metadata check for session expiry, `sessionKind`, and long-lived refresh credential presence.
- `accounts.verify` / `accounts.refresh`: Verify session validity or attempt silent token refresh.
- `accounts.probe_endpoint`: Test a candidate authenticated endpoint using an existing connection without exposing secrets.
- `accounts.preview_driver`: Sandbox-test a candidate driver script against a live connection before saving.

## 3. Driver Contract
- Always use camelCase `allowAnonymous` when calling `acquire_session` (never snake_case `allow_anonymous`).
- Return strictly typed `{ valid: boolean, message?: string }` from verify hooks and `{ refreshed: boolean, credentials?: object }` from refresh hooks.
- Never log, echo, or return raw cookies, bearer tokens, or passwords.

## 4. Safety & Negative Boundaries
- Do NOT ask users to paste raw cookies into chat—direct them to **Settings → Accounts** or the browser assistant extension.
- Never bypass MFA, CAPTCHAs, or login challenges.

## 5. Failure Handling & Recovery
- If `refresh` fails on a `refresh_token` site while `inspect_connection_meta` reports an unexpired long-lived credential, inspect the driver script with `accounts.preview_driver` before telling the user to re-login.
- Always run `accounts.preview_driver` before overwriting a working site driver.
