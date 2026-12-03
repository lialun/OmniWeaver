import { getPrivateNetworkAllowlist, setPrivateNetworkAllowlist } from '../../settings-network.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import { createEmbedding, embeddingInput, embeddingSpace, embeddingVector } from '../llm/embeddings.ts';
import { llmProtocols } from '../llm/provider.ts';
import { llmProfileOperation, llmProfileReference, repairRetentionDaysSchema } from '../llm/settings.ts';

import {
  getPlatformLanguage,
  platformLanguageKey,
  type PlatformLanguage,
} from '../../persistence/settings.ts';
import {
  translationInputTool,
  translationDetails,
  translationInputOptions,
  translationInputView,
  translationResult,
  translationSaveTool,
  translationSettingsInput,
  translationSettingsView,
  translationStatus,
  translationStatusTool,
  translationStatusesTool,
  translationVersions,
} from '../../source/translation.ts';

import { noInput, proxyStatus, uuid } from './common.ts';
import type { PlatformServices, ToolAdder } from './index.ts';
export function registerSettingsTools(
  options: PlatformServices,
  add: ToolAdder,
) {
  add(
    'embeddings_create',
    'Create a text embedding',
    'Generate a vector for up to 12000 characters through an explicitly selected saved connection and embedding model. The connection retains its credentials and proxy settings. Only compare vectors with the same returned space.',
    embeddingInput,
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    { reason: 'The tool schema defines bounded model input and embedding-space compatibility.' },
    (input, ctx) => createEmbedding(options.llmSettings, input, ctx?.signal),
    z.object({ space: embeddingSpace, vector: embeddingVector }),
  );
  add('settings_private_network_set', 'Set internal IP allowlist',
    'Replace allowed internal IP ranges. Accepts exact IPv4/IPv6, CIDR, and trailing IPv4 wildcards such as 192.168.*.*. Empty denies internal addresses. Link-local/metadata remain blocked.',
    z.object({ rules: z.array(z.string()).max(100) }).strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true }, 'write',
    { reason: 'Global host-enforced IP policy; input and tool description define behavior.' },
    async ({rules}) => ({ rules: await setPrivateNetworkAllowlist(options.settings, rules) }),
    z.object({ rules: z.array(z.string()) }));
  // Secrets, settings, adapters ------------------------------------------
  add(
    'secrets_list',
    'List source secrets',
    'List secret names for a source. Values are never returned.',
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
    'Set source secrets',
    'Encrypt and save source-specific secrets. Rejects names managed by the linked account: re-login through auth_login_start instead. Values are never returned or logged.',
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
    'Delete source secret',
    'Delete one source secret.',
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
    'settings_get',
    'Get settings',
    'Read language, automatic article translation, saved model profiles, the active profile ID and proxy settings. Model credentials and custom headers are omitted.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Single global settings operation; field validation and tool description define behavior.',
    },
    async () => {
      const state = await getPlatformLanguage(options.settings);
      return {
        privateNetworkAllowlist: await getPrivateNetworkAllowlist(options.settings),
        language: { code: state.language, explicit: state.explicit },
        articleTranslation: await options.articleTranslations?.getSettings() ?? { enabled: false, taskId: null },
        llm: await options.llmSettings.get(),
        proxy: await proxyStatus(options.settings),
      };
    },
    z.object({
      privateNetworkAllowlist: z.array(z.string()),
      language: z.object({
        code: z.enum(['zh', 'en']),
        explicit: z.boolean(),
      }),
      articleTranslation: translationSettingsView,
      llm: z.any(),
      proxy: z.any(),
    }),
  );
  add(
    'settings_language_set',
    'Set platform language',
    "Save the user's chosen platform language for the web workbench, chat replies and automatic article translation. zh is Simplified Chinese, en is English; saving counts as an explicit user preference.",
    z.object({ language: z.enum(['zh', 'en']) }).strict(),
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
    async ({ language }) => {
      await options.settings.set(platformLanguageKey, language);
      return {
        language: {
          code: language,
          explicit: true,
        } as { code: PlatformLanguage; explicit: boolean },
      };
    },
    z.object({
      language: z.object({
        code: z.enum(['zh', 'en']),
        explicit: z.boolean(),
      }),
    }),
  );
  add(
    'settings_translation_set',
    'Set automatic article translation',
    'Bind a collection-triggered translation task and enable or disable automatic translation into the platform language. Omit taskId to keep the current binding.',
    translationSettingsInput,
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    'write',
    { reason: 'The settings schema and tool description specify the effect of this global option.' },
    async (input) => {
      if (!options.articleTranslations) throw new CollectionError('SETTINGS_UNAVAILABLE');
      return { articleTranslation: await options.articleTranslations.configure(input) };
    },
    z.object({ articleTranslation: translationSettingsView }),
  );
  add(
    translationStatusTool,
    'Read article translation status',
    'Inspect translation readiness for an exact collected version. The bound task may handle only new documents or also handle source revisions, according to its collection trigger.',
    z.strictObject({ itemId: uuid, contentHash: z.string().regex(/^[a-f0-9]{64}$/) }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Read-only version-specific readiness, with no translation contents or credentials.' },
    async ({ itemId, contentHash }) => {
      if (!options.articleTranslations) throw new CollectionError('SETTINGS_UNAVAILABLE');
      return { status: await options.articleTranslations.status(itemId, contentHash) };
    },
    z.object({ status: translationStatus }),
  );
  add(
    translationStatusesTool,
    'Read article translation statuses',
    'Inspect readiness for 1–100 exact collected versions in one read. Results preserve input order and duplicate versions. Missing items or changed versions are stale. For at most 20 versions, optionally include the target language, skip reason, translated title and a bounded translated excerpt for completed records.',
    z.strictObject({ items: translationVersions, includeDetails: z.boolean().optional() }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Bounded read-only readiness and optional excerpts for supplied versions.' },
    async ({ items, includeDetails }) => {
      if (!options.articleTranslations) throw new CollectionError('SETTINGS_UNAVAILABLE');
      return { items: await options.articleTranslations.statuses(items, includeDetails) };
    },
    z.object({ items: z.array(z.object({ itemId: uuid, contentHash: z.string(), status: translationStatus, details: translationDetails.optional() })) }),
  );
  add(
    translationInputTool,
    'Read translation input',
    'Read normalized article text, detected/target language and source revision. maxCharacters bounds the excerpt (default 120000, at most 200000 Unicode characters); long articles are truncated at a nearby boundary rather than rejected. sourceCharacters, includedCharacters and truncated disclose coverage. Available only in the bound task and its host-validated article scope.',
    translationInputOptions.extend({ itemId: uuid }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Bound task input with host-enforced eligibility and source scope.' },
    async ({ itemId, maxCharacters }, ctx) => {
      if (!options.articleTranslations) throw new CollectionError('SETTINGS_UNAVAILABLE');
      return options.articleTranslations.input(itemId, ctx?.taskRun, { maxCharacters });
    },
    translationInputView,
  );
  add(
    translationSaveTool,
    'Save article translation result',
    'Record validated text, a skip reason or a failure for an eligible committed article in the configured translation task. The host checks the event or explicit manual document scope, activation, source revision and target language; successful reading copies are not overwritten.',
    translationResult,
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    'write',
    { reason: 'Version-checked publication from the bound task scope.' },
    async (input, ctx) => {
      if (!options.articleTranslations) throw new CollectionError('SETTINGS_UNAVAILABLE');
      return options.articleTranslations.save(input, ctx?.taskRun);
    },
    z.object({ saved: z.boolean() }),
  );
  add(
    'settings_proxy_set',
    'Set proxy',
    'Set or clear the database proxy setting. null falls back to PROXY_URL.',
    z.object({ proxyUrl: z.string().max(4096).nullable() }).strict(),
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
    async ({ proxyUrl }) => {
      await options.settings.set('proxy_url', proxyUrl);
      return { proxy: await proxyStatus(options.settings) };
    },
    z.object({ proxy: z.any() }),
  );
  add(
    'settings_llm_set',
    'Set LLM settings',
    'Update the active model profile or the platform repair settings. repairRetentionDays controls permanent cleanup of automatic repair history (default 30 days). Omitted fields stay unchanged; apiKey:null clears it. useProxy routes requests through the platform proxy. headers is a JSON object of extra request headers ({conversationId} resolves to the conversation id).',
    z
      .object({
        endpoint: z.string().max(4096).optional(),
        model: z.string().max(200).optional(),
        apiKey: z.string().max(8192).nullable().optional(),
        useProxy: z.boolean().optional(),
        protocol: z.enum(llmProtocols).optional(),
        headers: z.string().max(8192).nullable().optional(),
        enabled: z.boolean().optional(),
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
    'Manage saved model profiles',
    'Read IDs with settings_get. action:rule atomically sets/removes one exact usage override using usage and selection:general|advanced|decision|saved-profile-UUID|null, preserving unrelated settings. Owner task/node rules override model IDs pinned in workflow code; other explicit profile pins still precede semantic usage rules. Save with an ID to edit, or omit it to add a provider connection. Saving a source requires endpoint, not model; choose actual models in routing.generalModel/advancedModel. Existing saved model defaults remain available for legacy profile pins. Saving a connection does not validate generation or tool support. Copy with an existing ID to reuse its same-origin credentials and optionally change name/model; copy never activates or changes the original. The first complete saved profile becomes active. Activate sets the everyday/default model. Use action:routing, optional generalProfileId to set everyday atomically, and routing:{advancedProfileId:null|UUID,generalModel?:string,advancedModel?:string,rules:[{usage,selection}]} to set the advanced model and replace persistent exact-match overrides. Both purposes may reference the same connection ID with different model IDs, reusing its credentials/protocol/proxy without copying profiles. Omitted model overrides use the saved model of that connection. advancedModel requires advancedProfileId. Read available models with settings_llm_models({profileId}); manual IDs are accepted. selection is general, advanced, decision or a saved profile UUID. Optional routing.decisionProfileId and decisionModel configure a decision assignment; without it decision cannot be selected and never falls back. Each assignment supports generalReasoning/advancedReasoning/decisionReasoning: auto, none, minimal, low, medium, high, xhigh or max. auto omits the parameter; other values require support from the selected model/channel. Read settings_get first and preserve unrelated rules. Built-in usages: chat, research, repair, task; dynamic calls declare reusable modelUsage keys. Task scopes task:<taskId>:node:<nodeId> and task:<taskId> precede semantic usage and task. Owner task/node preferences take precedence over code pins; other explicit call profile IDs precede semantic usage rules. Unbound advanced follows everyday. Activate a profile for subsequent everyday requests. Deleting the active profile requires a replacement ID when another complete profile exists. Credentials are scoped to each profile and its origin. Enter credentials in System Settings.',
    z.strictObject({ operation: llmProfileOperation }),
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
    'write',
    { reason: 'The tool schema and description define saved-model management and credential behavior.' },
    ({ operation }) => options.llmSettings.manage(operation),
    z.object({ llm: z.any(), savedProfileId: z.uuid().optional() }),
  );
  add(
    'settings_llm_test',
    'Test LLM settings',
    'Test the draft model without saving. Omit profileId to use the active profile, pass a saved ID to test that profile, or use null for a new connection. The default tools mode verifies multi-step tool calls and a final reply; basic mode tests text generation.',
    z
      .object({
        profileId: llmProfileReference,
        endpoint: z.string().max(4096).optional(),
        model: z.string().max(200).optional(),
        apiKey: z.string().max(8192).nullable().optional(),
        useProxy: z.boolean().optional(),
        protocol: z.enum(llmProtocols).optional(),
        reasoningEffort: z.enum(['auto','none','minimal','low','medium','high','xhigh','max']).optional(),
        mode: z.enum(['basic', 'tools']).optional(),
      })
      .strict(),
    { readOnlyHint: true, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Single global settings operation; field validation and tool description define behavior.',
    },
    async (input) => options.llmSettings.test(input),
    z.object({ ok: z.boolean() }).passthrough(),
  );
  add(
    'settings_llm_models',
    'Discover models on a connection',
    'List model IDs advertised by a connection using its credentials and proxy. Omit profileId for the active profile, pass a saved ID to browse that profile, or use null for a new connection.',
    z.object({
      profileId: llmProfileReference,
      endpoint: z.string().max(2048).optional(),
      apiKey: z.string().max(4096).nullable().optional(),
      useProxy: z.boolean().optional(),
      protocol: z.enum(llmProtocols).optional(),
    }).strict(),
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    { reason: 'The tool description specifies the model discovery contract.' },
    (input) => options.llmSettings.discover(input),
    z.object({ models: z.array(z.string()) }),
  );
  add(
    'platform_adapters_list',
    'List adapters',
    'List dynamic platform adapter summaries.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-source-sdk'] },
    async () => ({ items: await options.engine.store.listPlatformAdapters() }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'platform_adapters_get',
    'Get adapter',
    'Read a platform adapter including code.',
    z.object({ key: z.string().max(128) }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-source-sdk'] },
    async ({ key }) => {
      const value = await options.engine.store.getPlatformAdapter(key);
      if (!value)
        throw new CollectionError('ADAPTER_NOT_FOUND', '适配器不存在');
      return value;
    },
    z.object({}).passthrough(),
  );
  add(
    'platform_adapters_validate',
    'Validate adapter',
    'Compile a candidate platform adapter without saving or running it.',
    z
      .object({ key: z.string().max(128), code: z.string().max(64 * 1024) })
      .strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-source-sdk'] },
    async ({ code }) => {
      const { compile } = await import('@omniweaver/runtime');
      const { collectorDeclarations, collectorEntryCheck } =
        await import('@omniweaver/collector-sdk/host');
      try {
        await compile(code, {
          moduleName: '@omniweaver/collector-sdk',
          declarations: collectorDeclarations,
          entryCheck: 'export {};',
        });
        return { ok: true, errors: [] };
      } catch (error) {
        return {
          ok: false,
          errors: [
            error instanceof Error
              ? error.message.slice(0, 2000)
              : 'compile failed',
          ],
        };
      }
    },
    z.object({ ok: z.boolean(), errors: z.array(z.string()) }),
  );
  add(
    'platform_adapters_save',
    'Save adapter',
    'Save a platform adapter after validation.',
    z
      .object({
        key: z.string().max(128),
        name: z.string().max(200),
        description: z.string().max(2000),
        code: z.string().max(64 * 1024),
        authRequirement: z
          .object({
            driverKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
          })
          .strict()
          .optional(),
      })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { skills: ['omniweaver-source-sdk'] },
    async (input) => {
      const { compile } = await import('@omniweaver/runtime');
      const { collectorDeclarations, collectorEntryCheck } =
        await import('@omniweaver/collector-sdk/host');
      try {
        await compile(input.code, {
          moduleName: '@omniweaver/collector-sdk',
          declarations: collectorDeclarations,
          entryCheck: 'export {};',
        });
      } catch (error) {
        throw new CollectionError(
          'INVALID_CODE',
          error instanceof Error
            ? error.message.slice(0, 2000)
            : 'compile failed',
        );
      }
      await options.engine.store.savePlatformAdapter(input.key, input);
      return { saved: true, updatedAt: new Date().toISOString() };
    },
    z.object({ saved: z.boolean(), updatedAt: z.string() }),
  );
  add(
    'platform_adapters_delete',
    'Delete adapter',
    'Delete an unused dynamic platform adapter. Sources referencing the adapter key must be migrated first.',
    z.object({ key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/) }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { skills: ['omniweaver-source-sdk'] },
    async ({ key }) => {
      const sources = await options.engine.store.listSources();
      if (
        sources.some((source) =>
          source.code.includes(`@omniweaver/adapters/${key}`),
        )
      )
        throw new CollectionError(
          'ADAPTER_IN_USE',
          '来源仍引用该 adapter，先迁移来源代码',
        );
      const deleted = await options.engine.store.deletePlatformAdapter(key);
      if (!deleted) throw new CollectionError('ADAPTER_NOT_FOUND');
      return { deleted: true };
    },
    z.object({ deleted: z.boolean() }),
  );
}
