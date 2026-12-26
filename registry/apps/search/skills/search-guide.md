# Unified Web Search & Content Extraction Guide

## 1. Trigger & Anti-Trigger
- **Use this skill when**: Searching the live web or news (`search.query`), gathering candidate URLs for topic research, verifying facts across external publishers, or polling search results as a feed.
- **Do NOT use for**: Fetching or inspecting a single known URL directly (use `browser.fetch_page` instead), or modifying search provider configurations/drivers (read `search/provider-authoring` instead).

## 2. Decision Table

| Scenario | Recommended Parameters | Why |
| --- | --- | --- |
| Fast URL discovery / `ingest` polling / domain scouting | `includeContent: false`, `limit: 10` | Returns ranked titles, canonical URLs, and snippets in <1s with zero landing-page scraping overhead. |
| AI deep Q&A / fact verification / technical research | `includeContent: true`, `extractTopN: 3` | Attaches up to 2,000 chars of clean article text per top hit (via native AI search APIs or local Readability, consuming 0 LLM tokens). |
| Breaking news or recent releases | `topic: "news"`, `timeRange: "day"` or `"week"` | Restricts results to recent publications and suppresses stale evergreen pages. |
| Debugging or targeting a specific ecosystem | `provider: "google"` or `"baidu"` | Bypasses automatic priority failover to query one exact engine (e.g. `baidu` for domestic Chinese announcements). |
| Checking remaining credits on external APIs | `search.quotas_get({})` | Queries live credit/search balances across configured Vault key pools (`tavily`, `firecrawl`, `serpapi`, and cached `brave` headers). |

## 3. Minimal Copy-Pasteable Call Examples

```json
{
  "actionId": "search.query",
  "input": {
    "query": "Qwen3-Embedding benchmark site:huggingface.co OR site:arxiv.org",
    "timeRange": "month",
    "limit": 5,
    "includeContent": true,
    "extractTopN": 3
  }
}
```

## 4. Top Anti-Patterns
- **Never set `includeContent: true` for recurring feed polling**: `ingest` sources deduplicate URLs in `list` first and run full-page `enrich` only on genuinely new URLs; requesting `includeContent: true` during `list` re-scrapes already-stored articles on every poll.
- **Never pass `fresh: true` in tight loops**: Keep the default 15-minute in-memory TTL cache enabled to protect built-in browser engines (`google`, `baidu`) from IP rate limits and preserve external monthly free API credits.
- **Never hardcode a single `provider` in general workflows**: Leave `provider` omitted so `search.query` automatically fails over across healthy enabled providers whenever one engine enters cooldown.

## 5. Mandatory Verification
- Inspect `providerUsed` and `fallbackTrace` in the `search.query` response when troubleshooting empty or unexpected results.
- External API providers support encrypted multi-key Vault pools (`exhaust_first` sequential failover or `round_robin` load balancing); call `search.quotas_get({})` or `search.providers_get({})` to inspect per-key cooldowns, remaining quotas, `lastError`, and `cooldownUntil` before retrying.
