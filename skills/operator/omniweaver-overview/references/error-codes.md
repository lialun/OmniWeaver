# Business outcomes and execution failures

## Decide whether execution failed

Classify the observed outcome before raising an error or arranging a retry. A
valid business outcome can be negative: no matching records, no applicable
operation, an upstream's completed refusal, or confirmed unavailable content.
Persist its reason and safe evidence and finish normally. An execution success
means the workflow reached a valid conclusion; it does not mean content was
produced. Keep those two facts distinct in outputs and downstream publication.

An empty response, an unfinished answer, a missing selector, an unreadable
resource or a timeout is not evidence of a negative business outcome. Transport
errors, upstream busy/timeout signals and host failures remain execution
failures. Inspect typed status and actual completion/context evidence rather
than classifying by the mere presence of text or by an `unavailable` label.
"Could not access the material" does not prove "the material does not exist".
A completed refusal can end the current access method without establishing
that every method is impossible or that the underlying content is absent.

For processing tasks, return an explicit JSON business result (for example
`{available:false, reason:'upstream_declined'}`), persist it when later runs need
it, and route dependent work with existing conditions or checked outputs.
Do not call `ctx.fail` for that result: failed automatic runs receive bounded
retries. A later intentional recheck is separate from automatic fault recovery.
Preserve completed outputs on retry, but distinguish a validated terminal
business result from an old execution-failure marker. Do not cache a temporary
outage as a terminal result or publish a refusal as generated content.

Apply the same distinction within each operation's existing contract: a
successful source poll with no new items returns `[]`; a report filter can
match nothing; processing can conclude that input is inapplicable. Do not
invent a new host status or swallow missing required content, invalid output,
authentication failures or policy denials as an empty success. Respect the
operation's bounded retry/cooldown/reauthorization policy; a failure is not
permission to repeat external effects without reconciliation.

## Source failure codes

Use `ctx.fail(code, message)` for expected source failures. Do not use a bare
`throw new Error(...)` for authentication, rate limits, schema changes or
selectors: the repair classifier cannot distinguish them. The `message` value is
user-facing (shown in repair reports); write it in the product's end-user
language (Chinese).

```ts
// Use the upstream's documented authentication-failure signal.
if (response.status === 401 && payload.code === 'LOGIN_REQUIRED')
  return ctx.fail('SOURCE_AUTH_REQUIRED', '登录态失效');
if (!Array.isArray(payload.list))
  return ctx.fail('SOURCE_SCHEMA_CHANGED', '接口返回缺少 list');
```

For a native workflow question, a saved-reply receipt means the human input was recorded; it does not confirm a business conclusion or start the workflow. Saving that input does not require configuring a model. An optional assistant failure is separate from the stored answer. A failed /compact must retain the old history/coverage; an incomplete or oversized summary is not a successful compaction.

`TYPE_ERROR` is an authoring/compiler failure before collection. Use its bounded
line/column diagnostics to correct the current source or adapter code. A diagnostic about the compilation memory/time budget means type analysis exceeded the declared compiler limits, even when the source is small; simplify that type computation rather than bypassing type checks. Reopening
the site does not fix a type error. A valid preview definition can then fail
with `SOURCE_SCHEMA_CHANGED` or another collector code during execution. Follow
that diagnostic to inspect the actual response or selector; do not assume the
tool's input fields were missing. A ready candidate's host verification can also
return a bounded compiler diagnostic in the current run's finding; correct the
saved definition and resubmit it rather than repeating an unchanged candidate.
Host item-validation feedback identifies missing fields and duplicate identity
positions, including items outside the displayed preview sample. Correct those
positions in the collector's complete output. Only host-authored validation
messages and trusted compiler diagnostics are exposed; a dynamic exception using
the same error code cannot supply that feedback. Unknown host exceptions remain
private.

## Storage

For `MEDIA_STORAGE_LOW`, call `sources_storage` or open Storage in System Settings. Free space and retry the media write. A capacity failure is ineligible for automatic source repair. For `STORAGE_PREVIEW_CHANGED`, repeat the relevant `items_delete_preview` or `storage_retention_preview` and confirm the updated scope. For `STORAGE_RETENTION_PREVIEW_REQUIRED`, use `storage_retention_preview` and apply its token only after the owner confirms the permanent expiry scope; ordinary source updates cannot change existing retention. When `STORAGE_ITEM_PROTECTED` is returned, keep the item while its workflow or topic still uses it.

## Codes

| Code                      | Meaning                                                    | Auto repair              |
| ------------------------- | ---------------------------------------------------------- | ------------------------ |
| `ADAPTER_CHANGED`         | Adapter or consumer changed during validation; reread and validate before publication | No |
| `ADAPTER_IN_USE`          | An actual importing source still protects this adapter, including type-only imports | No |
| `SOURCE_AUTH_REQUIRED`    | Login/token/cookie is missing or expired                   | No                       |
| `SOURCE_CAPTCHA_REQUIRED` | CAPTCHA or Cloudflare challenge                            | No                       |
| `SOURCE_RATE_LIMITED`     | Upstream rate limit (429)                                  | No                       |
| `SOURCE_UPSTREAM_ERROR`   | Upstream 5xx                                               | No                       |
| `SOURCE_ACCESS_DENIED`    | Region/anti-bot access denial                              | No                       |
| `SOURCE_NOT_FOUND`        | Endpoint/page moved or removed                             | Yes                      |
| `SOURCE_SCHEMA_CHANGED`   | JSON shape or API fields changed                           | Yes                      |
| `SOURCE_SELECTOR_MISSING` | Expected HTML rows/selector disappeared                    | Yes                      |
| `SOURCE_PARSE_FAILED`     | XML/JSON cannot be parsed                                  | Yes                      |
| `SOURCE_EMPTY_RESPONSE`   | Page should contain rows but none were found               | Yes                      |
| `SOURCE_MEDIA_INCOMPLETE` | Required resource could not be archived; run is incomplete | Diagnose underlying code |
| `BROWSER_EGRESS_CONFIG_INVALID` | Host browser egress URL is invalid | No |
| `BROWSER_EGRESS_NOT_CONFIGURED` | Remote browser has no reachable host egress endpoint | No |
| `BROWSER_EGRESS_UNSUPPORTED` | External backend cannot prove required network isolation | No |
| `BROWSER_SESSION_LOST`    | The browser or its page closed during an operation          | No                        |
| `SOURCE_UNKNOWN`          | Unclassified source failure                                | Yes                      |

Known credential, anti-bot, quota, upstream, transport and infrastructure
failures are excluded from automatic repair because a code change cannot fix
them. Any other code — including an unclassified failure — may be a code defect,
so automatic repair is allowed to try it and let the model decide.

Host errors such as `HTTP_TIMEOUT`, `HTTP_FAILED`, `HTTP_STATUS_401`,
`HTTP_STATUS_429`, `INVALID_JSON`, `RSS_PARSE_FAILED`, `BROWSER_TIMEOUT` and
`NETWORK_DENIED` are classified by the engine and do not need to be rethrown as
source codes.

When `BROWSER_SESSION_LOST` occurs during an initial read, a collector can open one fresh session on the same connection and route within its existing time budget. Do not replay an operation with side effects after losing its acknowledgement. A navigation timeout, a rejected website request and a closed browser session are separate observations.

Preserve a recognized rate-limit failure as `HTTP_STATUS_429` or
`SOURCE_RATE_LIMITED`; do not hide it behind a generic access/parse code. Discovery
uses this typed signal to stop requests to that origin for the rest of the pass.
Changing headers, paths or proxy options is not a reason to retry a known rate
limit immediately. The source-standard polling rules still apply between runs.

`CALL_LIMIT` means the execution exhausted its registered-capability call budget;
`CAPABILITY_DENIED` means it requested an unregistered capability. Do not widen
capabilities to fix a budget failure. Bound expensive detail/media work per run,
use source-scoped history to resume unseen items, and verify the same scope in
preview and formal collection.

`EXECUTION_LIMIT` means platform execution or compiler-preparation admission has no free capacity; it can occur before collector code starts, including when the collection deadline expires while waiting for a runtime slot. It is excluded from automatic code repair. The host uses its actual runtime phase, not guest log text, to distinguish that wait from `SANDBOX_TIMEOUT` during execution. Preserve the actual operation/message and retry normal execution after capacity becomes available; it does not prove that a feed moved, a parser broke or a per-collector call budget was exceeded. A manual diagnosis may inspect the platform condition without changing source code.

`HTTP_FAILED` is a transport-level failure (reset/TLS/DNS); the host retries a
`GET`/`HEAD` once before surfacing it. `HTTP_TIMEOUT` is not retried at the
broker. Collection uses the configured global proxy only with `useProxy:true`;
there is no implicit direct-to-proxy fallback. A repair service may separately
test a proxy route and report that result. `POST`/`PUT` are not retried implicitly.

`NETWORK_DENIED` is the host security policy, not a source allowlist: a destination is outside host policy, a private IP lacks an explicit host allowlist entry, a redirect targets a forbidden address or DNS returns an unusable address. There is no source-level permission to edit. Inspect DNS and host settings; do not use a proxy to bypass a deliberate denial.

Native TCP `NETWORK_FAILED` distinguishes an upstream proxy's temporary timeout, throttling or gateway failure from refused authorization. Runtime egress returns 502 for DNS/connection failures and 403 for explicit policy refusal; malformed requests may be rejected by HTTP parsing before either path. Inspect the actual code and configured route rather than treating every transport failure as a permission problem. Existing client retries remain bounded by the run deadline; do not replay a whole guest execution or switch routes to conceal a failure.

`SANDBOX_PROCESS_FAILED` can include the installation/execution phase, process exit code/signal and a finite allowlisted npm diagnostic. An installation error does not establish a collector-parser or site-login defect. Use these safe diagnostics to distinguish package resolution, authorization, network and execution problems; raw guest output and host paths remain private.

Runtime environment/storage failures such as `SANDBOX_GVISOR_REQUIRED`, `SANDBOX_PREPARATION_FAILED`, `SANDBOX_CLEANUP_FAILED`, `WORKSPACE_BUSY` and `DISK_LIMIT_CHANGED` require host maintenance or release of the existing lock. Automatic collector-code repair excludes these known conditions; a manual diagnosis remains available. Preparation diagnostics retain only their safe stage and allowlisted errno. Guest execution errors and timeouts may still indicate collector defects and keep their existing automatic eligibility.

`COLLECTION_HOST_FAILED` identifies an otherwise unclassified host preparation, validation or persistence failure. Its private exception context is not published. Automatic source-code repair skips it; inspect the platform condition instead. It is distinct from a guest's unclassified `COLLECTION_FAILED`, which may still be a collector defect. HTTP previews report this host failure as a server error; a completed run request still returns its durable failed-run record.

`HISTORY_QUERY_FAILED` is a host history-store failure and is likewise excluded from automatic source-code repair. `HISTORY_RESULT_TOO_LARGE` concerns the requested result size; the collector can reduce that request and retains its existing repair eligibility.

`SDK_OPERATION_FAILED` is the SDK's fixed fallback for an unclassified host capability fault, including asset-store permission failures. Its private cause stays hidden. Automatic source-code repair does not call a model for this fallback; inspect the host capability/storage condition or use explicit manual diagnosis. Known argument/parse failures such as `INVALID_ASSET_ARGUMENT`, `RSS_ITEM_INVALID` and `RSS_ITEM_LIMIT` remain distinct and can still be addressed by collector changes.

Native search argument validation preserves the selected tool’s JSON Schema features, including patterns and local references. `RESEARCH_SEARCH_ARGUMENT_INVALID` means the supplied arguments do not match; correct the arguments rather than weakening that schema. `RESEARCH_SEARCH_TOOL_INVALID` can also mean the native declaration cannot compile. `RESEARCH_SEARCH_VALIDATION_BUSY` means the four validation slots are occupied; retry within the existing operation budget. `RESEARCH_SEARCH_VALIDATION_FAILED` means the bounded validator did not complete; no search tool was dispatched. Caller cancellation and the shared 60-second operation deadline stop validation as well as outbound search. These conditions do not establish a credential failure or authorize switching providers.

## Login status

`SOURCE_AUTH_REQUIRED` means the collector has actual evidence that login is required or rejected. The source service records this collection-triggered credential failure. Raw 401/403, network errors or missing fields do not universally mean expired login; use the upstream's documented signal or an observed login wall.

The auth service independently classifies verification/refresh failures. Inspect connection status through its tools: successful collection does not automatically clear an old credential failure or verify an imported token. Re-login may result in verified or unverified credentials according to real evidence. The source-auth Skill owns the complete lifecycle and identity rules.

Sources that swallow a login wall and return `[]` conceal failure. Detect the observed signed-out state and return a safe user-facing message; never include raw JSON, tokens or stack traces.

A region block or anti-bot challenge is still worth a manual diagnosis: confirm
the response in the anonymous browser, look for the current official domain,
mobile/API or RSS path, and recommend a proxy when the platform has one
configured but the source does not use it, or when no proxy is configured and
the evidence points to a region/network restriction. Automatic repair skips the
codes marked No above and may attempt any other code, including unknown ones.

A successful response with no new items must return `[]`, not
`SOURCE_EMPTY_RESPONSE`. Use `SOURCE_EMPTY_RESPONSE` only when the page is
expected to contain a list but the expected structure is absent.

## AI execution failures

`LLM_TOOL_PROTOCOL_ERROR` means a model returned invocation markup as reply
text and the native-call correction could not continue. That text is not an
executed platform operation. Inspect the retained tool results and current
source/run state before resuming, especially before repeating a create or
other write. A failed AI conversation does not establish that a source needs
new code, a new account or reauthorization. Report the execution blocker and
which actions were actually completed; do not claim a channel is usable solely
because a basic connection or fixture test passed.

Model configuration failure `LLM_REDIRECT_DENIED` means the selected API endpoint returned a redirect. Update the saved connection to its final API address; generation requests do not forward credentials through implicit redirects or switch providers.
