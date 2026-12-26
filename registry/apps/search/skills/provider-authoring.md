# Search Engine Driver Authoring & Self-Healing Guide

## 1. Trigger & Anti-Trigger
- **Use this skill when**: Configuring or patching a search provider via `search.providers_save`, adding a new external search API record, or diagnosing and repairing a failing built-in search engine (`google`, `baidu`, `bing`, `duckduckgo`).
- **Do NOT use for**: Ordinary search queries (`search.query`) or repairing `ingest` data collection sources (`repair/self-healing-guide`).

## 2. Decision Table (Diagnosis & Driver Design)

| Symptom / Failure Mode | Root Cause | Exact Remediation |
| --- | --- | --- |
| Browser launch error (`BROWSER_UNAVAILABLE`, `Executable doesn't exist`, `CDP_UNREACHABLE`, or timeout launching bound browser) | Bound `browserProvider` (`chrome` / `obscura` / `cdp`) is unavailable or unhealthy on this host | Call `browser.list_providers({})` to inspect installed/healthy browser engines; test switching `browserProvider` (e.g. `"chrome"` ↔ `"obscura"`, or `""` for HTTP if supported) via `search.test_provider({ providerId, browserProvider })`, and persist the working engine via `search.providers_save({ providerId, browserProvider })`. |
| Built-in HTTP driver returns HTTP 200 with 0 results (`DOM_SELECTOR_EMPTY`) | SERP HTML structure changed or JS hydration is required | Check available engines via `browser.list_providers({})`, inspect live DOM with `browser.fetch_page({ provider: "chrome" \| "obscura", url, includeHtml: true })`, and either update selectors or switch `browserProvider` to a working browser engine (`"chrome"` or `"obscura"`). |
| Google / Baidu / Bing / DuckDuckGo returns `/sorry/index`, `wappass.baidu.com`, or anti-bot gate | Direct HTTP TLS fingerprint rejected, exit IP rate-limited, or CAPTCHA gate triggered | **NEVER attempt to solve, click through, or bypass CAPTCHAs.** First check `browser.list_providers({})` and test whether switching `browserProvider` (e.g. Direct HTTP → `"chrome"` or `"obscura"`) or `useProxy` in `search.test_provider` cleanly avoids TLS blocks; if a live CAPTCHA still blocks all available engines, leave `SEARCH_CHALLENGE` intact so priority failover routes to the next engine and report clearly to the user. |
| Baidu / Bing / DuckDuckGo returns redirect wrapper URLs (`baidu.com/link`, `bing.com/ck/a`, `uddg=`) | Engine wraps organic outbound links | Resolve to canonical destination URLs inside `search()` (`mu` attribute or `Location` header for Baidu, Base64 `u=a1...` decode for Bing, `uddg` param for DDG) so downstream deduplication works. |
| External `kind: "api"` provider fails with 401 / 402 / 403 | Invalid Vault API key or exhausted monthly free quota | Do **NOT** rewrite driver code; keep `code` intact and report clearly to the user to update the API key or wait for quota reset. |

## 3. Minimal Copy-Pasteable Driver Template

Every `search_providers.code` script MUST export `describe()` and `search(ctx, input)`:

```ts
import type { AppContext } from '@omniweaver/sdk';
import { fetchWithProxy } from '@omniweaver/apps/ingest_sdk';

export function describe() {
  return {
    badge: { en: 'Monthly Free Quota', 'zh-CN': 'Localized badge' },
    quotaHint: { en: '1,000 free credits/mo', 'zh-CN': 'Localized quota hint' },
    requiresApiKey: true,
    supportsNativeContent: true,
    supportsQuotaCheck: false, // Set true only if exporting checkQuota(ctx, { useProxy, apiKey, config })
    capabilities: { browser: 'none' },
    settingsSchema: [],
  };
}

export async function search(
  ctx: AppContext,
  input: {
    query: string;
    topic: 'general' | 'news';
    timeRange: 'any' | 'day' | 'week' | 'month' | 'year';
    limit: number;
    includeContent: boolean;
    useProxy: boolean;
    browserProvider: string | null;
    apiKey: string | null;
    config: Record<string, unknown>;
  },
) {
  if (!input.apiKey) throw new Error('API_KEY_MISSING: Configure API key in Search settings.');
  const resp = await fetchWithProxy(
    ctx,
    'https://api.example.com/search',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify({ query: input.query, max_results: input.limit, include_raw_content: input.includeContent }),
    },
    input.useProxy,
    1,
  );
  if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = (await resp.json()) as { results?: Array<Record<string, unknown>> };
  return {
    results: (data.results ?? []).map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.content ?? r.snippet ?? ''),
      publishedAt: typeof r.published_date === 'string' ? r.published_date : null,
      content: input.includeContent && typeof r.raw_content === 'string' ? r.raw_content.slice(0, 2500) : null,
    })),
  };
}
```

## 4. Top Anti-Patterns
- **Never attempt to click, solve, or bypass CAPTCHA / Turnstile / `/sorry/` pages**: Throw a clear `SEARCH_CHALLENGE` error immediately so priority failover handles the query via the next healthy engine.
- **Never store plaintext API keys in `config_json` or `code`**: Always pass secrets via `search.providers_save({ providerId, apiKey })` (or `apiKeys: [...]` + `keyStrategy: "exhaust_first" | "round_robin"` for multi-key pools) so they live encrypted in Vault (`search_key_<providerId>`).
- **Never save unverified driver code**: Saving broken TypeScript or empty-result selectors disrupts live search routing.

## 5. Mandatory Verification & Closing Summary
1. Inspect current configuration, bound `browser_provider`, driver code, and latest failure via `search.providers_get({ providerId })`, and inspect available browser engines via `browser.list_providers({})`.
2. Test every candidate fix (whether a `browserProvider` switch, `useProxy` toggle, or `candidateCode` patch) in memory first via `search.test_provider({ providerId, query: "OpenAI", candidateCode, useProxy, browserProvider })` and confirm `validCount > 0` with real external URLs (no internal search-engine navigation links).
3. Only after `search.test_provider` passes, persist via `search.providers_save({ providerId, browserProvider, useProxy, code, ... })`.
4. Conclude repair sessions with a concise summary in the user's active locale covering: (1) Outcome, (2) Root Cause, (3) Applied Changes (e.g. switched `browserProvider` or updated SERP selectors), and (4) Recommended User Action (if IP/CAPTCHA or API key related).
