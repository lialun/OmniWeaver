# Source contract reference

The live contract is authoritative: `GET /api/collector/contract`. Read it when starting work; do not trust memorized limits after an engine upgrade. Relevant implementation, only if the endpoint is unavailable: `packages/collector-sdk/src/contracts/definitions.ts`, `packages/collector-sdk/src/contracts/index.ts`, `packages/collector-sdk/src/guest/index.ts`, `packages/collector-engine/src/contracts.ts`.

## Registration

| Field             | Meaning                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `name`            | User-visible display name; use the real site/user name, never a raw ID, URL, domain or reference-project prefix |
| `url`             | Polling source entry page/feed/profile; not required for a report source                                        |
| `type`            | `rss`, `web`, `api`, `custom`, or `report`; report has a different execution path                               |
| `code`            | Polling collector, supplied by the caller/tool; reports use their endpoint parser                               |
| `config`          | Optional JSON settings; use for values a user will actually configure                                           |
| `useProxy`        | Boolean: use the server-level `PROXY_URL` for this source's network                                             |
| `browserProvider` | `"obscura"` or `"chrome"` for this source's browser collection. `null` clears the selection. |
| `intervalSeconds` | 30–31,536,000 seconds                                                                                           |
| `enabled`         | Whether the local scheduler should run it                                                                       |

Also read the live schema for `description`, `dependencies`, `auth` and `report`. A report source selects `report.endpointId` and optional `filterCode`; no URL, collector code or interval is required. It cannot use `sources_run`/collector preview. Use endpoint sample and receipt tools as described in the add-source Skill.

Source metadata updates use a patch merged and validated inside the source lock. Omitted source fields retain their values. This differs from returned CollectedItem rows, which fully replace collected fields; see source-standard.md. Preview requires a complete temporary source input.

## Collector context

`ctx.sourceUrl` is the independent source entry URL. `ctx.rss.read(ctx.sourceUrl)` reads fields present in the feed; it does not fetch linked article bodies. Article acceptance and body preservation/repair follow `source-standard.md`. `ctx.config` holds only optional additional settings.

- `ctx.http.request({ url, method?, headers?, body?, json?, form?, encoding?, maxBytes?, timeoutMs?, maxRedirects?, credential? })`: the only HTTP method. GET/POST/PUT/PATCH/DELETE/HEAD. Returns `{ status, headers, url, text }` for any status; `text` is already charset-decoded. It does **not** throw on 4xx/5xx, so check `status` yourself. Use one of `body`/`json`/`form`. `accept-encoding` and hop-by-hop headers are controlled by the host. `credential: { name, header?, prefix? }` asks the host to inject a stored secret; the host checks the destination against its site/credential policy and the value never reaches collector code. Do not assume the guest may choose any destination or that origin equality alone grants injection.
- `ctx.rss.read(url, options?)`: reads and maps RSS/Atom to common items. Use `limit` (1–1,000) for an explicit recent-entry window on large feeds in publisher order. Plain author text and Atom-style named author metadata are normalized to the common optional `author` string; an unrecognized author object is omitted without discarding the article. DTDs and oversized responses are still rejected. The parser does not expose every raw feed field, enclosure or rich HTML fragment; a nonempty plain `content` is not evidence that formatting/media were preserved. When the feed itself is the authoritative rich source, fetch the raw feed through managed HTTP and parse/map it in dynamic code using an appropriate guest package. Prefer the managed capability; npm clients still run under the same host egress policy and do not inherit managed credentials automatically.
- `ctx.article.read(url, options?)`: fetches a page and extracts the main article with Readability. Returns `{url, title?, author?, publishedAt?, content, contentHtml?}`. Treat `contentHtml` as untrusted; sanitize before rendering.
- Dynamic platform SDKs live only in `platform_adapters`. Read the current instance contract and import registered modules through `@omniweaver/adapters/<key>`; keys are not a host enum. The engine loads and inlines database code. Reuse shared protocol logic and inspect its declared authentication requirements rather than guessing platform defaults. Do not use `ctx.platform` (removed) or save implementations in repository files. The canonical provider boundary is architecture.md.
- `ctx.html.query(html, { selector?, limit?, fields, baseUrl? })`: host-side Cheerio extraction. Returns `Array<Record<string, string>>`. A string field means selector text; an object supports `{ selector?, attr?, text?, html?, trim? }`. `href`/`src` become absolute when `baseUrl` is set. There is no separate `text`/`attr` method; use one field.
- `ctx.assets.download(url, { headers?, credential?, maxBytes?, timeoutMs? })`: stores a binary asset on the host and returns `{ assetId, contentType, bytes, sha256 }`. `credential` uses the same host injection and destination policy as `http.request`; secrets never reach guest code. Put asset metadata in `extra`; for inline images use `<img data-asset-id="SHA256" alt="description">` in `contentHtml`. The Web sanitizes HTML and resolves valid IDs through its protected asset endpoint. Never write a host path.
- `ctx.assets.put({ base64, contentType })`: stores at most 1 MiB of decoded bytes, using canonical standard base64 and a MIME type without parameters. It returns the same asset metadata, inherits the current source/preview scope and shares the download byte quota. Decode observed inline data URIs or API attachments in guest code, then call put; it makes no network request and accepts no host path or source ID. For example, `ctx.assets.put({ base64: Buffer.from(text, 'utf8').toString('base64'), contentType: 'text/plain' })` archives already obtained text. Inline article images must become managed IDs too; a raw `data:` image is removed by the reader and does not fulfil collection fidelity.
- `ctx.browser.open(options?)`: opens a host-side browser session (Playwright Chromium, or a CDP endpoint such as Obscura). Returns a page handle with `goto/click/fill/press/scroll/waitFor/extract/evaluate/network/download/screenshot/close`. Guest code controls `if/for/try`; host owns the browser objects. `waitUntil` accepts `commit`, `load`, `domcontentloaded` (default) and `networkidle`; `commit` returns as soon as the response starts and is the safest choice for long-polling SPAs. Network follows host destination policy, including an explicitly configured private-IP allowlist; max 3 sessions; default 15 s per action. **Every action timeout is capped at 60,000 ms**, so split a longer wait into bounded attempts. `open({capture:{urlIncludes,includeBody,limit}})` opts into response-body capture for `page.network`; `limit` is 1–20, each captured body is at most 256 KiB and the per-session total is 2 MiB. `page.network()` always returns metadata and returns `body` only for responses captured at `open` time. An explicit body-capture URL filter prioritizes matching responses when the 100-record network log fills.
- `page.download({url, maxBytes, timeoutMs})` defaults to 64 MiB. For large permanent media, pass `maxBytes` up to 1 GiB. The host streams requests above 64 MiB to its asset store using scoped browser cookies, proxy settings and the configured network policy. Use a representative smaller download in previews.
- `ctx.sleep(ms)`: pause between requests, 0–10,000 ms per call, counted against the run's total time and capability budget. Prefer the bounded SDK sleep and do not busy-wait.
- `ctx.log(...values)`: append one line to this run's log. Values are joined with spaces; objects become JSON. Capped at 200 lines / 64 KiB per run. Do not log cookies, tokens, full bodies or personal data.
- `ctx.crypto.digest('sha256' | 'sha1' | 'md5', text)`: digest helper, max input 64 Ki characters. SHA-1/MD5 exist for public source protocols, not credential security.
- `ctx.items.commit(item)`: validate and save one complete item in the active polling run. Return `null` after individual commits. Existing array collectors still return an array. Preview uses the same checks and retains the items and media as preview results. A committed item and its change event survive later failure in that run. The source remains locked until the run finishes.
- `ctx.mode`: `preview` runs a representative sample through the same detail and media validation as `run`. Treat preview evidence as a sample and check a committed run before enabling or declaring collection verified. Preview has no persistent workspace.

- `ctx.history.lookup(ids)`: at most 200 IDs, at most 1,024 chars each. Returns hits only, de-duplicated in request order.
- `ctx.history.excluded(ids)`: same ID bounds. Returns IDs deleted/excluded by the owner, not all previously collected records. Skip these before fetching details or downloading media; the host also enforces exclusions on persistence. Use `lookup`/`recent` separately to identify stored records and advance through an unseen backlog.
- `ctx.history.recent({limit})`: default 50, max 200, sorted by platform `firstSeenAt` descending. This order is collection discovery order, not source publication order.

HTTP details: text decoding follows BOM → `Content-Type` charset → HTML `<meta charset>` → UTF-8; override with `encoding`. Redirects are followed up to the host ceiling (normally 5 hops), and every hop is rechecked. `http.request.maxRedirects` can lower that ceiling; `0` refuses redirects with `REDIRECT_LIMIT` before the next destination is requested. It cannot raise the host limit. `Set-Cookie` is applied to the host's per-source in-memory CookieJar and is not returned to code. The jar is shared by runs of one source but is cleared on process restart. `ctx.browser.open()` injects saved `browser_cookies` for the source entry host or its parent domain into a fresh context. Without saved browser cookies, or with `session: false`, the context starts without Cookie injection. Cookie values are never exposed to collector code. `http.request` returns 4xx/5xx responses so code can read an error body; the convenience methods throw `HTTP_STATUS_nnn` for non-2xx responses.

Use the live contract for request timeouts; a source can request a larger `timeoutMs` within the run budget. A transport-level `HTTP_FAILED` (connection reset, TLS, DNS) is retried **once** for `GET`/`HEAD` with a short jittered backoff. `HTTP_TIMEOUT` is not retried by the broker. Collection routing is explicit: `useProxy:true` uses the configured global proxy, and `false` uses the direct route; neither switches implicitly after failure. A repair service may separately test the existing code with a proxy and report its result. `POST`/`PUT`/`PATCH`/`DELETE` are never retried implicitly; if such a call is idempotent, the source may retry it itself with an idempotency key.

Credentials are written by the operator through `PUT /api/sources/:id/secrets` (or the Web credential panel) and stored encrypted. `GET` returns names only. Collector code cannot read secret values; it can reference a name through `http.request.credential` using a declared credential name. A source's `useProxy` boolean opts it into the global proxy. The global proxy is configured by `PROXY_URL` or by `PUT /api/settings/proxy` (database value wins) and is shared by HTTP, RSS, article extraction, platform SDK and browser. Proxy configuration is not a source secret. Supported schemes are `http://`, `https://`, and `socks5://`. Private destinations require the host IP allowlist; redirects and socket destinations remain checked. Fake-IP DNS/proxy behavior is controlled by the host network policy.

`useProxy` is only the app-level switch. A host-level TUN/VPN can proxy traffic even when it is false (common signs: routes `0/1` and `128/1` via a `utun` interface, hostnames resolving to `198.18.0.0/15` Fake-IP). Before concluding that a site works without a proxy, verify the actual egress (for example, compare the public IP with and without a proxy); keep `useProxy` enabled for portability. By default, direct collection uses system DNS. For proxied collection, the host resolves public targets over HTTPS through the selected proxy using the release resolver list, then validates and pins the result for HTTP and browser connections. Never fall back to a direct request after a proxy failure. Optional NETWORK_DNS=doh overrides the upstream for both routes. Check the actual host route, proxy and independent controls through network_diagnose before attributing a failure to a source. A proxy tunnel alone does not establish reachability, correct identity or content quality.

History methods are host-bound to the currently executing source. They accept no source/database ID; changing `config.sourceId` cannot switch scope. They return only the saved item's common fields and observation timestamps/hash, never platform PK, sourceId, runId, credentials, or SQL. Reads are not snapshot-isolated across calls. The query response is capped at 1 MiB; it fails explicitly rather than silently truncating. Current content is returned, not historical content revisions.

## Output and identity

```ts
interface CollectedItem {
  externalId: string;
  title?: string;
  author?: string;
  url?: string;
  summary?: string;
  content?: string;
  contentHtml?: string;
  publishedAt?: string;
  updatedAt?: string;
  extra?: Record<string, JsonValue>;
}
```

- `url` is the article/post permalink; `ctx.sourceUrl`/registration `url` is the source entry.
- `summary` is a source abstract. `content` is text actually extracted from the source. `contentHtml` is rich HTML actually obtained from the source, including messages or records; it is not limited to articles. If the feed has both an abstract and full body, map them separately. If a source exposes only an abstract, set `summary`; leave `content`/`contentHtml` absent. Never fabricate either field or render `contentHtml` as trusted markup.
- `author` is the collected content's author, not the feed/source owner. Do not put it only in `extra`.
- `publishedAt` is source publication time; `updatedAt` is the source's explicit modification time. Both require ISO 8601 timestamps with timezone. Missing values stay missing. Platform observation times are added by the engine.
- `externalId` is stable within one source. Prefer actual GUID/API ID. A stable permalink is a fallback. Source IDs are domain-specific business identifiers and can live in the code; local OmniWeaver UUIDs never do. For rotating/missing IDs, inspect `recent` and choose a site-specific stable key (often permalink or a hash of stable fields). Do not strip arbitrary query parameters or assume title alone is unique.
- Output is a `CollectedItem[]`. Max 1,000 items per run. Empty array is a successful no-new-data result. Failure throws. The upsert key is `(local sourceId, externalId)`. **Each returned row fully replaces that row's collected fields; this is not a patch.** If combining partial list/detail endpoints or a corrected feed supplies only some fields, use scoped `ctx.history.lookup()` and preserve the unchanged old fields in the complete returned row. Override only fields actually updated by the source; an omitted `content`/`author`/`summary` otherwise becomes SQL NULL. Clear a field only when the source explicitly indicates deletion. History access is always bound to this source.
- Incremental coverage is the collector's decision: read `ctx.history.lookup/recent`, understand the source's ordering and IDs, and decide whether to fetch another page or stop. The engine keeps no cross-run cursor. Do not claim full catch-up solely because a timestamp/old ID appeared; pinned items, corrections, pagination, and outages may make that false.
- A malformed result fails the batch without committing collected items; the failed run and diagnostic logs can still be persisted.

## Runtime and network

Select the browser on the source with `browserProvider`. This setting applies to previews and real runs, and takes precedence over `ctx.browser.open` options. With no source selection the collector may pass `provider` to `ctx.browser.open`; otherwise the platform uses its configured fallback. See the browser comparison steps in `references/research.md`.

The canonical isolation, package and artifact rules are in [architecture.md](architecture.md). Guest Node/npm and source-scoped files run inside gVisor; they are not host capabilities. Exact per-job time, memory, bridge, asset, network and output limits come from `platform_contract`. Imports cannot enlarge those limits. Private addresses are denied by default and require a host-configured IP allowlist; sources cannot declare their own permissions. Browser/page JS still uses the documented capability contract.

## API behavior

All endpoints except `/health` require `Authorization: Bearer API_TOKEN`. The helper reads only API_TOKEN/API_BASE_URL/PORT from `.env` or environment; it does not print the token. Python standard library is the only helper dependency. If installed outside the workspace, invoke it by its skill path and pass `--project-root /path/to/repo`.

| Call                              | Result/side effect                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------------- |
| `contract`                        | current generated SDK/source/output contract                                                  |
| `get --id UUID`                   | read the selected current source code and metadata before editing                             |
| `list`                            | redacted source summaries (ID/name/URL/type/state/schedule); IDs are for CLI commands only    |
| `preview --source JSON --code TS` | executes/validates a polling collector; returns sample items/logs, no source/items/run commit |
| `preview ... --id UUID`           | complete temporary snapshot, history scoped to the existing source                            |
| `apply --source JSON --code TS`   | preflight then create; respects enabled; does not run after save                              |
| `apply ... --id UUID`             | sends a patch; server validates/preflights under the source lock                              |
| `run --id UUID`                   | creates a real run; inspect status even if HTTP returned 200                                  |
| `items/runs --id UUID`            | reads stored items/run evidence                                                               |

The helper covers polling sources; use report management tools for endpoints, samples and receipts. Existing-source preview preserves omitted source metadata including auth/dependencies; apply sends only the requested patch. Preview and preflight execute real code and can perform network requests, refresh credentials and create temporary assets. “No collection commit” does not mean read-only external behavior. Save does not run the collector afterward: invoke `run` explicitly, then inspect persisted items/logs. The helper's preview/apply/run request timeout is 180 seconds; the actual execution budget is host-defined.


## Embedded browser panels

`page.click(selector, {frameUrlIncludes})`, `page.fill(selector, value, {frameUrlIncludes})` and `page.waitFor({selector, frameUrlIncludes})` can select one child frame by its current URL. Ambiguous matches fail. `page.evaluateInFrame({urlIncludes, expression, input?})` remains a collector capability, separate from the task tools' bounded text/action surface. Follow the provider's real item entry when it binds a panel to current content; a generic assistant page with an item URL is not automatically equivalent.

For example, a fictitious embedded form can be filled with `await page.fill('#question', 'Public question', {frameUrlIncludes:'https://embed.example.org/panel'})`. Credentials and network destinations remain host-controlled.
