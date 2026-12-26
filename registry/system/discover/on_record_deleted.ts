import type { EventEnvelope, AppContext } from '@omniweaver/sdk';

export default async function onDiscoverRecordDeleted(ctx: AppContext) {
  const raw =
    ctx.input && typeof ctx.input === 'object' && !Array.isArray(ctx.input)
      ? (ctx.input as { event?: EventEnvelope<{ recordType?: string; recordKey?: string }> })
      : null;
  const key = raw?.event?.data?.recordKey;
  if (raw?.event?.data?.recordType === 'mission' && typeof key === 'string' && key.trim()) {
    await ctx.db.exec('DELETE FROM discover_mission_states WHERE mission_id = $1', [key.trim()]);
    return { cleanedMission: key.trim() };
  }
  return { skipped: true };
}
