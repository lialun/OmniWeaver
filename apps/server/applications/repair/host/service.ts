import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import { uuid } from '../../../src/ai/tools/common.ts';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';

export function registerRepairTools(
  options: PlatformServices,
  add: BindingAdder,
) {
  add(
    'repairs_list',
    z
      .object({
        sourceId: uuid,
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).max(1_000_000).optional(),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ sourceId, limit, offset }) => ({
      items: await options.repair.list(sourceId, limit ?? 50, offset ?? 0),
    }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'repairs_get',
    z.object({ id: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ id }) => {
      const value = await options.repair.get(id);
      if (!value)
        throw new CollectionError(
          'REPAIR_RESULT_UNAVAILABLE',
          '无法确认修复结果',
        );
      return value;
    },
    z.object({}).passthrough(),
  );
  add(
    'sources_repair',
    z.object({ sourceId: uuid }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
    'write',
    { skills: ['omniweaver-repair-source'] },
    async ({ sourceId }) => {
      const value = await options.repair.start(sourceId);
      return {
        started: true,
        repairId: value.id,
        conversationId: value.conversationId ?? null,
      };
    },
    z.object({
      started: z.boolean(),
      repairId: z.string(),
      conversationId: z.string().nullable(),
    }),
  );
}
