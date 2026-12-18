# PostgreSQL Database Modeling, Quality and Index Governance (`app_data`)

All business data in OmniWeaver lives in **native PostgreSQL tables inside the isolated `app_data` schema**. Platform metadata (`app_settings`, `platform_secrets`, `platform_modules`) stays in `public` and is strictly unreachable from business SQL.

Every model or operator authoring tables MUST follow this workflow so different models produce consistent, high-quality schemas.

## 1. Always read rules and inspect existing tables first

1. Call `db_guide` to confirm current naming rules, allowed PostgreSQL types, and auto-injected audit columns.
2. Call `db_tables` (with optional `query`) to inspect every existing table's business comment, columns, column comments, primary key, and indexes.

## 2. Same-model reuse vs. splitting tables

- **Reuse an existing table** when the core business entity is the same:
  - Differentiate channels/sources/markets via an explicit typed column (e.g. `market text`, `source_key text`) instead of creating `stock_quotes_a`, `stock_quotes_us`, `stock_quotes_hk`.
  - If a few new optional attributes are needed, use `db_table_alter` to append commented columns rather than duplicating the table.
- **Split into a separate table** when:
  - Core entities have distinct identities or lifecycles (for example `stock_quotes` snapshot vs. `stock_daily_kline` time series vs. `collection_runs` telemetry).
  - Read/write patterns or retention lifetimes differ sharply.

## 3. Mandatory table quality standards (host-enforced)

`db_table_create` rejects non-compliant definitions at the host boundary:

- **Naming**: Table and column names MUST be lowercase `snake_case` (`/^[a-z][a-z0-9_]{0,62}$/`) and cannot be SQL reserved words.
- **Mandatory comments**: Every table MUST have a clear business `comment`, and every column MUST have a `comment` explaining its meaning, unit, or enum values.
- **Explicit primary key**: Every table MUST declare a `primaryKey` (single or composite natural key for idempotent upserts).
- **Standard audit columns**: The host automatically ensures `created_at timestamptz NOT NULL DEFAULT clock_timestamp()` and `updated_at timestamptz NOT NULL DEFAULT clock_timestamp()` on every table.
- **No JSONB dump anti-pattern**: Never collapse a table into a single `data jsonb` column. All queried, filtered, sorted, joined, or aggregated attributes must be explicit typed columns (`text`, `numeric(p,s)`, `bigint`, `timestamptz`, `date`, `boolean`, etc.). Use `jsonb` only for genuinely unstructured auxiliary metadata.

## 4. Index design and continuous query performance tuning

- **Initial indexes**: When calling `db_table_create`, declare indexes for known high-frequency `WHERE` filters, `ORDER BY` sort keys, and natural unique business keys.
- **Verify queries with `db_explain`**: Whenever you add a new query pattern (such as a dashboard filter, time-range scan, or join), run `db_explain` with representative parameters.
- **Eliminate sequential scans**: If `db_explain` flags `Seq Scan` on a growing table, call `db_index_create` to add a targeted B-Tree (or GIN for `jsonb`/`text[]`) index following the host's standardized naming (`idx_<table>_<cols>` / `uq_<table>_<cols>`).
- **Safe parameterized SQL**: Always pass user/runtime values through `$1, $2` parameters in `db_query` and `db_exec`. Never interpolate raw strings into SQL.
