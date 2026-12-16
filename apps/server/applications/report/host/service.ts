import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';
import {
  reportEndpointPatchSchema,
  reportRequestSampleSchema,
} from '../../../src/report/service.ts';
export function registerReportTools(
  options: PlatformServices,
  add: BindingAdder,
) {
  const service = () => {
    if (!options.reports) throw new CollectionError('REPORT_UNAVAILABLE');
    return options.reports;
  };
  const guidance = {
    skills: ['omniweaver-add-source'],
  };
  const read = {
    readOnlyHint: true,
    openWorldHint: false,
    idempotentHint: true,
  };
  const write = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: false,
  };
  add(
    'report_endpoints_list',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({
      items: await service().list(),
    }),
    z.object({}).passthrough(),
  );
  add(
    'report_endpoints_get',
    z.object({ id: z.string().uuid().toLowerCase() }).strict(),
    read,
    'read',
    guidance,
    async ({ id }) => {
      const endpoint = await service().get(id);
      if (!endpoint) throw new CollectionError('REPORT_ENDPOINT_NOT_FOUND');
      return { endpoint };
    },
    z.object({}).passthrough(),
  );
  add(
    'report_endpoints_save',
    reportEndpointPatchSchema
      .extend({ id: z.string().uuid().toLowerCase().optional() })
      .refine(
        ({ id, name, code, expectedRevision }) =>
          id !== undefined
            ? expectedRevision !== undefined
            : name !== undefined &&
              code !== undefined &&
              expectedRevision === undefined,
        'Creation requires name and code. Updates require the reviewed expectedRevision',
      ),
    write,
    'write',
    guidance,
    async ({ id, ...value }) => ({
      endpoint: (await service().save(value, id)).endpoint,
    }),
    z.object({}).passthrough(),
  );
  add(
    'report_endpoints_delete',
    z
      .object({
        id: z.string().uuid().toLowerCase(),
        expectedRevision: z.number().int().positive(),
      })
      .strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ id, expectedRevision }) => service().delete(id, expectedRevision),
    z.object({ deleted: z.literal(true) }),
  );
  add(
    'report_endpoints_sample',
    z
      .object({
        id: z.string().uuid().toLowerCase(),
        body: z.json().optional(),
        request: reportRequestSampleSchema.optional(),
      })
      .strict()
      .refine(
        ({ body, request }) => (body === undefined) !== (request === undefined),
        'Provide exactly one of body or request',
      ),
    { ...read, readOnlyHint: false },
    'read',
    guidance,
    async ({ id, body, request }, context) =>
      service().sample(id, request ? { request } : { body }, context?.signal),
    z.object({}).passthrough(),
  );
  add(
    'report_receipts_list',
    z.object({ endpointId: z.string().uuid().toLowerCase() }).strict(),
    read,
    'read',
    guidance,
    async ({ endpointId }) => ({ items: await service().receipts(endpointId) }),
    z.object({}).passthrough(),
  );
  add(
    'report_receipts_retry',
    z.object({ id: z.string().uuid().toLowerCase() }).strict(),
    write,
    'write',
    guidance,
    async ({ id }) => service().retry(id),
    z.object({ queued: z.literal(true) }),
  );
  add(
    'report_receipts_reprocess',
    z.object({ id: z.string().uuid().toLowerCase() }).strict(),
    write,
    'write',
    guidance,
    async ({ id }) => service().reprocess(id),
    z.object({
      receiptId: z.string().uuid().toLowerCase(),
      accepted: z.literal(true),
    }),
  );
}
