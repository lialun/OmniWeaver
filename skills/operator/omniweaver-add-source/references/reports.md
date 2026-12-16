# External-report source operation

Use this path for externally pushed events. Read the report tool schemas and live `ReportContext` contract first, and apply overview `references/source-standard.md`'s "Evidence and verification" workflow. This reference supplies the report-specific operations for that shared workflow.

1. Inspect `report_endpoints_list/get` and attached sources. Reuse an endpoint when the incoming protocol and parsing contract match; create a new endpoint with a readable name and description otherwise. Editing a shared parser changes every attached source.
2. For a new endpoint, start with `enabled: false`. Write the handler using the contract below and save through `report_endpoints_save`. Map faithful content and archive required media using bounded `ctx.assets.download`.
3. For event delivery, create or update a `type=report` source with its name, description, `report.endpointId` and optional `report.filterCode`. Represent each requested subscription as a source; a filter selects its scope using verified normalized business fields. An absent filter accepts all endpoint items. No URL, collector code or polling interval is needed.
4. Before replacing an existing parser, test the candidate on a separate disabled staging endpoint: the sample tool accepts a saved endpoint ID, not arbitrary candidate code. Keep the original endpoint ID, bindings and authentication mode. Include the original endpoint’s `revision` as `expectedRevision` when saving the tested change. Run `report_endpoints_sample` on the representative inputs established by the shared workflow and check the mapping and all affected source predicates before updating the original parser. Remove only the unbound staging endpoint created for this test. For a new endpoint, enable it after sample verification and any required source setup. Sampling executes the saved parser and can download temporary assets; it does not save deliveries/items or prove formal persistence.
5. Provide the reachable `/report/{id}` URL. Use `mode: dynamic` for custom methods or synchronous responses and `mode: async` for POST/202 delivery. Use the user's actual deployment/LAN address, not an assumed sender-visible localhost. New endpoints default to `authMode=none` for trusted-LAN use. Preserve an existing auth mode on ordinary updates; protected secrets belong in the workbench, never chat/code.
6. Verify the sender-facing status, headers and body with a real request. For event delivery, inspect its receipt with `report_receipts_list`, then the affected sources' persisted items. `parsed_count` measures normalized output, successful delivery targets measure completed source processing, and `deliveries[].itemCount` measures per-source writes, including updates. A completed delivery may write zero items; historical unrecorded counts are unknown. Reconcile these observations and complete the shared workflow's persistence/consumption checks. Without a real event, mark formal delivery unverified rather than substituting a sample result.

Do not poll a report source. For requested historical recovery, inspect affected bindings and the retained input's current access requirements first. `report_receipts_reprocess` creates a new receipt using the current endpoint parser and currently enabled source filters, retaining the original evidence; existing source/externalId records update without duplicates. `report_receipts_retry` only retries failed work with its saved parser/filter snapshots, skipping completed targets and targets now bound to a different endpoint. Neither parser nor filter edits repair historical items automatically. Verify recovered records and required resources through the same acceptance workflow. Delete an endpoint only when the user requests it and its source bindings/pending receipts permit deletion; removing one source does not authorize deleting a shared endpoint.

`REPORT_BACKLOG_FULL` means the platform's shared active receipt budget is full, including work from other endpoints. Let existing delivery progress before retrying new intake or reactivating an exhausted failure; do not delete evidence or create another endpoint to bypass it. A retry already occupying an active slot, a retained idempotent replay, and a dynamic response with no delivery items do not consume another slot. Recovery does not reset successful deliveries or manufacture new capacity.

## Write the handler

Use a default export with type-only imports from `@omniweaver/report-sdk`. A handler can be synchronous or async. Select `mode: "dynamic"` for a synchronous HTTP response, a verification handshake or a method other than POST. Use `mode: "async"` for POST intake that returns 202 after saving the receipt and runs the parser in the background.

### Read the request

- `ctx.request.method` is the HTTP method. `queryString` is the original query string without `?`. Use `new URLSearchParams(request.queryString)` for decoded parameters and `getAll(name)` for repeated fields. Retain the original string when its exact spelling matters.
- `ctx.body` is decoded JSON for `application/json`, `+json` media types and requests without a Content-Type. Other UTF-8 media types produce text. In dynamic mode malformed JSON also reaches the handler as text, so check the input shape before mapping it.
- `request.rawText` preserves the original UTF-8 text, including whitespace and numeric spelling. Use it with a lossless parser when large numeric IDs matter. For binary or encoded input, dynamic mode supplies `request.bodyBase64` and any declared `request.contentEncoding`. Decode with `Buffer.from(value, 'base64')` and handle the sender’s encoding in the sandbox. Empty and binary bodies give `ctx.body = null`. Intake allows up to 256 KiB.
- `request.contentType` retains the declared media type, including parameters, or is null if absent. `request.headers` contains only configured non-credential names, lowercased. Set `parserHeaders` when saving the endpoint, for example `["ce-type"]`. The endpoint accepts at most eight configured names and 1024 bytes per selected header value. Authentication remains host-managed for all accepted methods.
- `ctx.request` is optional. Older receipts and samples sent as decoded `body` can lack request metadata. Use a raw `request` sample for a method- or header-dependent handler.
- Report resource capabilities are bounded `ctx.assets.download` and `ctx.assets.put({base64, contentType})`; put archives inline/generated bytes (at most 1 MiB per call) under the same asset quota without a network request. Keep credentials out of code, samples and logs. If access to required media needs an unavailable capability, report the gap rather than dropping the media.

### Return the reply and items

In dynamic mode, return a `ReportResult` with `response`, `items`, or both. Returning a plain `CollectedItem[]` also works. An omitted response uses the standard 202 receipt acknowledgement. An omitted or empty `items` array produces no source delivery. Use a response-only result to answer a handshake or reject invalid input. A non-empty item array is saved before the HTTP response and delivered in the background, even when the response status is an error.

- `response.status` defaults to 200. Supply a final HTTP status from 200 to 599. Omit the body for 204, 205 and 304. HEAD never sends a body.
- `response.headers` is a string-to-string object. Set `content-type` for the protocol. If omitted, the gateway uses plain UTF-8 text. Header names are case-insensitive. Use at most 16 distinct headers, with values up to 1024 characters and no line breaks. The host controls message framing, caching and browser isolation. It also rejects cookie and internal proxy redirect headers. For a normal HTTP redirect, return a 3xx status with `location`.
- Use `response.body` for text, including JSON serialized with `JSON.stringify(value)` and `content-type: application/json`. Use `response.bodyBase64` for canonical Base64 binary content. Supply only one body field and keep the decoded body within 256 KiB.
- The dynamic sandbox execution budget is five seconds. A failed handler or invalid response produces a gateway error. Return an explicit 4xx response for an expected input rejection.
- If the sender supports `Idempotency-Key`, reuse the same key for a retry of the same request. The endpoint replays the saved response or receipt acknowledgement while the receipt is retained. Reusing a key with different input returns 409.

A source filter is a separate default export that receives one normalized item and returns a boolean. Use it to select a subscription. Keep request parsing, response generation and normalization in the endpoint handler. Use stable sender identifiers as `externalId`.

### Generic example

This endpoint answers a GET challenge with plain text and accepts a JSON event with a string ID over PUT. It uses no provider-specific conventions.

```ts
import type { ReportContext, ReportResult } from '@omniweaver/report-sdk';

export default function handle({ request, body }: ReportContext): ReportResult {
  if (request?.method === 'GET') {
    const challenge = new URLSearchParams(request.queryString).get('challenge');
    return {
      response: challenge === null
        ? { status: 400, body: 'Missing challenge' }
        : { status: 200, body: challenge },
    };
  }
  if (request?.method === 'PUT' && body && typeof body === 'object' &&
      !Array.isArray(body) && typeof body.id === 'string') {
    return {
      items: [{ externalId: body.id, content: JSON.stringify(body) }],
      response: { status: 204 },
    };
  }
  return { response: { status: 400, body: 'Invalid request' } };
}
```

After saving this handler with `mode: "dynamic"`, call `report_endpoints_sample` using the returned endpoint ID in place of `ENDPOINT_ID`. The tool expects either `request` or `body`.

```json
{"id":"ENDPOINT_ID","request":{"method":"GET","queryString":"challenge=a%2Bb"}}
```

Expect status 200, body `a+b` and zero items. Then sample an event.

```json
{"id":"ENDPOINT_ID","request":{"method":"PUT","contentType":"application/json","rawText":"{\"id\":\"event-1\"}"}}
```

Expect 204 and one item with `externalId: "event-1"`. Repeat with an absent challenge and an invalid event to inspect the 400 branches. For a binary sample, use `bodyBase64` in place of `rawText`. Include expected selected request headers in `request.headers`. Samples validate the saved code and response shape. Real requests are needed to verify endpoint authentication, wire behavior, retry semantics and persisted deliveries.

For every edit and deletion pass the reviewed endpoint revision as expectedRevision. Never refresh only the revision to retry an old operation. An endpoint may serve multiple sources. Inspect each binding and the current authentication mode again after a conflict.

For owner requests about retry timing, inspect the report application's installed policies. Follow the automation decision guidance in omniweaver-overview/references/business-services.md for report-retry. Preserve the original receipt and successful deliveries. Do not submit new reports to test a timing change.
