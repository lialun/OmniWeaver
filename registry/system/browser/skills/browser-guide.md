# Browser Fetching & Anti-Bot Diagnosis

## 1. Goal & Scope
Fetch rendered web pages, sniff XHR/API JSON responses, discover RSS/Atom feeds, and compare headless browser engines (`obscura`, `chrome`, `cdp`) safely without wasting context tokens.

## 2. Engine Tiers & Selection
- **HTTP-only (no browser)**: Always try plain HTTP first inside adapters; fastest and lowest cost.
- **`obscura`**: Stealth/lightweight headless engine for basic JS rendering and mild bot checks.
- **`chrome`**: Full Chromium rendering for SPAs, complex hydration, and network interception.
- **`cdp`**: External CDP browser endpoint (when configured) for persistent remote sessions.
- Call `browser.status` first to confirm which engines are actually installed/connected.

## 3. Core Workflow
1. Call `browser.fetch_page` with `provider: "auto"` or a specific engine to inspect HTTP status, body text length, `antiBotSuspected`, captured `networkRequests`, and discovered `feeds`.
2. When comparing engines after a 403/JS-challenge failure, call `browser.test_engines` with `screenshot: false` (the default) so you receive compact status metrics instead of ~300 KB base64 PNG payloads.
3. Only pass `screenshot: true` when a human UI explicitly needs visual inspection.
4. Persist the winning engine explicitly via `browser_provider` on the data source or adapter—never leave failing sources guessing.

## 4. Safety & Negative Boundaries
- Do NOT attempt to solve, click through, or bypass CAPTCHAs, Cloudflare Turnstile challenges, or login walls.
- Do NOT enable `allowPrivateNetwork` unless an operator explicitly configured an internal target.
- Do NOT pass `screenshot: true` in autonomous AI/MCP loops.

## 5. Failure Handling & Recovery
- If all engines return `antiBotSuspected: true`, check whether the target requires a logged-in account cookie (`accounts.list_connections`) or proxy routing (`useProxy: true`).
- If an engine binary is missing, report it plainly instead of retrying the same unavailable provider.
