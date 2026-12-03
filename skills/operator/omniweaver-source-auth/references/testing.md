# Auth driver test checklist

## Coverage and interaction review

- Compare official-method research with delivered methods, handler branches, prerequisites and installation defaults; explain omitted/blocked methods. Follow [method selection](method-selection.md).
- Confirm manual import is labeled as import and has not silently replaced feasible native login.
- QR cards contain a real current image and support refresh/expiry; scanned and phone-confirmed states are distinct. Complete SSO/ticket exchange before saving usable resource credentials.
- OTP "sent" follows an accepted upstream send; wrong/expired codes and resend cooldown have real handling. Password/challenge flows use sensitive fields and supported interactions.
- An external login link has a working authorization return path, rather than merely opening a browser elsewhere.
- A skeleton or method declaration is not a tested implementation. Report missing phone confirmation, OTP, application setup or challenge support explicitly.

## Compile

- Saving the reusable driver compiles its handler/computations and validates its definition; source/adapter auth references select that driver without embedding code.
- every method output exists.
- every output has a credential target.
- only known capabilities are requested.

## Fixtures

- begin -> wait -> input -> complete
- OTP wrong -> new interaction
- OTP resend -> new interaction, cooldown prevents duplicate send
- same submissionId/values -> no duplicate request
- same submissionId/different values -> INPUT_CONFLICT
- old interactionId -> INTERACTION_STALE
- cancel -> cancelled and no credential write
- expiry -> expired and no credential write
- QR image refresh -> old answer stale
- compute with secret -> sealed output only
- compute without secretCompute -> denied
- unauthorized HTTP origin/path -> denied
- OAuth callback wrong state/profile -> rejected
- OAuth denied -> failed protocol event
- device code slow_down -> interval increases
- verification required without evidence -> fail
- configured status matches last completed method

## Real login

Verify that the deployed collector can use the saved login on its actual resource origin. A working session in the user's browser proves only access in that browser. Where login controls pagination or detail access, test those requests in a fresh collection run with the saved connection before reporting success.

Verify each delivered in-scope method and source collection, including independent reuse of saved credentials after the initial login session. For a reusable driver change, include affected methods and identity-unavailable behavior. A fixture server proves contract behavior, not site compatibility; a single-site task does not require logging into unrelated sites. Do not call a broad login task complete while feasible native methods remain replaced only by a working Cookie import.
