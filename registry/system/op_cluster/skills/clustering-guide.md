# Cross-Lingual Event Clustering Guide

## 1. Goal & Scope
Assign ingested items to canonical real-world event clusters using multilingual embeddings, MinHash deduplication, digest isolation, and optional grey-zone structural verification via `op_cluster`.

## 2. Core Actions
- `op_cluster.assign`: Assign an incoming item to an existing or new cluster under the chosen `scope`, `windowHours`, and `strictness` (`strict_dedup`, `balanced`, `broad_topic`).
- `op_cluster.list_clusters`: Browse recent canonical clusters for a scope.
- `op_cluster.get_cluster`: Inspect members, canonical summary, and related clusters for one cluster ID.

## 3. Recommended Workflow
1. Always pass `docKind` (from `op_enrich`) when available so multi-event digests are isolated rather than merged across unrelated single events.
2. Check embedding calibration status via `agent.embedding_info` if clustering quality drifts after switching embedding models.
3. Prefer `strictness: "balanced"` for news topics; use `strict_dedup` for wire deduplication.

## 4. Safety & Accuracy Boundaries
- Never merge multi-story roundups or daily briefs into a single-event cluster.
- When no embedding model is deployed, `op_cluster` falls back to lexical/entity matching—communicate lower recall clearly.

## 5. Failure Handling & Recovery
- If clustering reports missing embedding service, instruct the operator to start the built-in embedding container or add an external OpenAI-compatible embedding service in **Settings → AI Models**.
