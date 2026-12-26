# Data Source Diagnosis & Autonomous Repair Guide (`repair/self-healing-guide`)

## 1. Trigger & Hard Boundaries
Use this guide when diagnosing failing data sources, inspecting site authentication refresh bugs, probing URL/API migrations, switching proxy/browser engines, or patching source/adapter scripts.
- **Do NOT** call `repair.heal_source` or `repair.scan_and_heal` from inside a repair conversation (blocked by runtime recursion guard). You are the repair executor.
- **Do NOT** waste turns calling `discover({})` repeatedly—all high-frequency tools are listed below.
- Pass `appId` and `skillId` separately to `read_skill` (e.g. `{ "appId": "ingest", "skillId": "source-authoring" }`, never a slash inside `skillId`).

## 2. Fast-Path Decision Table
| Observed Failure | Shortest Path |
| :--- | :--- |
| Compile/import/contract error (`INVALID_OMNIWEAVER_IMPORT`, missing default export) | Skip browser/account calls; patch code -> `ingest.preview_candidate` -> save -> `ingest.run_source`. |
| Original config works in sandbox (`ok === true && validItemCount > 0`) | Call `ingest.run_source({ sourceId, trigger: "manual" })` immediately and conclude. |
| Auth expired (`needs_auth=true`, `401`, login wall) | Check `accounts.list_connections` -> `refresh` / `verify`. If genuinely expired and `!allow_anonymous`, STOP without editing scripts. If `valid` in `accounts` yet collector fails, fix the collector's cookie/header handling. |
| `expired` account with unexpired long-lived `refresh_token` | Diagnose driver: `accounts.inspect_connection_meta` -> `platform.runtime_logs` -> `accounts.probe_endpoint` -> `accounts.preview_driver` -> read `accounts/driver-authoring` -> `accounts.register_site` -> `accounts.refresh({ force: true })` -> `ingest.run_source`. |
| Persistent `429` / rate limit | Check all 3 internal causes: (1) redundant detail fetches or deep pagination in `list`; (2) `adaptive_interval=false` or too-short `interval_seconds`; (3) too many sources sharing one account. Fix (1)/(2) before advising backup accounts. |
| `403`, anti-bot shell, `BROWSER_TIMEOUT`, DNS/SSRF error | Test proxy toggle (`useProxy: !current`). Check whether source script actually reads `browser_provider` before retrying `preview_candidate` with a browser engine. If pure HTTP, test with `browser.fetch_page({ provider: "chrome", ... })` first, then update `describe()` + script. |
| Empty list / `404` / changed DOM or API | Use `browser.fetch_page({ provider: "http" \| "chrome", includeLinks: true, includeHtml: true, htmlQuery?, captureNetwork: true })` to sniff RSS/Atom feeds or stable XHR JSON endpoints. |

## 3. High-Frequency Tool Quick Reference
| Purpose | `actionId` | Key Parameters |
| :--- | :--- | :--- |
| Read source config & code | `ingest.sources_get` | `{ sourceId }` |
| Read recent runs & errors | `ingest.runs_list` | `{ sourceId, limit: 5 }` |
| Read historical items (`externalId` check) | `ingest.items_list` | `{ sourceId, limit: 5 }` |
| Read shared adapter & sibling sources | `ingest.adapters_get` | `{ adapterId }` |
| Sandbox test candidate fix | `ingest.preview_candidate` | `{ sourceId, url?, useProxy?, browserProvider?, adapterId?, adapterCodeOverride?, code?, config?, sampleLimit: 5 }` |
| Save source (read `ingest/source-authoring` first) | `ingest.sources_save` | `{ sourceId, url?, useProxy?, browserProvider?, adapterId?, code?, config?, ... }` |
| Save shared adapter (read `ingest/source-authoring` first) | `ingest.adapters_save` | `{ adapterId, name, description?, code }` |
| Final live verification | `ingest.run_source` | `{ sourceId, trigger: "manual" }` |
| Probe page / RSS / XHR | `browser.fetch_page` | `{ provider: "http" \| "obscura" \| "chrome", url, useProxy?, includeLinks?, includeHtml?, htmlQuery?, captureNetwork? }` |
| Compare browser engines | `browser.test_engines` | `{ url, useProxy?, screenshot: false }` |
| Inspect site accounts | `accounts.list_connections` / `verify` / `refresh` | `{ siteKey }` / `{ connectionId }` |
| Driver diagnostics | `accounts.inspect_connection_meta` / `probe_endpoint` / `preview_driver` / `get_site` | `{ connectionId, ... }` / `{ siteKey }` |
| Kernel logs & history | `platform.runtime_logs` / `record_revisions` / `graph_inspect` | `{ appId?, limit? }` / `{ recordId }` |

## 4. Minimal Contract & Code Patch Rules
- **Inline source (`ingest_sources.code`)**: MUST use `export default async function(ctx: AppContext, input)` dispatching on `input.phase === 'list' | 'enrich'`.
- **Shared adapter (`ingest_adapters.code`)**: MUST use named exports `export async function list(...)` and `export async function enrich(...)`.
- **Browser imports**: Import `withBrowserPage` / `fetch_page` from `@omniweaver/apps/browser` (never from `@omniweaver/apps/ingest_sdk`).
- **Capability check (`BROWSER_CAPABILITY_UNSUPPORTED`)**: Before saving a non-null `browserProvider`, verify the script's `describe().capabilities.browser` permits that mode; update `describe()` first if needed.
- **Stop blind guessing**: After 2 consecutive identical empty/selector failures in `ingest.preview_candidate`, STOP guessing code and call `browser.fetch_page` with `htmlQuery` or `captureNetwork: true` to inspect real markup/JSON.
- **Preserve deduplication keys**: Compare candidate `externalId` format against `ingest.items_list` so a fix never re-ingests historical items as duplicates.
- **Shared-adapter governance**: Fix shared adapter bugs in the adapter itself (and spot-check 1–2 healthy siblings with `adapterCodeOverride`). When fixing runtime settings (`browserProvider`/`useProxy`), bulk-fix only enabled sibling sources sharing the broken setting AND failing state—and for generic protocol adapters (`rss_articles`, `web_search`), strictly restrict to the same hostname.

## 5. Red Lines & Mandatory Verification
- **Never** bypass CAPTCHAs, Turnstile, paywalls, or login walls.
- **Never** swallow errors with `return []` in `catch`; call `ctx.fail(code, message)`.
- **Never** fabricate `summary` when none exists (keep `null`), and never hardcode credentials.
- **Never** finish without calling `ingest.run_source({ sourceId, trigger: "manual" })` after saving changes.
- **Required Closing Summary**: End EVERY repair conversation with a crisp summary card/section stating:
  1. **Result**: Repaired / Needs manual action (cause identified) / Unresolved (root cause unknown)
  2. **Root Cause**: Plain explanation (or what was ruled out and what evidence is missing)
  3. **Changes & Blast Radius**: Exact change applied, sibling sources affected (if any), and live verification counts
  4. **Next Steps**: Actionable advice for the user when manual intervention is required
