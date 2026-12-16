import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';
import { noInput, uuid } from '../../../src/ai/tools/common.ts';
import {
  createAdapterService,
  adapterPackage,
  adapterDefinition,
  adapterKey,
  adapterTrial,
} from '../../../src/source/adapters.ts';
export function registerSourceSettings(
  options: PlatformServices,
  add: BindingAdder,
) {
  const adapters = () =>
    options.adapters ?? createAdapterService(options.engine);
  // Secrets, settings, adapters ------------------------------------------
  add(
    'secrets_list',
    z.object({ sourceId: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Dedicated credential management; schema and base secret handling rules apply.',
    },
    async ({ sourceId }) => {
      if (!(await options.engine.store.getSource(sourceId)))
        throw new CollectionError('SOURCE_NOT_FOUND');
      return { names: await options.secrets.list(sourceId) };
    },
    z.object({ names: z.array(z.string()) }),
  );
  add(
    'secrets_set',
    z
      .object({ sourceId: uuid, values: z.record(z.string(), z.string()) })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    {
      reason:
        'Dedicated credential management; schema and base secret handling rules apply.',
    },
    async ({ sourceId, values }) => {
      if (!(await options.engine.store.getSource(sourceId)))
        throw new CollectionError('SOURCE_NOT_FOUND');
      return { names: await options.secrets.set(sourceId, values) };
    },
    z.object({ names: z.array(z.string()) }),
  );
  add(
    'secrets_delete',
    z.object({ sourceId: uuid, name: z.string() }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    {
      reason:
        'Dedicated credential management; schema and base secret handling rules apply.',
    },
    async ({ sourceId, name }) => {
      if (!(await options.engine.store.getSource(sourceId)))
        throw new CollectionError('SOURCE_NOT_FOUND');
      await options.secrets.remove(sourceId, name);
      return { names: await options.secrets.list(sourceId) };
    },
    z.object({ names: z.array(z.string()) }),
  );
  add(
    'platform_adapters_list',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-source-sdk'] },
    async () => ({ items: await adapters().list() }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'platform_adapters_get',
    z.object({ key: adapterKey, portable: z.boolean().optional() }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-source-sdk'] },
    async ({ key, portable }) => {
      const adapter = await adapters().get(key);
      return portable ? adapterPackage(adapter) : adapter;
    },
    z.object({}).passthrough(),
  );
  add(
    'platform_adapters_validate',
    adapterTrial,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-source-sdk'] },
    async (input, ctx) => adapters().validate(input, ctx?.signal),
    z.object({
      ok: z.boolean(),
      errors: z.array(z.string()),
      review: z.string().optional(),
      collectorCode: z.string().optional(),
      total: z.number().optional(),
      nextOffset: z.number().nullable().optional(),
      consumers: z
        .array(
          z.object({
            id: z.uuid(),
            name: z.string(),
            enabled: z.boolean(),
            updatedAt: z.string(),
          }),
        )
        .optional(),
    }),
  );
  add(
    'platform_adapters_save',
    adapterDefinition,
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { skills: ['omniweaver-source-sdk'] },
    async (input, ctx) => adapters().save(input, ctx?.signal),
    z.object({ saved: z.boolean(), updatedAt: z.string() }),
  );
  add(
    'platform_adapters_delete',
    z.object({ key: adapterKey, expectedUpdatedAt: z.iso.datetime() }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { skills: ['omniweaver-source-sdk'] },
    async ({ key, expectedUpdatedAt }) =>
      adapters().delete(key, expectedUpdatedAt),
    z.object({ deleted: z.boolean() }),
  );
}
