# Business Data Pipeline Authoring Guide

## 1. Goal & Scope
Design, inspect, toggle, dry-run, execute, and customize multi-stage event/cron/chained pipelines in `pipeline`.

## 2. Core Actions
- `pipeline.list` / `pipeline.get`: Inspect pipelines, triggers, nodes, and source policies.
- `pipeline.save` / `pipeline.pipeline_toggle` / `pipeline.delete_pipeline`: Create, configure, toggle, or delete a pipeline.
- `pipeline.node_save` / `pipeline.node_reorder` / `pipeline.node_toggle` / `pipeline.node_delete`: Manage individual processing nodes inside a pipeline.
- `pipeline.dry_run` / `pipeline.run`: Safely simulate a pipeline run or execute it live.
- `pipeline.runs_list` / `pipeline.run_get` / `pipeline.lanes_status`: Monitor execution history, node traces, and concurrency lanes.
- `pipeline.source_policy_get` / `pipeline.source_policy_set`: Control per-source inclusion/override rules.

## 3. Trigger & Subscription Contract
- Use `subscription: { app, type, record, origin }` (use **`app`**, never legacy `module`).
- For chaining one pipeline after another, set `triggerKind: "pipeline"` and `upstreamPipelineId`—never subscribe to `pipeline.*` or `*` directly in an event subscription.
- Use `triggerKind: "cron"` with `cronSeconds >= 60` for scheduled runs.

## 4. Safety & Negative Boundaries
- Always run `pipeline.dry_run` before enabling or running a newly modified pipeline on live data.
- Never drop existing node state or delete pipelines without explicit user confirmation.

## 5. Failure Handling & Recovery
- If a run stalls or errors, call `pipeline.run_get` and `pipeline.lanes_status` to locate the exact failing node and error message.
