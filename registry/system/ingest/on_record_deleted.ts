import type { EventEnvelope, AppContext } from '@omniweaver/sdk';
import { cleanupSourceArtifacts } from './index.ts';

export default async function onIngestRecordDeleted(ctx: AppContext) {
  const raw = ctx.input && typeof ctx.input === 'object' && !Array.isArray(ctx.input)
    ? (ctx.input as { event?: EventEnvelope<{ recordType?: string; recordKey?: string }> })
    : null;
  const recordType = raw?.event?.data?.recordType;
  const recordKey = raw?.event?.data?.recordKey;
  if (recordType === 'source' && typeof recordKey === 'string' && recordKey.trim()) {
    await cleanupSourceArtifacts(ctx, recordKey.trim());
    await ctx.events.publish('ingest.source.deleted', { sourceId: recordKey.trim() }).catch(() => {});
    return { cleanedSource: recordKey.trim() };
  }
  return { skipped: true };
}
