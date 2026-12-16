import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';
import { pagination, uuid } from '../../../src/ai/tools/common.ts';

export function registerConversationTools(
  options: PlatformServices,
  add: BindingAdder,
) {
  add(
    'conversations_list',
    z
      .object({
        sourceId: uuid.optional(),
        status: z.string().max(32).optional(),
        repairOutcome: z.string().max(32).optional(),
        ...pagination,
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async (input) => ({
      items: await options.conversations.list({
        sourceId: input.sourceId,
        status: input.status,
        repairOutcome: input.repairOutcome,
        limit: input.limit ?? 50,
        offset: input.offset ?? 0,
      }),
    }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'conversations_get',
    z.object({ id: uuid, ...pagination }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Query an identified record or page of records; no authoring workflow is required.',
    },
    async ({ id, limit, offset }) => {
      const value = await options.conversations.get(
        id,
        limit ?? 100,
        offset ?? 0,
      );
      if (!value)
        throw new CollectionError('CONVERSATION_NOT_FOUND', '对话不存在');
      return value;
    },
    z.object({}).passthrough(),
  );
  add(
    'conversations_delete',
    z.object({ id: uuid }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    {
      reason:
        'Irreversible deletion of one identified conversation at the owner’s explicit request.',
    },
    async ({ id }) => {
      const deleted = await options.conversations.delete(id);
      if (!deleted)
        throw new CollectionError('CONVERSATION_NOT_FOUND', '对话不存在');
      return { deleted: true };
    },
    z.object({ deleted: z.boolean() }),
  );
}
