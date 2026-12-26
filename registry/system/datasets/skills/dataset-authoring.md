# Structured Datasets Guide

## 1. Goal & Scope
Create, evolve, query, aggregate, and export structured tabular datasets stored natively in PostgreSQL via `datasets`.

## 2. Core Actions
- `datasets.list` / `datasets.get`: Discover existing datasets and inspect exact column schemas before writing queries.
- `datasets.create` / `datasets.alter`: Define typed columns, primary keys, and retention policies.
- `datasets.insert` / `datasets.upsert` / `datasets.remove`: Mutate dataset rows safely.
- `datasets.query` / `datasets.aggregate` / `datasets.export_data`: Filter, summarize, and export dataset rows.
- `datasets.cleanup_expired`: Remove rows past configured retention windows.
- `datasets.delete_dataset`: Permanently drop a dataset after explicit user confirmation.

## 3. Recommended Workflow
1. Always call `datasets.list` or `datasets.get` first to reuse existing datasets and match exact column names/types.
2. Prefer `upsert` with a deterministic natural key over blind `insert` for idempotent pipelines.
3. Bound query limits explicitly when inspecting large tables.

## 4. Safety & Negative Boundaries
- Do NOT call `datasets.delete_dataset` or destructive `alter` operations without explicit user confirmation.
- Never store raw secrets, API keys, or unredacted cookies in dataset rows.

## 5. Failure Handling & Recovery
- On schema/type errors, re-read `datasets.get` and coerce input fields cleanly before retrying.
- If retention cleanup fails, check whether the dataset declares a valid timestamp column.
