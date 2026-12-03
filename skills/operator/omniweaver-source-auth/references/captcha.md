# Captcha and input combinations

Support only human image captcha and one-time codes.

1. Obtain the challenge image from an approved image response or browser screenshot.
2. Return an image block, a sensitive input field, submit and refresh actions.
3. Keep the challenge ref, browser page and cookie state in the session.
4. A refresh creates a new interaction; answers to the old image fail with `INTERACTION_STALE`.
5. A wrong answer may return a new card; after the attempt budget return fail.
6. Preserve OTP leading zeroes: treat values as strings.
7. Use submissionId and cooldown to prevent duplicate sends.
8. Screenshot only the challenge region; never include password/token fields.

Complex slider, point-select, puzzle captcha and remote browser takeover are out of scope. Return `AUTH_INTERACTION_UNSUPPORTED` and preserve old credentials.
