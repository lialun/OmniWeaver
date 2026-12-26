import type { EventEnvelope, AppContext } from '@omniweaver/sdk';

export default async function onPipelineRecordDeleted(ctx: AppContext) {
  const raw =
    ctx.input && typeof ctx.input === 'object' && !Array.isArray(ctx.input)
      ? (ctx.input as { event?: EventEnvelope<{ recordType?: string; recordKey?: string }> })
      : null;
  const pid = raw?.event?.data?.recordKey;
  if (raw?.event?.data?.recordType === 'pipeline' && typeof pid === 'string' && pid.trim()) {
    const cleanId = pid.trim();
    await ctx.db.exec('DELETE FROM pipeline_states WHERE pipeline_id = $1', [cleanId]);
    await ctx.db.exec('DELETE FROM pipeline_runs WHERE pipeline_id = $1', [cleanId]);
    await ctx.db.exec(
      'DELETE FROM pipeline_source_policies WHERE node_id NOT IN (SELECT node_id FROM pipeline_nodes)',
      [],
    );
    await ctx.events.publish('pipeline.updated', { pipelineId: cleanId, deleted: true }).catch(() => {});
    return { cleanedPipeline: cleanId };
  }
  return { skipped: true };
}
