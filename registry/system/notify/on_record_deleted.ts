import type { EventEnvelope, AppContext } from '@omniweaver/sdk';

export default async function onNotifyRecordDeleted(ctx: AppContext) {
  const raw = ctx.input && typeof ctx.input === 'object' && !Array.isArray(ctx.input)
    ? (ctx.input as { event?: EventEnvelope<{ recordKey?: string }> })
    : null;
  const key = raw?.event?.data?.recordKey;
  if (typeof key === 'string' && key) {
    await ctx.secrets.delete(`notify_ch_${key}`).catch(() => {});
    return { cleanedSecret: `notify_ch_${key}` };
  }
  return { skipped: true };
}
