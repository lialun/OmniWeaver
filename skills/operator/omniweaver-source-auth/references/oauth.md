# OAuth and device code

For an authenticated profile/verification request, pass the opaque bundle as `AuthRequest.oauth2`, for example `{ grant: 'profile', path: '/me', method: 'GET', oauth2: bundle }`. The host injects only its access token as Bearer, enforces the approved HTTPS resource origin and binds the response evidence to that exact bundle. Do not select, format or forward the bundle into a header/body; protocol-private values remain sealed, including during stored-credential verification. An explicit Authorization header cannot be combined with `oauth2`.

## Authorization code

```ts
const started = await ctx.sdk.oauth2.begin({
  profile: 'provider',
  grant: 'authorization_code',
  scopes: ['read'],
});
```

The host owns:

- state, PKCE S256 verifier/challenge
- exact redirect URI
- authorization code exchange
- OIDC ID Token signature/issuer/audience/expiry/nonce validation when configured
- sealed OAuth bundle and evidence

The redirect URI is stable:

`PUBLIC_BASE_URL/api/auth/callback/oauth2/<bindingKey>/<profileId>`

Register this once with the third-party application. Never add a random session path.

## Device code

```ts
const started = await ctx.sdk.oauth2.begin({
  profile: 'provider',
  grant: 'device_code',
});
```

The host displays `user_code` and authorization URI, polls with the returned interval, and increases the interval on `slow_down`. The device code never enters the driver, UI, logs or model.

## Protocol event

Handle `ctx.event.type === 'protocol'`:

- `completed`: map sealed bundle to declared output.
- `denied` / `failed`: return fail with a safe code.

Do not treat a user click or a `done=true` input as authorization evidence.
