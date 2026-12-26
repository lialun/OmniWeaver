# Notification Channels & Routing Guide

## 1. Goal & Scope
Configure outbound notification channels, test delivery, route alerts by consumer, and inspect delivery logs via `notify`.

## 2. Core Actions
- `notify.channels_list` / `notify.channels_get`: List configured notification channels and metadata (secrets are masked).
- `notify.channels_save` / `notify.channels_delete`: Create, update, or remove a channel.
- `notify.test_channel`: Send a diagnostic test message to verify webhook/credentials.
- `notify.send`: Dispatch a notification to a channel or configured route.
- `notify.list_routes` / `notify.save_route`: Bind business consumers/pipelines to default delivery channels.
- `notify.deliveries_list`: Inspect recent delivery statuses and failure details.

## 3. Recommended Workflow
1. Read `notify.channels_list` and `notify.list_routes` before creating duplicate channels.
2. After saving or editing a channel, run `notify.test_channel` to confirm end-to-end delivery.
3. Keep alert messages concise, actionable, and localized to the platform's active locale.

## 4. Safety & Negative Boundaries
- Never include raw API keys, cookies, or full stack traces containing secrets in outbound messages.
- Do NOT delete active channels still referenced by routes without user confirmation.

## 5. Failure Handling & Recovery
- On delivery failures, inspect `notify.deliveries_list` for the exact HTTP status or upstream error code and adjust credentials/webhook URLs before retrying.
