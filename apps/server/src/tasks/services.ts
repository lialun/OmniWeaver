import {servicePage,validateServicePage} from './service-page.ts';
import { sourceAction, applicationId } from '../applications/packages.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { TaskDefinition, TaskRun } from './contracts.ts';

// A publication is part of the exact workflow revision. Disabling a timer
// never implicitly changes a published manual interface.
export const businessName = z.string().regex(/^biz_[a-z][a-z0-9_]{0,58}$/);
export const serviceTarget = z.enum(['source', 'workspace']);
export const servicePackage = z.strictObject({
  format: z.literal('omniweaver.workflow/1'),
  definition: z.record(z.string(), z.unknown()),
});
export const packageReview = z.strictObject({
  package: z.union([
    servicePackage,
    z
      .strictObject({ application: applicationId })
      .describe(
        'Use the workflow template from the installed, enabled application. See platform_applications_list for availability.',
      ),
  ]),
  merged: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'A complete reconciled definition, only for an installed package with local customizations. Keep the incoming name and version.',
    ),
});
export const packageInstallation = packageReview.extend({
  expectedRelease: z
    .string()
    .max(80)
    .optional()
    .describe('For upgrades, the exact current release from the preview.'),
  review: z.string().regex(/^[a-f0-9]{64}$/),
});
export const serviceDefinition = z.strictObject({
  version: z
    .string()
    .regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/)
    .optional()
    .describe(
      'Stable application release number. Required for portable workflow packages.',
    ),
  name: businessName.describe(
    'Unique native Chat and MCP tool name with biz_ prefix. Also the authenticated HTTP service name.',
  ),
  description: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .describe(
      'When to use this operation, its effects and its returned business value. Never include secrets.',
    ),
  keywords: z
    .array(z.string().trim().min(1).max(60))
    .max(16)
    .optional()
    .describe(
      'Short phrases the owner uses to find this action, in their language. Do not include credentials or commands.',
    ),
  target: serviceTarget
    .optional()
    .describe(
      'Show an action in workspace navigation or on source details. For source declare sourceId as a required string input. This passes an identifier only and grants no data access.',
    ),
  sourceAction: sourceAction
    .optional()
    .describe(
      'Optional source button label and visibility. Use only with target source. Conditions affect the button, never access or execution.',
    ),
  page: servicePage.optional().describe(
    'Optional standalone workspace page. Bind data-topic-view sections to declared table views and data-topic-service buttons to this service or approved sibling names in page.actions. Each view requires a node with table_rows_list and a matching table grant.',
  ),
  resultPage: z
    .strictObject({
      html: z.string().trim().min(1).max(32768),
      css: z.string().max(16384).default(''),
    })
    .optional()
    .describe(
      'Optional isolated result summary. Use data-field on text elements for declared top-level scalar output fields. No scripts, forms, remote loads, navigation, input or host access. The standard result remains available.',
    ),
  history: z
    .strictObject({
      title: z.string().trim().min(1).max(48),
      surfaces: z
        .array(z.enum(['source', 'chat']))
        .min(1)
        .max(2)
        .refine((items) => new Set(items).size === items.length),
    })
    .optional()
    .describe(
      'Show a host-rendered history tab in chat or source details. Source history requires target source and is filtered by the selected sourceId.',
    ),
  paused: z
    .boolean()
    .optional()
    .describe(
      'Pause new service requests, manual executions and automatic triggers without changing the saved schedule. Existing runs finish.',
    ),
  starter: z
    .string()
    .trim()
    .min(1)
    .max(1500)
    .optional()
    .describe(
      'Short owner-facing instructions for this service. Also publish a matching native MCP prompt. Never include credentials.',
    ),
  outputNode: z
    .string()
    .min(1)
    .max(120)
    .describe(
      'ID of the result node with outputSchema. Use a final non-iterated step.',
    ),
});
export const serviceHistoryInput = z.strictObject({
  name: businessName,
  release: z.string().min(1).max(80),
  sourceId: z.uuid().toLowerCase().optional(),
  offset: z.number().int().min(0).max(1_000_000).default(0),
  limit: z.number().int().positive().max(50).default(20),
});
const settingValue = z.union([
  z.boolean(),
  z.number().finite(),
  z.string().max(500),
]);
const settingKey = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,47}$/);
export const appSettings = z
  .array(
    z.strictObject({
      key: settingKey,
      title: z.string().trim().min(1).max(80),
      defaultValue: settingValue,
      value: settingValue.optional(),
    }),
  )
  .min(1)
  .max(20)
  .refine(
    (fields) =>
      new Set(fields.map((f) => f.key)).size === fields.length &&
      fields.every(
        (f) =>
          f.value === undefined || typeof f.value === typeof f.defaultValue,
      ),
  )
  .describe(
    'Non-secret application preferences. Values are visible to operators, snapshots and workflow code as ctx.settings. Export only defaults. Preserve local overrides when editing.',
  );

export const publicationChange = z
  .strictObject({
    name: businessName,
    release: z.string().min(1).max(80),
    action: z.enum([
      'pause',
      'resume',
      'withdraw',
      'enable_trigger',
      'disable_trigger',
      'configure',
    ]),
    values: z
      .record(settingKey, settingValue.nullable())
      .optional()
      .describe(
        'Only for configure. Patch declared keys with matching types. Use null to reset a key. Never supply credentials.',
      ),
  })
  .refine((v) => (v.action === 'configure') === (v.values !== undefined));
export const serviceRequest = z.strictObject({
  release: z.string().min(1).max(80),
  requestId: z
    .uuid()
    .toLowerCase()
    .describe(
      'Fresh UUID for one action. Reuse with identical input on retry.',
    ),
  input: z.record(z.string(), z.json()),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(10000)
    .optional()
    .describe(
      'Wait for this many milliseconds after admission. Default 3000. Zero returns immediately.',
    ),
});
export const serviceReceipt = z.strictObject({
  name: businessName,
  release: z.string(),
  taskId: z.uuid(),
  runId: z.uuid(),
  revision: z.number().int(),
  requestId: z.uuid(),
  status: z.enum([
    'running',
    'succeeded',
    'failed',
    'cancelled',
    'interrupted',
  ]),
  errorCode: z.string().nullable(),
  itemFailures: z.number().int(),
  output: z.json().optional(),
});
export function validateService(definition: TaskDefinition) {
  const service = definition.service;
  if (!service) return;
  if (service.page) validateServicePage(definition);
  if (service.sourceAction && service.target !== 'source')
    throw new CollectionError(
      'TASK_SERVICE_INVALID',
      '数据源按钮需要将服务目标设置为 source。',
    );
  if (
    service.history?.surfaces.includes('source') &&
    service.target !== 'source'
  )
    throw new CollectionError(
      'TASK_SERVICE_INVALID',
      '数据源记录视图需要匹配的数据源操作。',
    );
  if (
    service.target === 'source' &&
    !z
      .looseObject({
        properties: z.looseObject({
          sourceId: z.looseObject({ type: z.literal('string') }),
        }),
        required: z
          .array(z.string())
          .refine((keys) => keys.includes('sourceId')),
      })
      .safeParse(definition.inputSchema).success
  )
    throw new CollectionError(
      'TASK_SERVICE_INVALID',
      '数据源操作必须声明必填的字符串参数 sourceId。',
    );
  const node = definition.nodes.find((n) => n.id === service.outputNode);
  if (
    service.resultPage &&
    (!node?.outputSchema ||
      typeof node.outputSchema !== 'object' ||
      node.outputSchema.type !== 'object' ||
      !node.outputSchema.properties)
  )
    throw new CollectionError(
      'TASK_SERVICE_INVALID',
      '自定义结果页需要声明对象输出及其字段。',
    );
  if (
    !definition.inputSchema ||
    typeof definition.inputSchema !== 'object' ||
    definition.inputSchema.type !== 'object' ||
    !node ||
    node.outputSchema === undefined ||
    node.forEach ||
    node.when
  ) {
    throw new CollectionError(
      'TASK_SERVICE_INVALID',
      '发布需要对象类型的 inputSchema 和有 outputSchema 的结果节点。请使用无条件、非逐项的结果节点。',
    );
  }
}
// Discovery and admission use the same requirements. Keep account identifiers
// private: the public contract needs only the fact that a connection is used.
export function workflowRequirements(definition:TaskDefinition) {
  return {
    requiredTools: [
      ...new Set(definition.nodes.flatMap((node) => node.tools ?? [])),
    ].sort(),
    requiresCollection: Boolean(
      definition.onCollection ||
      definition.onSourceFailure ||
      definition.service?.target === 'source' ||
      definition.nodes.some(node => !!node.browserSourceIds?.length),
    ),
    requiresModels: definition.nodes.some(node => !!node.modelCall),
    requiresAccounts: definition.nodes.some(node => !!node.httpAuthConnectionIds?.length),
  };
}

export function publishedService(
  id: string,
  revision: number,
  definition: TaskDefinition,
) {
  validateService(definition);
  const service = definition.service!;
  return {
    ...service,
    ...(service.page ? {hasPage:true} : {}),
    automatic: Boolean(definition.enabled),
    configurable: Boolean(definition.appSettings?.length),
    trigger: definition.onSourceFailure
      ? 'source_failure'
      : definition.onCollection
        ? 'collection'
        : definition.onTable
          ? 'table'
          : definition.onSchedule
            ? 'calendar'
            : 'interval',
    ...workflowRequirements(definition),
    taskId: id,
    revision,
    title: definition.name,
    release: id + ':' + revision,
    path: '/api/services/' + service.name,
    inputSchema: definition.inputSchema as Record<string, unknown>,
    outputSchema: definition.nodes.find((n) => n.id === service.outputNode)!
      .outputSchema!,
  };
}
export type PublishedService = ReturnType<typeof publishedService>;
export function serviceInput(item: PublishedService) {
  // Zod carries the exact JSON contract to both providers. The workflow
  // admission path applies the same bounded AJV validator as manual calls.
  return serviceRequest.extend({
    release: z.literal(item.release),
    input: z.looseObject({}).meta(item.inputSchema),
  });
}
export function resultOfService(run: TaskRun, name: string) {
  const service = run.definition.service;
  if (!service || service.name !== name || run.trigger !== 'manual')
    throw new CollectionError('TASK_RUN_NOT_FOUND');
  const step = run.steps.find((step) => step.nodeId === service.outputNode);
  const missing = run.status === 'succeeded' && step?.status !== 'succeeded';
  return serviceReceipt.parse({
    name,
    release: run.taskId + ':' + run.revision,
    runId: run.id,
    taskId: run.taskId,
    requestId: run.requestId,
    revision: run.revision,
    status: missing ? 'failed' : run.status,
    errorCode: missing ? 'TASK_SERVICE_NO_OUTPUT' : run.errorCode,
    itemFailures: run.itemFailures ?? 0,
    ...(run.status === 'succeeded' && !missing ? { output: step?.output } : {}),
  });
}
