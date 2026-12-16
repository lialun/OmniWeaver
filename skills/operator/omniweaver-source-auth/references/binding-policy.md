# Binding policy and credential targets

Binding is owner-controlled installation data, not code-declared permission.

## Policy

- `network[]`: grant id, exact origin, path prefix, methods, public response JSON Pointers, optional `displayResponse:'image'`.
- `browserOrigins[]`: allowed page origins.
- `cookieDomains[]`: allowed cookie hosts/domains.
- `externalOrigins[]`: origins a user may open through a link.
- `callbackIssuers[]`: allowed custom callback issuers.
- `secretCompute`: allow normal site secrets in isolated compute.
- `secretPageOrigins[]`: exact origins allowed to receive secrets in page execution.
- `maxSessionSeconds`: 60..1800, default 600.

Changing only `externalOrigins` preserves existing credentials and account identity: these are display links, not secret destinations. Other authorization changes retain the host's existing preservation/clearing rules; never widen browser, network or credential targets merely to display a help link. Inspect the running `auth_connections_save` contract before updating existing installations.

## Credential targets

Every declared output used by the binding needs a target:

```json
{
  "output": "cookies",
  "secretName": "browser_cookies",
  "format": "browser_cookies_json",
  "useAt": ["https://example.com"]
}
```

Multiple targets may write the same output to different formats. Secrets only go to `useAt` origins. A `browser_cookies_json` target accepts either a Playwright cookie array or a pasted `Cookie` request header; the host attaches the target's first `useAt` origin to header cookies and rejects other shapes with `AUTH_CREDENTIAL_INVALID` before storing, so `browser_cookies` never holds a value the browser host cannot inject. A complete login deletes managed outputs not supplied by the chosen method, so Cookie and Token from different accounts never mix.

## OAuth profiles

Profiles hold endpoints, clientId, client secret name, client authentication, scopes, allowed parameters, resource origins and optional OIDC configuration. Client secrets are stored separately as encrypted application secrets and never returned.
