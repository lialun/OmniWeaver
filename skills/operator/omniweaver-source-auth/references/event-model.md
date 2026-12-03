# Auth event model

`AuthHandler(ctx)` handles exactly one event per isolated Node/gVisor execution.

## Events

- `begin { method }`
- `input { interactionId, actionId, values }`
- `timer { key }`
- `callback { channel, response }`
- `protocol { operation, status, result?, errorCode? }`
- `verify { credentials }`
- `refresh { credentials, data }`

## Outputs

- `wait { state, interaction?, clearInteraction?, wake? }`
- `complete { credentials, verification, refresh? }`
- `fail { code, message, details? }`

A wait must have at least one progression source: a valid interaction, a timer, a callback receiver, or a pending protocol operation. Do not return an unusable waiting state.

## Verification

- `verification.required` methods must return `verified` with an evidence ref from `credentials.verify` or a standard OAuth protocol result.
- `verification.optional` methods may return `unverified`; the UI must show “saved but not verified”.
- A guest boolean never counts as evidence.

## Lifecycle

- Cancel, expiry and failure never overwrite credentials.
- Complete atomically commits the selected connection's encrypted credential bundle; every bound source resolves that same bundle.
- Active sessions keep their driver/binding snapshot; a driver update affects new sessions only.
- Starting login for a connection with an active session returns that session, including its current interaction, rather than starting a second flow. Concurrent starts share the same session. Continue the returned flow, or cancel it and wait for cancellation before starting again; cancellation returns after the current event and browser cleanup release the connection lock; a requested method does not replace the active session implicitly.
- Timers are at least 1 second and at most 60 seconds per wake.

## Custom session renewal

A real `refresh` handler performs the site's renewal operation, captures the returned credentials, verifies the resulting candidate and returns it in `complete`. Rechecking the old credential is verification, not renewal. Preserve still-required cookies while replacing refreshed records by name/domain/path; normalize the final candidate before obtaining verification evidence. Never persist a renewal response as credentials without validating the actual authenticated resource.

Return `refresh: { data, notBefore }` from a successful login/renewal to schedule the next custom renewal. The host consumes this persisted recipe when a managed non-OAuth credential is next resolved after `notBefore`; it is on-demand, not an independent polling timer. Concurrent sources share one account refresh and its atomic credential commit. Failed automatic attempts share a one-minute retry cooldown for that credential version and retain the prior bundle. Changed driver hashes require reauthorization; ordinary credentials without a recipe are unchanged. OAuth retains its standard refresh path. Collection frequency is independent of the renewal deadline and must not be increased to keep a session alive.
