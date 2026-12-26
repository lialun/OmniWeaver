import type { EventEnvelope, AppContext } from '@omniweaver/sdk';

export default async function onDatasetRecordDeleted(ctx: AppContext) {
  const raw = ctx.input && typeof ctx.input === 'object' && !Array.isArray(ctx.input)
    ? (ctx.input as { event?: EventEnvelope<{ recordKey?: string }> })
    : null;
  const key = raw?.event?.data?.recordKey;
  if (typeof key === 'string' && /^[a-z][a-z0-9_]{0,50}$/.test(key)) {
    await ctx.db.dropOwnedTable(`ds_${key}`).catch(() => {});
    return { dropped: `ds_${key}` };
  }
  return { skipped: true };
}
