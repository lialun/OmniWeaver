# Multilingual Content Enrichment Guide

## 1. Goal & Scope
Perform unified, single-pass translation, event-aware summarization, entity extraction, and topic tagging for ingested items via `op_enrich` (replacing legacy separate summarize/translate apps).

## 2. Core Actions
- `op_enrich.enrich`: Run cache-aware translation, summary, and tag extraction for a single document into `targetLang` (defaults to the platform's active BCP-47 locale).
- `op_enrich.detect_language`: Zero-Token local language detection returning ISO code and confidence.

## 3. Recommended Workflow
1. Always rely on `op_enrich.enrich` instead of separate LLM calls for translation + summary + tags—it merges unfulfilled tasks into a single JSON request and caches by content hash.
2. Check `targetLang`: omit it to follow the platform's active locale (`ctx.locale`), or pass an explicit BCP-47 code (e.g. `en`, `zh-CN`, `ja`).
3. Use `dryRun: true` when previewing enrichment output inside tests or pipelines.

## 4. Safety & Cost Boundaries
- Content already in the target language returns empty translation fields (`sameLanguage: true`) to avoid wasting output tokens.
- Never fabricate a source summary when the input omits `summary`.
- Code blocks, URLs, product IDs, and numeric anchors must remain verbatim.

## 5. Failure Handling & Recovery
- If no Fast model is configured in **Settings → AI Models**, `op_enrich` degrades gracefully without crashing ingestion pipelines.
- On invalid JSON responses or transient HTTP failures, verify model quota/latency in **Settings → Usage**.
