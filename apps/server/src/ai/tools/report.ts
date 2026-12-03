import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { PlatformServices, ToolAdder } from './index.ts';
import {
  reportEndpointPatchSchema,
  reportRequestSampleSchema,
} from '../../report/service.ts';
export function registerReportTools(options: PlatformServices, add: ToolAdder) {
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
    'List report endpoints',
    'List report endpoints and modes at /report/{id}. Dynamic HTTP handlers can accept different HTTP methods and return custom responses. Async endpoints accept POST. Endpoint credentials are managed in the workbench.',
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
    'Get report endpoint',
    'Read a parser and its descriptive fields.',
    z.object({ id: z.string().uuid() }).strict(),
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
    'Save report endpoint',
    'Create an endpoint with name and code, or patch by id. Choose mode=dynamic for custom HTTP handling or async for POST and 202. The API defaults to async. expectedRevision detects concurrent edits. parserHeaders lists non-credential request headers. Protected credentials are managed in the workbench.',
    reportEndpointPatchSchema
      .extend({ id: z.string().uuid().optional() })
      .refine(
        ({ id, name, code }) =>
          id !== undefined || (name !== undefined && code !== undefined),
        'Creating an endpoint requires name and code',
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
    'Delete report endpoint',
    'Delete an endpoint only after removing source bindings and pending receipts.',
    z.object({ id: z.string().uuid() }).strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ id }) => service().delete(id),
    z.object({ deleted: z.literal(true) }),
  );
  add(
    'report_endpoints_sample',
    'Preview report parser',
    'Run a sample without saving items or deliveries. Pass a decoded body or a request with method, queryString, headers and rawText or bodyBase64. Dynamic samples return both items and any response.',
    z
      .object({
        id: z.string().uuid(),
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
    async ({ id, body, request }) =>
      service().sample(id, request ? { request } : { body }),
    z.object({}).passthrough(),
  );
  add(
    'report_receipts_list',
    'List report receipts',
    'Read recent processing states, parsed item counts and per-source write counts without raw message bodies or credentials. A completed delivery may have zero matching items; historical unknown counts are null.',
    z.object({ endpointId: z.string().uuid() }).strict(),
    read,
    'read',
    guidance,
    async ({ endpointId }) => ({ items: await service().receipts(endpointId) }),
    z.object({}).passthrough(),
  );
  add(
    'report_receipts_retry',
    'Retry failed receipt',
    'Retry failed work using the saved parser/filter snapshots. Skip completed deliveries and sources now bound to a different endpoint. Use reprocess only when applying current rules to retained input.',
    z.object({ id: z.string().uuid() }).strict(),
    write,
    'write',
    guidance,
    async ({ id }) => service().retry(id),
    z.object({ queued: z.literal(true) }),
  );
  add(
    'report_receipts_reprocess',
    'Reprocess report receipt',
    'Only on a user-requested historical repair: create a new receipt from retained input using the current endpoint parser and all currently enabled bound source filters. Preserve the original receipt; existing source/externalId items are updated without duplicates. Can download media again. Inspect resulting receipt and persisted items.',
    z.object({ id: z.string().uuid() }).strict(),
    write,
    'write',
    guidance,
    async ({ id }) => service().reprocess(id),
    z.object({ receiptId: z.string().uuid(), accepted: z.literal(true) }),
  );
}
