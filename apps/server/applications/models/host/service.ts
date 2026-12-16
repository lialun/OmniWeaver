import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
import { probeMode } from '../../../src/ai/llm/probes.ts';
import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  adapterSelectionSchema,
  modelAdapterChange,
  modelAdapterDefinition,
  modelAdapterKey,
  modelAdapterSample,
} from '../../../src/ai/llm/adapters.ts';
import { llmProtocols } from '../../../src/ai/llm/provider.ts';
import {
  llmProfileOperation,
  llmProfileReference,
  repairRetentionDaysSchema,
  modelPurpose,
  modelUsage,
} from '../../../src/ai/llm/settings.ts';
import { businessDataRevision } from '../../../src/ai/redaction.ts';

import { getPlatformLanguage } from '../../../src/persistence/settings.ts';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';
const fallbackCacheSecret = randomBytes(32);

import {
  assignedEmbeddingText,
  assignedEmbeddingResult,
} from '../../../src/ai/llm/assigned-embedding.ts';
export function registerModelTools(
  options: PlatformServices,
  add: BindingAdder,
) {
  const read = {
    readOnlyHint: true,
    openWorldHint: false,
    idempotentHint: true,
  };
  const guidance = { skills: ['omniweaver-overview'] };
  add(
    'text_model_embedding_info',
    z.strictObject({}),
    read,
    'read',
    guidance,
    () => options.llmSettings.embeddingInfo(),
    z.object({
      embeddingSpace: z.string(),
      model: z.string(),
      dimensions: z.number(),
      maxInputCharacters: z.number(),
    }),
  );
  add(
    'text_model_embed',
    z.strictObject({ text: assignedEmbeddingText }),
    read,
    'read',
    guidance,
    ({ text }, ctx) => options.llmSettings.embed(text, ctx?.signal),
    assignedEmbeddingResult,
  );
  const modelGuidance = { skills: ['omniweaver-overview'] };
  add(
    'settings_llm_adapters',
    z.strictObject({ key: modelAdapterKey.optional() }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    modelGuidance,
    ({ key }) => options.llmSettings.adapters(key),
    z.object({}).passthrough(),
  );
  add(
    'settings_llm_adapter_validate',
    z.strictObject({
      definition: modelAdapterDefinition,
      sample: modelAdapterSample.optional(),
    }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    modelGuidance,
    (input, ctx) => options.llmSettings.validateAdapter(input, ctx?.signal),
    z
      .object({
        valid: z.literal(true),
        hash: z.string(),
        simulated: z.boolean(),
      })
      .passthrough(),
  );
  add(
    'settings_llm_adapter_change',
    z.strictObject({ operation: modelAdapterChange }),
    {
      readOnlyHint: false,
      openWorldHint: false,
      idempotentHint: false,
      destructiveHint: true,
    },
    'write',
    modelGuidance,
    ({ operation }, ctx) =>
      options.llmSettings.changeAdapter(operation, ctx?.signal),
    z.object({ key: modelAdapterKey.nullable() }).passthrough(),
  );
  add(
    'settings_model_context',
    z
      .object({
        modelPurpose: modelPurpose.default('general'),
        modelUsage: modelUsage.optional(),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read-only, secret-free identity for versioning reusable model outputs.',
    },
    async (input, ctx) => {
      const taskId = ctx?.taskRun?.taskId;
      const settings = await options.llmSettings.getPrivate(undefined, {
        purpose: input.modelPurpose,
        usages: [
          ...(taskId && ctx?.taskNodeId
            ? [`task:${taskId}:node:${ctx.taskNodeId}`]
            : []),
          ...(taskId ? [`task:${taskId}`] : []),
          ...(input.modelUsage ? [input.modelUsage] : []),
          'task',
        ],
      });
      const language = await getPlatformLanguage(options.settings);
      const fingerprint = createHmac(
        'sha256',
        options.modelCacheSecret ?? fallbackCacheSecret,
      )
        .update(
          JSON.stringify([
            businessDataRevision,
            settings.endpoint,
            settings.model,
            settings.protocol,
            ...(settings.modelAdapter ? [settings.modelAdapter.revision] : []),
            settings.reasoningEffort,
            settings.headers,
            settings.apiKey,
            settings.useProxy,
            settings.proxyUrl,
            settings.contextTokens,
          ]),
        )
        .digest('hex');
      return {
        fingerprint,
        model: settings.model,
        enabled: settings.backgroundEnabled ?? settings.enabled,
        language: language.language,
        translationEnabled:
          options.applications?.enabled('translation') !== false &&
          Boolean((await options.articleTranslations?.getSettings())?.enabled),
      };
    },
    z.object({
      fingerprint: z.string(),
      model: z.string(),
      enabled: z.boolean(),
      language: z.enum(['zh', 'en']),
      translationEnabled: z.boolean(),
    }),
  );
  add(
    'settings_llm_set',
    z
      .object({
        endpoint: z.string().max(4096).optional(),
        model: z.string().max(200).optional(),
        apiKey: z.string().max(8192).nullable().optional(),
        useProxy: z.boolean().optional(),
        protocol: z.enum(llmProtocols).optional(),
        adapterKey: adapterSelectionSchema.optional(),
        headers: z.string().max(8192).nullable().optional(),
        enabled: z.boolean().optional(),
        backgroundEnabled: z
          .boolean()
          .optional()
          .describe(
            'Permit model calls from workflows, translation and discovery without enabling AI repair.',
          ),
        repairEnabled: z
          .boolean()
          .optional()
          .describe(
            'Set AI repair eligibility independently. Read enabled for the current repair state. Do not combine with legacy enabled.',
          ),
        autoRepair: z.boolean().optional(),
        repairRetentionDays: repairRetentionDaysSchema.optional(),
        contextTokens: z.number().int().min(0).max(16_000_000).optional(),
        timeoutSeconds: z.number().int().min(10).max(300).optional(),
        inputPricePerMillion: z.number().min(0).max(1_000_000).optional(),
        outputPricePerMillion: z.number().min(0).max(1_000_000).optional(),
        cacheReadPricePerMillion: z.number().min(0).max(1_000_000).optional(),
        cacheWritePricePerMillion: z.number().min(0).max(1_000_000).optional(),
      })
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
        'Single global settings operation; field validation and tool description define behavior.',
    },
    async (input) => ({ llm: await options.llmSettings.update(input) }),
    z.object({ llm: z.any() }),
  );
  add(
    'settings_llm_profiles',
    z.strictObject({ operation: llmProfileOperation }),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: false,
    },
    'write',
    {
      reason:
        'The tool schema and description define saved-model management and credential behavior.',
    },
    ({ operation }) => options.llmSettings.manage(operation),
    z.object({
      llm: z.any(),
      savedProfileId: z.uuid().toLowerCase().optional(),
    }),
  );
  add(
    'settings_llm_test',
    z
      .object({
        profileId: llmProfileReference,
        endpoint: z.string().max(4096).optional(),
        model: z.string().max(200).optional(),
        apiKey: z.string().max(8192).nullable().optional(),
        useProxy: z.boolean().optional(),
        protocol: z.enum(llmProtocols).optional(),
        adapterKey: adapterSelectionSchema.optional(),
        adapterDraft: modelAdapterDefinition.optional(),
        reasoningEffort: z
          .enum([
            'auto',
            'none',
            'minimal',
            'low',
            'medium',
            'high',
            'xhigh',
            'max',
          ])
          .optional(),
        mode: probeMode
          .optional()
          .describe(
            'basic checks text, stream checks visible chunks, json checks a nonce in an object, vision checks a synthetic color image, tools checks a streamed two-call round trip. Default tools.',
          ),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Single global settings operation; field validation and tool description define behavior.',
    },
    async (input, ctx) => options.llmSettings.test(input, ctx?.signal),
    z.object({ ok: z.boolean() }).passthrough(),
  );
  add(
    'settings_llm_models',
    z
      .object({
        profileId: llmProfileReference,
        endpoint: z.string().max(2048).optional(),
        apiKey: z.string().max(4096).nullable().optional(),
        useProxy: z.boolean().optional(),
        protocol: z.enum(llmProtocols).optional(),
        adapterKey: adapterSelectionSchema.optional(),
        adapterDraft: modelAdapterDefinition.optional(),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    { reason: 'The tool description specifies the model discovery contract.' },
    (input, ctx) => options.llmSettings.discover(input, ctx?.signal),
    z.object({ models: z.array(z.string()) }),
  );
}
