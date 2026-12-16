import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import { usageQuery } from '../usage.ts';
import type { PlatformServices, ToolAdder } from './index.ts';

export function registerUsageTools(options: PlatformServices, add: ToolAdder) {
  for (const [name, title, method] of [
    ['ai_usage_summary', 'Summarize AI usage', 'summary'],
    ['ai_usage_calls', 'List AI model requests', 'list'],
  ] as const)
    add(
      name,
      title,
      'Read the physical model-request ledger. Compare full token, cache, retry and failure metrics by module, scene, model, operation, task, node or source; node grouping requires taskId. Named task/node groups prefer run snapshots. Summary separates successful-response metering coverage and usage gaps from unmetered failed, rate-limited, interrupted and running calls, and includes model choices and hourly/daily trends. Filter calls by complete/partial/missing usage, confirmed cache hit/miss/unreported, extra calls, and business associations. Null token fields mean unreported, not zero. Only platform-managed calls since instrumentation are covered; no prompt text, secrets or billing estimates. Time range is at most 366 days; defaults to the last 7 days.',
      usageQuery,
      {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      },
      'read',
      {
        reason:
          'Read-only usage diagnostics; the schema and description define metric scope and missing-data semantics.',
      },
      async (input) => {
        if (!options.aiUsage) throw new CollectionError('AI_USAGE_UNAVAILABLE');
        return options.aiUsage[method](input);
      },
      z.looseObject({}),
    );
}
