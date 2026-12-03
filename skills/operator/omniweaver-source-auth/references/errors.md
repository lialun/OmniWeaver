# Auth errors and diagnosis

| Code                                    | Meaning                                                                   | Action                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `AUTH_NOT_FOUND`                        | no auth implementation                                                    | save the missing driver or connection                                                                  |
| `AUTH_EMPTY`                            | no sources use this name                                                  | inspect the selected driver and connection                                                             |
| `AUTH_BUSY`                             | one active session per provider                                           | cancel/read the active session                                                                         |
| `AUTH_DRIVER_INVALID`                   | definition/compile failure                                                | fix types, ids, capabilities                                                                           |
| `AUTH_DRIVER_OUTPUT_INVALID`            | invalid interaction/output                                                | fix dynamic code, start a new session                                                                  |
| `AUTH_SDK_UNSUPPORTED`                  | capability unavailable/not approved                                       | report kernel gap or fix binding                                                                       |
| `AUTH_REF_INVALID` / `AUTH_REF_EXPIRED` | forged/stale handle                                                       | use current host handles                                                                               |
| `AUTH_REQUEST_DENIED`                   | grant/origin/path not approved                                            | update binding policy                                                                                  |
| `AUTH_HTTPS_REQUIRED`                   | secret over non-HTTPS                                                     | use HTTPS endpoint                                                                                     |
| `AUTH_COMPUTE_DENIED`                   | secret compute not approved                                               | set `secretCompute=true` or send public input                                                          |
| `AUTH_COMPUTE_FAILED`                   | algorithm error (redacted)                                                | debug calculation locally; do not log secrets                                                          |
| `AUTH_PAGE_SECRET_DENIED`               | page origin not approved for secrets                                      | add exact `secretPageOrigins`                                                                          |
| `AUTH_VERIFICATION_REQUIRED`            | missing evidence                                                          | use `credentials.verify` or OAuth protocol evidence                                                    |
| `AUTH_CREDENTIAL_INVALID`               | value is not readable as the declared format                              | ask for it again; never store the raw invalid value                                                    |
| `AUTH_CREDENTIAL_TARGET_MISSING`        | an output has no credential target                                        | add the target                                                                                         |
| `AUTH_CONNECTION_REQUIRED`              | a source declares a driver but has no selected connection                 | select a matching connection before enabling/running                                                   |
| `AUTH_ACCOUNT_MISMATCH`                 | re-login returned another verified account                                | add another account instead of replacing this connection                                               |
| `AUTH_ACCOUNT_EXISTS`                   | another saved connection already represents this verified account/context | select the existing connection                                                                         |
| `AUTH_IDENTITY_CONFIRMATION_REQUIRED`   | replacing identified credentials would erase their identity               | ask the owner to choose separate save or explicit identity reset; retain the old bundle                |
| `AUTH_IDENTITY_UNVERIFIED`              | account identity did not come from trusted verification evidence          | return host evidence from verify/identify as account; identity-only evidence cannot verify credentials |
| `LOGIN_INVALID_CREDENTIALS`             | site rejected candidate                                                   | return a safe retry interaction                                                                        |
| `INTERACTION_STALE`                     | old step/answer                                                           | read latest view                                                                                       |
| `INPUT_CONFLICT`                        | same submission id different values                                       | generate a new id for a new action                                                                     |
| `LOGIN_SESSION_UNAVAILABLE`             | session lost after restart                                                | read auth_connections_get                                                                              |

Do not turn a code/SDK error into “please retry”; fix the driver or report a genuine kernel gap.

`AUTH_EVIDENCE_CREDENTIAL_MISMATCH` means verification/account evidence belongs to different candidate credentials; normalize before checks and reuse those same candidates at commit. `AUTH_EVIDENCE_UNBOUND` means a raw/public/uncorrelated value was supplied as an account observation. Do not catch either as optional identity unavailability.
