# Login method selection and delivery

Read before selecting a site's login methods or changing a driver. This document owns coverage and user experience; event mechanics, interactions, identity and policy remain in their respective references.

## Discover the user journeys

Inspect current official login pages and their relevant redirects/tabs, using a public browser when HTTP cannot reveal them. Record evidence URLs and observation time. One captured request, the old driver or a list of SDK capabilities does not establish which methods the site offers.

If a login page fails to load or render a challenge in Obscura, follow “Compare Obscura and Google Chrome” in `omniweaver-overview:references/research.md`. A driver can select the verified browser via `ctx.sdk.browser.open({ url, provider })`.

Keep a compact coverage table in task evidence or the database artifact's description, without secrets:

| Observed method | Official evidence | Prerequisites and resource compatibility | Delivery and verification state | Reason or next action |
| --- | --- | --- | --- | --- |

Separate observed upstream support, implemented code, installation readiness and real verification. For a broad site-login task, implement currently feasible native paths in scope and account for every observed alternative. For a narrowly requested method, record alternatives without expanding the assignment. Do not turn one site's methods into a mandatory catalog for every provider.

Cookie/Bearer/OAuth bundles are credential representations, not user journeys: QR, password and SMS can establish the same Cookie session. Conversely, an OAuth Token for an API may not authorize the website that the collector uses. Check destination, account type and permissions before choosing a method.

## Choose a useful default

- For website sessions, prefer a supported native journey the owner can use, such as QR with the site's App or an official sign-in/authorization flow. Offer other feasible native choices rather than collapsing them into manual import.
- For an API, official OAuth/device authorization or a documented API Token can be appropriate. Do not force website login that cannot authorize the API, or developer application setup when a simpler official path meets the requirement.
- Treat manual Cookie import as an explicitly labeled advanced/fallback path unless the user requested it or research establishes that native login cannot currently be delivered. Explain that limitation rather than calling fallback-only work complete.
- Keep installation defaults consistent with the driver default. Preserve existing method IDs, credential bundles and source references during upgrades; inspect policy retention rules before changing an installation.

Do not declare a method available merely because the upstream offers it. Implement its flow and required installation fields first. If human confirmation has not been exercised, say the implementation awaits real verification. Omitted methods need an evidence-backed reason, such as incompatible resource permissions, unavailable application setup, an unsupported challenge, explicit scope limits or a current site restriction. Never invent a reason to justify the easiest method.

## Complete the actual journey

- **QR:** display a real, fresh QR; distinguish waiting, scanned, phone confirmation, cancellation and expiry. Refresh replaces the old interaction. Complete ticket exchange and cross-domain session establishment before capturing credentials. Validate access at the collection origin; an image or a scanned state is not login success.
- **SMS/OTP:** use a secure platform form, send only on the user's send action, and show "sent" only after an accepted upstream response. Support wrong/expired codes, resend cooldown and any observed CAPTCHA/second factor. Research must not send messages to real numbers without the owner's action.
- **Account/password:** use sensitive platform fields and approved page/compute capabilities for the observed encryption and challenge flow. Never request passwords in ordinary chat or save them as collector configuration. Do not omit this path merely because QR/OTP is simpler; record a concrete constraint when it cannot be delivered.
- **OAuth/device/redirect:** use the standard host protocol where applicable, expose actual setup requirements and finish the callback/device flow. Authorization for another resource is not interchangeable with the selected collector's credentials.
- **External handoff:** opening a login page elsewhere is a working method only when a documented callback, device protocol or supported session return captures the authorization. An unconnected "continue elsewhere" link is not an implemented login flow.

Never bypass site verification or network/secret policy to claim coverage. When the SDK cannot represent a required interaction, identify the exact capability gap. A repository development task may address a generic gap through the developer workflow; an operator reports the limitation. Keep partial delivery explicit while completing independent work that remains possible.

## Review the delivered result

Compare the coverage table with `definition.methods`, handler branches and installation requirements/defaults. Labels and skeletons do not prove implementation. Check that each action has its upstream operation and an understandable recovery path, that outputs authorize the selected resource, and that optional identity lookup does not replace required credential verification.

For each delivered method, record the real test reached: startup, challenge presented, user confirmation pending, credential save, later independent verification and collection. Include expiry/cancel/retry and identity-unavailable behavior appropriate to the flow. A successful manual import or initial login response does not validate complete native login support. Keep provider-specific evidence/code in the running platform, not repository examples or fixtures.
