# Source research

The goal of research is not to walk a fixed checklist, but to answer a few questions and support every implementation choice with evidence.

## Questions to answer

- Where does the data live: HTML, XHR/fetch, GraphQL, WebSocket, or does it only appear after executing JS?
- What does the request look like: method, URL, headers, body, signatures, GraphQL query?
- How does pagination/increment work: page, cursor, last_time, token? When to stop?
- What is the item identity: official ID, GUID, stable URL, or a composite business key?
- Which fields does the source actually provide: title, author, summary, body text, time, link?
- Encoding, Cookies, login state, anti-bot/CAPTCHA situation?
- Is the structure stable, or does it change frequently?
- Is this an actual search result or a channel/list/feed? Inspect the unfiltered source output before describing its scope; collection fidelity and permitted query/window controls are defined in source-standard.

Browsers, the Network panel, Playwright and Obscura are research tools, not the default production implementation.

Use the current host inventory to establish existing coverage. Previous summaries and claimed tool outputs are historical evidence, not current inventory facts. An empty subset of related sources does not mean the platform has no sources; keep the full inventory count distinct from that subset when planning and reporting.

## Evidence

Before implementing, hold at least:

| Evidence        | Example                                                |
| --------------- | ------------------------------------------------------ |
| Entry           | List page / section page / API URL                     |
| Sample request  | Real method/URL/headers/body                           |
| Sample response | Field names, nesting shape, status codes               |
| Pagination      | Parameters, page size, stop condition                  |
| Identity        | Which field is stable, how duplicates appear           |
| Time            | Source time fields and timezone                        |
| Encoding        | UTF-8/GBK/other                                        |
| Session         | Anonymous, Cookie, login wall                          |
| Risk control    | 403/429, challenge pages, empty bodies                 |
| Access          | Region notice, 403/WAF, which host or edition answered |
| Mirror          | Accessible equivalent host and the identity it shares  |

Replayed samples cannot replace real requests; HTTP 200 alone cannot prove field correctness either.

When the user provides a working project or demonstrates a browser flow, inspect it before choosing a replacement. Compare the actual entry, item context, prompts, output fields and per-step persistence against that baseline. Record any necessary adaptation explicitly and verify the same user-visible outcome on real items.

For site-generated answers, a completed request and nonempty text do not establish usable content. Distinguish rate limits, inability to access the target, and a substantive answer before saving a completed status. Check that claimed absence of content agrees with the source; retain completed steps and expose unresolved gaps instead of storing refusal text as successful data.

## Interface migration and structural change

When an existing source suddenly returns empty, loses key fields, reports `SOURCE_SCHEMA_CHANGED`, or its entry returns 404/410 or becomes unreachable, check **whether the interface or page has moved**. An unreachable old domain still permits investigation from the publisher/author identity and known article titles in saved samples: inspect official profiles and public repositories, search explicit public query URLs, and verify any destination from publisher-owned links or matching channel/article evidence. A search snippet or similar site name is a lead, not proof. Do not assume permanent closure or ask the user to find a new feed before doing these checks.

1. Open the current official page and confirm the page still shows the target content.
2. Search the page HTML, inline scripts and actually loaded JS for interface domains, paths and request signatures, for example:
   - `trpc`
   - `/api/`
   - `PageService`
   - `getCard` / `getList` / `getSearch`
   - `fetch(`
   - `axios`
3. Find the current real request; record method, URL, required headers, query/body and the outer response shape, then replay it with a read-only request to confirm.
4. Compare with the old code and separate:
   - Stable parameters: channel IDs, ranking types, page size, item IDs
   - Volatile parameters: signatures, experiment IDs, policy IDs, page UUIDs, `mvl`, temporary session fields
5. Do not keep copying expired volatile parameters; prefer the minimal stable parameters of the current official interface.
6. When the response has multiple groups, select by semantic fields such as channel ID, ranking name or type; never rely on positional access like `Results[0]`.
7. Only change the parser after obtaining the current interface and real response shape; if the interface cannot be confirmed, do not invent URLs or fake data.
8. Also update the entry URL to the official page the user actually visits today, not an outdated section page that no longer provides the content. Keep the source ID; compare overlapping GUIDs, canonical links and stored externalIds so changing hosts does not duplicate articles. Do not replace the channel with a different publisher or a narrower search result.

If the page is an SPA, the HTML is often just a shell; continue into the JS it loads. Do not declare the source dead just because the entry HTML has no data.

Research only records public requests and public fields; do not record Cookies, Tokens, full response bodies or personal information.

## Finding a source with no prior data

A new source usually starts from one entry URL and no sample. Treat it as an
investigation: read the response, drive the page, replay the request, then
decide. Keep the evidence log from the table above while going.

### 1. Read the entry response before opening a browser

- Fetch the entry with plain HTTP first, using the same kind of request the
  collector would use.
- Look for the list container, repeated row markup, article links, pagination
  links, `__NEXT_DATA__` / `__NUXT__`, inline JSON, or `application/ld+json`.
- If rows are present, this is SSR/static HTML. Derive the container and field
  selectors from one real row, then confirm them on a second row and the next
  page.
- Framework payloads are readable evidence: `window.__NUXT__` /
  `__NEXT_DATA__` may carry the preloaded list and the API base URL. They can be
  devalue-encoded instead of plain JSON, so use them for discovery rather than
  assuming the parser can consume them directly.
- Markup often exposes an identity the UI does not show, such as
  `content_id="9943448"` or `data-id`. Prefer it over a URL when it is stable.
- When the row markup is unclear, group elements by shared attributes
  (`data-id`, `data-date`) or by the parent of detail links. The largest
  repeated group is the list, and its attributes are the row fields.
- If the HTML is only a shell (navigation and script tags, no items), do not
  call the source dead. Continue with a browser.
- The same response may mix both: a JSON body containing an HTML string
  (`{ "html": "<li>..." }`) is still an HTML list. Parse the fragment instead of
  inventing structured fields.

### 2. Drive the page and watch what it requests

- Use the platform's `browser_session_open`, `browser_snapshot`, `browser_evaluate`, `browser_click` and network tools when available. In repository work the running `/mcp` endpoint exposes these same tools; failure of a separate desktop/browser connector does not establish that the platform browser is unavailable. Close the research session afterward.
- Open the entry with `domcontentloaded`, wait for a real condition, and record
  XHR/fetch responses (platform `browser_network_requests`, or the browser's
  response events during local research).
- `research_open_page` prioritizes main-document, JSON/XML and failed network observations and retains their content types. Check `networkMayBeTruncated`; a bounded network list cannot prove that no API exists. For an observed public endpoint, script or inert hydration data, `format: "text"` performs an anonymous GET through the same network/proxy policy without a browser or script execution. It returns at most 32,000 UTF-16 characters per slice under the existing 2 MiB research response bound. Follow `resource.nextOffset` with `resource.contentHash`; a changed representation fails instead of mixing slices, and an offset inside a Unicode character is rejected rather than moved. Page and HTML excerpts preserve complete characters within their existing budgets, including intermediate feed and browser extraction. This reading mode has no cookie/auth/header injection, request body or write method, and is separate from source collection response limits. A page without anchors is not evidence that login is required.
- Filter on `xhr`/`fetch` and URLs containing `api`, `list`, `feed`, `page`,
  `graphql` or `json`.
- Trigger one pagination or scroll action to reveal the incremental endpoint;
  record method, URL, query/body, required headers and the outer response shape.
- Check the page's own data before reading the DOM: it is usually more complete
  and has stable fields for identity and time.
- Compare visible rows with all rows in the response/DOM. "Load more" can reveal preloaded hidden cards without fetching another page. Inspect the result before inventing a page-number URL or claiming pagination is complete.
- The research network tools expose metadata, not response bodies, and the browser retains at most 100 network records. A full buffer cannot prove that a later click made no request. Use targeted SDK body capture or public page/script evidence when additional request details are needed.
- `browser_evaluate` expects a JavaScript expression returning JSON data; use an invoked function such as `(() => ({title: document.title}))()` when needed. A bare function string is not a portable expression across browser providers. If layout/scrolling prevents a native click, record the limitation; DOM event triggering can test a public control but does not validate native clicking or complete rendering.

### 3. Replay before writing code

- Replay the request outside the browser with the same UA, referer and accept
  headers; use host-managed cookies only if the response requires them. Never extract session secrets into code or the conversation.
- If the bare replay returns 403/502 but an in-page `fetch` works, the endpoint
  depends on the site's WAF or session. Either keep the browser as the
  implementation, or use the documented host-managed credential flow.
  Do not copy session cookies/tokens into headers in source code.
- Replay twice and compare: confirm the stable identity (official ID, canonical
  URL, composite key) and what signals the end of pagination.

### 4. Blocked, geo-restricted or anti-bot pages

- Read the block page text and status first. `403`, `429`, a challenge page and
  a region notice are different problems with different answers.
- Before giving up, check editions and hosts: language subpaths (`/cn`, `/en`),
  other TLDs, sibling hosts (`m.`, `tool.`, `api.`, `news.`) and CDNs. Test each
  with the platform UA; a blocked HTML page does not imply the data API is
  blocked.
- Prefer an accessible equivalent over a proxy when the content and identity are
  the same. Point item links at the host that actually opens from the deployment
  network, and keep the canonical entry URL in the source record.
- Only require a proxy when no accessible equivalent exists and the operator can
  provide a working egress.
- Loaded JS often reveals unlinked hosts and paths. Search the bundles for
  `baseURL`, API prefixes, endpoint names, `sign` and `token`.

### 5. Signed or obfuscated APIs

- Extract the request from the browser and replay it before deciding anything.
- Replicate only stable, deterministic signing computed from public inputs;
  `ctx.crypto.digest` supports md5, sha1 and sha256.
- Do not hardcode expiring tokens, experiment IDs, policy IDs or per-session
  secrets.
- If the signature depends on private constants that change often, prefer an SSR
  page, a mirror or an unsigned endpoint; otherwise treat the source as
  browser-required and say so.

### 6. Example investigation: editions, SSR and pagination

A news page can fail on one edition while an official sibling host exposes the same content. Verify content identity and actual proxy egress before selecting the entry; a misconfigured proxy can repeat the original block. A hostname change alone does not establish equivalence or access permission.

An SSR page may expose its first list in HTML and its continuation cursor in data attributes. Trigger “load more”, inspect the real request and loaded script, and determine which fields come from the page and which are volatile. Never guess a page number or copy a stale timestamp merely because the first response worked. Compare repeated IDs and stop conditions.

A signed API can be reproducible yet costlier than stable SSR extraction. Choose from observed evidence, retaining only options actually implemented. Concrete provider endpoints/selectors and working implementations belong to live artifacts and their evidence, not a reusable protocol template in this reference.

### 7. Before implementing: field and risk checklist

- Identity: which field or URL is stable; how duplicates appear.
- Time: source field, timezone, missing year or relative wording.
- Fields: title, author, summary, body, category; which are real and which must
  stay absent.
- Pagination: parameter shape, page size, stop condition, incremental limits.
- Encoding: UTF-8 / GBK / other; pass `encoding` when needed.
- Session and risk: anonymous, cookie, login wall, WAF, region block.
- Failure semantics: which failures to classify, which to retry, which to skip.

## Choosing an implementation

One failing interface does not make the source unusable. When an existing
JSON/API, feed or page repeatedly fails, investigate another current official
entry or collection method before concluding that collection is blocked. For
example, if the API is refused but the website displays the requested content,
verify SSR/HTML or browser collection in the deployment environment. Do not
keep retrying a known failing route without new evidence. Verify the replacement
against the same channel, collection window, stable IDs and required fields,
including full content and pagination; a working page alone is not a verified
collector. Preserve the source ID and item identities when changing access
methods. If an alternative publisher is needed, record its actual provenance
and scope rather than silently presenting it as the original publisher.

Check current provider announcements when a once-working interface fails across
sources. A documented retirement or access-policy change explains a failure that
parser changes cannot fix. Record the effective date, affected interfaces and
supported successor, and confirm that the successor covers the requested use.
Check automated collection permission separately from whether a page renders.

The priority order below is a cost/stability judgment, not dogma:

- RSS/Atom: use `ctx.rss.read` directly.
- Public JSON/API: use `ctx.http.request` and check status and parse the response yourself.
- Static/SSR HTML: use `ctx.http.request` + `ctx.html.query`.
- Use `ctx.browser` only when:
  - Data is JS-rendered and the interface cannot be called directly
  - Clicking, scrolling, form filling, or logged-in paging is required
  - Request signatures/parameters can only be generated in the page context
  - The structure is complex and changes frequently, making API code costlier to maintain

A browser is not "simpler"; it is only "able to do what HTTP cannot".

## Browser collection essentials

### Compare Obscura and Google Chrome

Some sites treat Obscura differently in their risk controls. Browser incompatibility can also cause an initial navigation timeout, a page shell, a loading spinner, a missing login QR code, or a missing data request. For a bound source, make a bounded comparison with `sources_preview({ id, overrides: { browserProvider: "chrome" } })`. Keep the source code, URL, proxy route and account binding fixed. For anonymous research, repeat the same read-only navigation in a fresh platform session opened with `browser_session_open({ url, provider: "chrome" })`. Compare whether the initial document loads, then check the actual list, continuation and detail data in the configured collection window. Use `provider: "obscura"` to select Obscura explicitly. Chrome must be installed on the platform host.

If the bound preview verifies Google Chrome, save the choice on that source using `sources_update({ id, expectedUpdatedAt, patch: { browserProvider: "chrome" } })` and verify a formal run using the saved setting. For a new source include `browserProvider` in the preview and create inputs. The saved source setting applies to all its browser collection sessions, including calls with a provider in the collector code. For a browser-based login driver, `ctx.sdk.browser.open({ url, provider: "chrome" })` selects its browser independently. Run the actual login and collection checks on the chosen browsers. Continue to require the site's login, CAPTCHA and other human verification wherever presented.

- Use a stateful page; control flow with plain `if/for/try`.
- Use explicit wait conditions, never fixed sleeps; do not rely on `networkidle` when the page has long polling. A bounded polling loop (capture a response, check it, `ctx.sleep(2_000)`) is a condition, not a blind sleep.
- Every browser action is capped at **60 s** and the whole run at about **120 s**; split longer waits into bounded attempts.
- When XHR response bodies are needed, use `capture` at `open` time, never capture everything. `limit` is 1–20, each body is at most 256 KiB and the session total is 2 MiB; keep a DOM fallback for large or missed responses.
- Virtualized timelines can render 20 s+ after `domcontentloaded`, and a viewport change can switch the first screen between HTML hydration and a data request. Verify whether the real data request fires before choosing a wait strategy.
- A logged-in account can auto-translate page text; DOM text is then not the source text. Prefer the data response, or switch posts back to the original before extracting.
- `page.extract` serializes the whole DOM through the host; on large pages read only the needed fields with `page.evaluate`.
- Detect a login wall explicitly and return `SOURCE_AUTH_REQUIRED`; never return `[]` for a logged-out page.
- Test from the deployment browser, with the source's configured route and credential binding. A signed-in desktop browser has its own session. Check a detail page and the first continuation when the collection window extends past the first page. A preview that shows posts before a login wall is partial coverage, even if the first page looks normal.
- Extract only the necessary fields; disable images/fonts when possible.
- Record page count, item count and the stop reason.
- Close the page; the engine also cleans up.

## HTTP collection essentials

- Check `response.status`; 4xx/5xx may still carry an error JSON body.
- Be explicit about charset; pass `encoding` for GBK pages.
- Pass Referer/custom headers directly when needed; do not assume a browser UA.
- Pagination/increment is decided by code with `ctx.history`; do not rely on engine cursors.
- Use a stable `externalId`; when there is no ID, derive it from a stable URL or business fields.

## Verification

- Run a real collection preview with `sources_preview` (the local-script flow is in the add-source Skill).
- Check that fields come from the source, not from model completion.
- Verify identity stability and no duplicate insertions across repeat runs.
- Record known skip conditions: pagination budget, login walls, rate limits, time windows.
- Save according to the user's goal only after verification; when evidence is insufficient, state what remains unverified.

## Bounded failed-channel investigation

Background discovery defers a channel after three execution/native-content verification failures in the same pass. `RESEARCH_CANDIDATE_DEFERRED` applies to both preview and ready verification; changing draft code cannot reset it. The draft and observed failure remain available, and a later pass starts with a fresh allowance. Investigate another channel rather than changing the URL merely to evade deferral. Compiler corrections and temporary execution admission waits do not consume this allowance. An explicit rate limit still stops its whole origin immediately under the separate rule. This is neither a permanent source pause nor an operator authorization prerequisite; ordinary polling and interactive repair retain their own execution semantics.


### Repairing a newly created draft within a pass

A collector may pass preview and still fail formal collection or a subsequent native-content sample. During that same active discovery pass, the host permits corrected drafts only for source IDs it actually created in the pass, while they remain disabled and unintegrated. Preview and save the correction under the original channel; verification updates the same source through normal validation, then repeats collection and native checks. This does not consume another new-source slot or reset channel failure/rate limits. Keep stable external IDs and explicitly refresh faulty persisted samples; old data/history is retained. Existing sources, sources retained from earlier passes and integrated sources remain outside this authoring permission and use the ordinary source repair workflow. A successful correction does not erase the earlier failed attempt from run evidence.

Background discovery may recover once per pass when a model returns no text/tool calls and explicitly reports an output limit. Recovery retains tool restrictions, saved evidence and the complete collector checkpoint, with the original request output bound and pass deadline. It is not a verified finding, another write allowance or an unbounded retry; repeated empty replies use bounded closeout. Other completion reasons retain their existing handling.
