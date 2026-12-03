import { CollectionError } from '@omniweaver/collector-engine';
import { stepCountIs, streamText, tool } from 'ai';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SettingsStore } from '../../persistence/settings.ts';
import { redact } from '../redaction.ts';
import type { LlmClient } from './client.ts';
import { discoverModels } from './catalog.ts';
import { llmProtocols, sessionModel, type LlmProtocol } from './provider.ts';
import { isSerializedToolCall } from './tool-protocol.ts';
import { usageScope, type AiUsageBinding, type AiUsageService } from '../usage.ts';

interface ModelConnection {
  endpoint: string;
  model: string;
  contextTokens: number;
  timeoutSeconds: number;
  useProxy: boolean;
  protocol: LlmProtocol;
}

interface StoredConnection extends ModelConnection {
  apiKey?: string;
  headers: string;
}

interface ModelProfile extends StoredConnection {
  id: string;
  name: string;
}

export const reasoningEffort = z.enum(['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export type ReasoningEffort = z.infer<typeof reasoningEffort>;

export const modelPurpose = z.enum(['general', 'advanced', 'decision']);
export const modelUsage = z.string().trim().min(1).max(160).regex(/^[a-zA-Z0-9_.:-]+$/);
export const modelRouting = z.strictObject({
  generalReasoning: reasoningEffort.optional(),
  advancedReasoning: reasoningEffort.optional(),
  decisionReasoning: reasoningEffort.optional(),
  advancedProfileId: z.uuid().nullable(),
  decisionProfileId: z.uuid().nullable().optional(),
  decisionModel: z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f]+$/).optional(),
  generalModel: z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f]+$/).optional(),
  advancedModel: z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f]+$/).optional(),
  rules: z.array(z.strictObject({
    usage: modelUsage,
    selection: z.union([modelPurpose, z.uuid()]),
  })).max(100).refine(rules => new Set(rules.map(rule => rule.usage)).size === rules.length),
});
export type ModelRouting = z.infer<typeof modelRouting>;
export interface ModelRequest {
  purpose?: z.infer<typeof modelPurpose>;
  /** Most specific scope first; exact matches only. */
  usages?: string[];
}

export const defaultRepairRetentionDays = 30;
export const repairRetentionDaysSchema = z.number().int().min(1).max(36500);

interface ModelLibrary {
  repairRetentionDays?: number;
  routing?: ModelRouting;
  activeProfileId: string | null;
  profiles: ModelProfile[];
  enabled: boolean;
  autoRepair: boolean;
}

interface ModelProfileView extends ModelConnection {
  id: string;
  name: string;
  hasApiKey: boolean;
}

export interface LlmSettingsPublic extends ModelConnection {
  repairRetentionDays: number;
  routing: ModelRouting;
  hasApiKey: boolean;
  enabled: boolean;
  autoRepair: boolean;
  activeProfileId: string | null;
  profiles: ModelProfileView[];
}

export interface LlmSettingsPrivate extends Omit<StoredConnection, 'useProxy' | 'protocol'> {
  reasoningEffort?: ReasoningEffort;
  telemetry?: AiUsageBinding;
  hasApiKey: boolean;
  enabled: boolean;
  autoRepair: boolean;
  useProxy?: boolean;
  protocol?: LlmProtocol;
  proxyUrl?: string;
}

export interface LlmTestResult {
  ok: true;
  latencyMs: number;
  model: string;
  reply: string;
}

export interface LlmSettings {
  get(): Promise<LlmSettingsPublic>;
  getPrivate(profileId?: string, request?: ModelRequest): Promise<LlmSettingsPrivate>;
  update(input: unknown): Promise<LlmSettingsPublic>;
  manage(input: unknown): Promise<{ llm: LlmSettingsPublic; savedProfileId?: string }>;
  test(input: unknown): Promise<LlmTestResult>;
  discover(input: unknown): Promise<{ models: string[] }>;
}

const KEYS = {
  endpoint: 'llm_endpoint',
  model: 'llm_model',
  apiKey: 'llm_api_key',
  enabled: 'llm_enabled',
  autoRepair: 'llm_auto_repair',
  contextTokens: 'llm_context_tokens',
  headers: 'llm_headers',
  timeoutSeconds: 'llm_timeout_seconds',
  useProxy: 'llm_use_proxy',
  protocol: 'llm_protocol',
} as const;

const MAX_ENDPOINT = 2048;
const MAX_MODEL = 200;
const MAX_API_KEY = 4096;
/** 0 means unknown/auto: the platform falls back to matched model metadata. */
const DEFAULT_CONTEXT_TOKENS = 0;
const MIN_CONTEXT_TOKENS = 0;
const MAX_CONTEXT_TOKENS = 16_000_000;
const DEFAULT_TIMEOUT_SECONDS = 300;
const MIN_TIMEOUT_SECONDS = 10;
const MAX_TIMEOUT_SECONDS = 300;
const MAX_HEADERS = 8_192;

const LIBRARY_KEY = 'llm_model_library';
const LEGACY_PROFILE_ID = '00000000-0000-4000-8000-000000000001';
const MAX_PROFILES = 50;

export const llmProfileReference = z.uuid().nullable().optional();
export const llmProfileOperation = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('rule'), usage: modelUsage, selection: z.union([modelPurpose, z.uuid()]).nullable() }),
  z.strictObject({ action: z.literal('routing'), routing: modelRouting, generalProfileId: z.uuid().optional() }),
  z.strictObject({
    action: z.literal('save'),
    id: z.uuid().optional(),
    name: z.string().trim().max(80).optional(),
    endpoint: z.string().max(MAX_ENDPOINT).optional(),
    model: z.string().max(MAX_MODEL).optional(),
    apiKey: z.string().max(MAX_API_KEY).nullable().optional(),
    headers: z.string().max(MAX_HEADERS).nullable().optional(),
    protocol: z.enum(llmProtocols).optional(),
    useProxy: z.boolean().optional(),
    contextTokens: z.number().int().min(MIN_CONTEXT_TOKENS).max(MAX_CONTEXT_TOKENS).optional(),
    timeoutSeconds: z.number().int().min(MIN_TIMEOUT_SECONDS).max(MAX_TIMEOUT_SECONDS).optional(),
  }),
  z.strictObject({ action: z.literal('activate'), id: z.uuid() }),
  z.strictObject({ action: z.literal('copy'), id: z.uuid(), name: z.string().trim().max(80).optional(), model: z.string().max(MAX_MODEL).optional() }),
  z.strictObject({ action: z.literal('delete'), id: z.uuid(), replacementId: z.uuid().optional() }),
]);

const emptyConnection: StoredConnection = {
  endpoint: '',
  model: '',
  headers: '',
  contextTokens: DEFAULT_CONTEXT_TOKENS,
  timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  useProxy: false,
  protocol: 'chat-completions',
};

function isConfigured(connection: Pick<ModelConnection, 'endpoint' | 'model'>): boolean {
  return Boolean(connection.endpoint && connection.model);
}

function requireSource(connection: Pick<ModelConnection, 'endpoint'>) {
  if (!connection.endpoint) throw new CollectionError('LLM_NOT_CONFIGURED', '请先填写来源连接地址');
}

function requireConfigured(connection: Pick<ModelConnection, 'endpoint' | 'model'>) {
  if (!isConfigured(connection))
    throw new CollectionError('LLM_NOT_CONFIGURED', '请先填写 Endpoint 和模型');
}

function sameConnectionOrigin(endpoint: string, current: string): boolean {
  return endpoint === current || sameOrigin(endpoint, current);
}

function connectionPatch(value: Record<string, unknown>, current: StoredConnection): StoredConnection {
  const endpoint = 'endpoint' in value ? endpointValue(value.endpoint) : current.endpoint;
  const model = 'model' in value ? modelValue(value.model) : current.model;
  const protocol = 'protocol' in value ? protocolValue(value.protocol) : current.protocol;
  const sameConnection = sameConnectionOrigin(endpoint, current.endpoint);
  if (endpoint && !sameConnection && current.apiKey && !('apiKey' in value))
    throw new CollectionError('LLM_KEY_REQUIRED_FOR_ENDPOINT', '连接地址已更换。请填写新地址的 API Key，或清除已保存的密钥。');
  return {
    endpoint,
    model,
    protocol,
    apiKey: 'apiKey' in value ? keyValue(value.apiKey) : current.apiKey,
    headers: 'headers' in value ? headersValue(value.headers) : sameConnection ? current.headers : '',
    contextTokens: 'contextTokens' in value
      ? integerValue(value.contextTokens, MIN_CONTEXT_TOKENS, MAX_CONTEXT_TOKENS, 'INVALID_LLM_CONTEXT')
      : endpoint === current.endpoint && model === current.model && protocol === current.protocol
        ? current.contextTokens
        : DEFAULT_CONTEXT_TOKENS,
    timeoutSeconds: 'timeoutSeconds' in value
      ? integerValue(value.timeoutSeconds, MIN_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS, 'INVALID_LLM_TIMEOUT')
      : current.timeoutSeconds,
    useProxy: 'useProxy' in value ? useProxyValue(value.useProxy) : current.useProxy,
  };
}

function activeProfile(library: ModelLibrary) {
  return library.profiles.find(({ id }) => id === library.activeProfileId);
}

function hasConnection(connection: StoredConnection): boolean {
  return Boolean(connection.endpoint || connection.model || connection.apiKey || connection.headers ||
    connection.contextTokens || connection.timeoutSeconds !== DEFAULT_TIMEOUT_SECONDS ||
    connection.useProxy || connection.protocol !== 'chat-completions');
}

function publicConnection(connection: StoredConnection): ModelConnection & { hasApiKey: boolean } {
  const { endpoint, model, protocol, useProxy, contextTokens, timeoutSeconds, apiKey } = connection;
  return { endpoint, model, protocol, useProxy, contextTokens, timeoutSeconds, hasApiKey: Boolean(apiKey) };
}

function assignedConnection<T extends StoredConnection>(connection: T, model?: string): T {
  return model && model !== connection.model
    ? { ...connection, model, contextTokens: 0 }
    : connection;
}

function publicSettings(library: ModelLibrary): LlmSettingsPublic {
  const { activeProfileId, enabled, autoRepair } = library;
  const connection = publicConnection(assignedConnection(activeProfile(library) ?? emptyConnection, library.routing?.generalModel));
  const profiles = library.profiles.map(profile => ({ ...publicConnection(profile), id: profile.id, name: profile.name }));
  return { ...connection, enabled, autoRepair, repairRetentionDays: library.repairRetentionDays ?? defaultRepairRetentionDays, activeProfileId, profiles, routing: library.routing ?? { advancedProfileId: null, rules: [] } };
}

function endpointValue(value: unknown): string {
  if (typeof value !== 'string')
    throw new CollectionError('INVALID_LLM_ENDPOINT');
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.length > MAX_ENDPOINT)
    throw new CollectionError('INVALID_LLM_ENDPOINT');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new CollectionError('INVALID_LLM_ENDPOINT');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new CollectionError('INVALID_LLM_ENDPOINT');
  if (url.search || url.hash) throw new CollectionError('INVALID_LLM_ENDPOINT');
  return trimmed;
}

function modelValue(value: unknown): string {
  if (typeof value !== 'string') throw new CollectionError('INVALID_LLM_MODEL');
  const trimmed = value.trim();
  if (trimmed.length > MAX_MODEL || /[\u0000-\u001f]/.test(trimmed))
    throw new CollectionError('INVALID_LLM_MODEL');
  return trimmed;
}

function headersValue(value: unknown): string {
  if (value === null) return '';
  if (typeof value !== 'string')
    throw new CollectionError('INVALID_LLM_HEADERS');
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length > MAX_HEADERS)
    throw new CollectionError('INVALID_LLM_HEADERS');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    throw new CollectionError('INVALID_LLM_HEADERS');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new CollectionError('INVALID_LLM_HEADERS');
  for (const [name, headerValue] of Object.entries(parsed)) {
    if (!/^[a-z0-9-]{1,64}$/i.test(name)) throw new CollectionError('INVALID_LLM_HEADERS');
    if (typeof headerValue !== 'string' || !headerValue || headerValue.length > 1024 || /[\r\n]/.test(headerValue))
      throw new CollectionError('INVALID_LLM_HEADERS');
  }
  return JSON.stringify(parsed);
}

function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new CollectionError('INVALID_SETTINGS');
  return value as Record<string, unknown>;
}

function boolValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function useProxyValue(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new CollectionError('INVALID_LLM_PROXY_OPTION');
  return value;
}

function protocolValue(value: unknown): LlmProtocol {
  const parsed = z.enum(llmProtocols).safeParse(value);
  if (!parsed.success) throw new CollectionError('INVALID_LLM_PROTOCOL');
  return parsed.data;
}

function keyValue(value: unknown): string | undefined {
  if (value === null) return undefined;
  if (typeof value !== 'string') throw new CollectionError('INVALID_LLM_API_KEY');
  const key = value.trim();
  if (key.length > MAX_API_KEY || /[\r\n]/.test(key))
    throw new CollectionError('INVALID_LLM_API_KEY');
  return key || undefined;
}

function sameOrigin(a: string, b: string): boolean {
  return Boolean(a && b && new URL(a).origin === new URL(b).origin);
}

function storedInteger(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : fallback;
}

function integerValue(
  value: unknown,
  min: number,
  max: number,
  code: string,
): number {
  const parsed = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new CollectionError(code);
  return parsed;
}


export function createLlmSettings(
  store: SettingsStore,
  client: LlmClient,
  getProxyUrl = () => store.get('proxy_url'),
  usage?: AiUsageService,
): LlmSettings {
  const legacyKeys = Object.values(KEYS);
  const keys = [LIBRARY_KEY, ...legacyKeys];
  let pendingUpdate = Promise.resolve();

  async function readLibrary(): Promise<ModelLibrary> {
    const saved = store.getMany
      ? await store.getMany(keys)
      : Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await store.get(key)])));
    if (saved[LIBRARY_KEY]) return JSON.parse(saved[LIBRARY_KEY]) as ModelLibrary;

    const profile: ModelProfile = {
      id: LEGACY_PROFILE_ID,
      name: '',
      endpoint: saved[KEYS.endpoint] ?? '',
      model: saved[KEYS.model] ?? '',
      apiKey: saved[KEYS.apiKey],
      headers: saved[KEYS.headers] ?? '',
      contextTokens: storedInteger(saved[KEYS.contextTokens], DEFAULT_CONTEXT_TOKENS, MIN_CONTEXT_TOKENS, MAX_CONTEXT_TOKENS),
      timeoutSeconds: storedInteger(saved[KEYS.timeoutSeconds], DEFAULT_TIMEOUT_SECONDS, MIN_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS),
      useProxy: saved[KEYS.useProxy] === 'true',
      protocol: saved[KEYS.protocol] === 'responses' ? 'responses' : 'chat-completions',
    };
    const hasProfile = hasConnection(profile);
    return {
      activeProfileId: hasProfile ? profile.id : null,
      profiles: hasProfile ? [profile] : [],
      enabled: saved[KEYS.enabled] === 'true',
      autoRepair: saved[KEYS.autoRepair] === 'true',
    };
  }

  async function persist(library: ModelLibrary) {
    const document = JSON.stringify(library);
    const retired = Object.fromEntries(legacyKeys.map(key => [key, null]));
    if (store.setMany) await store.setMany({ ...retired, [LIBRARY_KEY]: document });
    else await store.set(LIBRARY_KEY, document);
    return publicSettings(library);
  }

  function write<T>(change: (library: ModelLibrary) => T) {
    const operation = pendingUpdate.then(async () => {
      const library = await readLibrary();
      const result = change(library);
      const llm = await persist(library);
      return { llm, result };
    });
    pendingUpdate = operation.then(() => {}, () => {});
    return operation;
  }

  function findProfile(library: ModelLibrary, id: string): ModelProfile {
    const profile = library.profiles.find(profile => profile.id === id);
    if (!profile) throw new CollectionError('LLM_PROFILE_NOT_FOUND', '模型配置已删除，请刷新列表。');
    return profile;
  }

  async function get(): Promise<LlmSettingsPublic> {
    return publicSettings(await readLibrary());
  }

  async function getPrivate(profileId?: string, request: ModelRequest = {}): Promise<LlmSettingsPrivate> {
    const library = await readLibrary();
    const routing = library.routing ?? { advancedProfileId: null, rules: [] };
    const rule = request.usages?.map(usage => routing.rules.find(rule => rule.usage === usage)).find(Boolean);
    const selection = rule?.selection ?? request.purpose ?? 'general';
    if (rule && /^task:[^:]+(?::node:.+)?$/.test(rule.usage)) profileId = undefined;
    if (selection === 'decision' && !routing.decisionProfileId)
      throw new CollectionError('LLM_NOT_CONFIGURED', '请先配置决策模型。');
    const pinned = Boolean(profileId) || (selection !== 'general' && selection !== 'advanced' && selection !== 'decision');
    profileId ??= selection === 'decision' ? routing.decisionProfileId! : selection === 'advanced' ? routing.advancedProfileId ?? undefined
      : selection === 'general' ? undefined : selection;
    const profile = (profileId ? findProfile(library, profileId) : activeProfile(library)) ?? { ...emptyConnection, id: '', name: '' };
    const selectedModel = pinned ? undefined : selection === 'decision' ? routing.decisionModel : selection === 'advanced' && routing.advancedProfileId
      ? routing.advancedModel : routing.generalModel;
    const { id: _id, name: _name, ...connection } = assignedConnection(profile, selectedModel);
    return {
      ...connection,
      reasoningEffort: pinned ? undefined : selection === 'decision' ? routing.decisionReasoning
        : selection === 'advanced' && routing.advancedProfileId ? routing.advancedReasoning : routing.generalReasoning,
      ...(usage && { telemetry: { service: usage, context: { module: 'unclassified' as const, phase: 'unknown', operationId: randomUUID(), profileId: _id, profileName: _name } } }),
      hasApiKey: Boolean(connection.apiKey),
      enabled: library.enabled,
      autoRepair: library.autoRepair,
      proxyUrl: connection.useProxy ? await getProxyUrl() : undefined,
    };
  }

  function update(input: unknown): Promise<LlmSettingsPublic> {
    return write(library => {
      const value = objectValue(input);
      const current = activeProfile(library);
      library.enabled = boolValue(value.enabled, library.enabled);
      library.autoRepair = boolValue(value.autoRepair, library.autoRepair);
      if (value.repairRetentionDays !== undefined) {
        const days = repairRetentionDaysSchema.safeParse(value.repairRetentionDays);
        if (!days.success) throw new CollectionError('INVALID_ARGUMENT', '自动修复记录保留天数须为 1 到 36500 的整数。');
        library.repairRetentionDays = days.data;
      }
      const connection = connectionPatch(value, current ?? emptyConnection);
      if (library.enabled) requireConfigured(assignedConnection(connection, library.routing?.generalModel));
      if (current) Object.assign(current, connection);
      else if (hasConnection(connection)) {
        const id = randomUUID();
        library.profiles.push({ ...connection, id, name: '' });
        library.activeProfileId = id;
      }
    }).then(({ llm }) => llm);
  }

  function manage(input: unknown) {
    return write(library => {
      const parsed = llmProfileOperation.safeParse(input);
      if (!parsed.success) throw new CollectionError('INVALID_LLM_PROFILE', '模型配置无效，请检查表单。');
      const operation = parsed.data;
      if (operation.action === 'rule') {
        if (operation.selection === 'decision' && !library.routing?.decisionProfileId)
          throw new CollectionError('LLM_NOT_CONFIGURED', '请先配置决策模型。');
        if (operation.selection && operation.selection !== 'general' && operation.selection !== 'advanced' && operation.selection !== 'decision') requireConfigured(findProfile(library, operation.selection));
        const routing = library.routing ?? { advancedProfileId: null, rules: [] };
        routing.rules = routing.rules.filter(rule => rule.usage !== operation.usage);
        if (operation.selection) routing.rules.push({ usage: operation.usage, selection: operation.selection });
        library.routing = modelRouting.parse(routing);
        return;
      }
      if (operation.action === 'routing') {
        if (operation.routing.advancedModel && !operation.routing.advancedProfileId)
          throw new CollectionError('INVALID_LLM_PROFILE', '请选择高能力模型使用的连接。');
        if (operation.routing.decisionModel && !operation.routing.decisionProfileId)
          throw new CollectionError('INVALID_LLM_PROFILE', '请选择决策模型使用的连接。');
        if (!operation.routing.decisionProfileId && operation.routing.rules.some(rule => rule.selection === 'decision'))
          throw new CollectionError('INVALID_LLM_PROFILE', '请先移除使用决策模型的分配规则。');
        const ids = [operation.generalProfileId, operation.routing.advancedProfileId, operation.routing.decisionProfileId, ...operation.routing.rules.map(rule => rule.selection).filter(selection => selection !== 'general' && selection !== 'advanced' && selection !== 'decision')];
        for (const id of ids) if (id) requireSource(findProfile(library, id));
        const general = operation.generalProfileId ? findProfile(library, operation.generalProfileId) : activeProfile(library);
        requireConfigured(assignedConnection(general ?? emptyConnection, operation.routing.generalModel));
        if (operation.routing.advancedProfileId)
          requireConfigured(assignedConnection(findProfile(library, operation.routing.advancedProfileId), operation.routing.advancedModel));
        if (operation.routing.decisionProfileId)
          requireConfigured(assignedConnection(findProfile(library, operation.routing.decisionProfileId), operation.routing.decisionModel));
        if (operation.generalProfileId) library.activeProfileId = operation.generalProfileId;
        library.routing = operation.routing;
        return;
      }
      if (operation.action === 'save') {
        const current = operation.id ? findProfile(library, operation.id) : undefined;
        if (!current && library.profiles.length >= MAX_PROFILES)
          throw new CollectionError('LLM_PROFILE_LIMIT', '最多可保存 50 个模型配置。');
        const connection = connectionPatch(operation, current ?? emptyConnection);
        requireSource(connection);
        const profile = { ...connection, id: current?.id ?? randomUUID(), name: operation.name ?? current?.name ?? '' };
        if (current) Object.assign(current, profile);
        else library.profiles.push(profile);
        const active = activeProfile(library);
        if (!active?.endpoint) library.activeProfileId = profile.id;
        return profile.id;
      }

      const profile = findProfile(library, operation.id);
      if (operation.action === 'copy') {
        if (library.profiles.length >= MAX_PROFILES)
          throw new CollectionError('LLM_PROFILE_LIMIT', '最多可保存 50 个模型配置。');
        const copied = { ...profile, id: randomUUID(), name: operation.name ?? profile.name, model: operation.model === undefined ? profile.model : modelValue(operation.model) };
        requireSource(copied);
        library.profiles.push(copied);
        return copied.id;
      }
      if (operation.action === 'activate') {
        requireSource(profile);
        library.activeProfileId = profile.id;
        if (library.routing) delete library.routing.generalModel;
        return;
      }

      if (profile.id === library.activeProfileId) {
        const alternatives = library.profiles.filter(item => item.id !== profile.id && Boolean(item.endpoint));
        if (alternatives.length && !operation.replacementId)
          throw new CollectionError('LLM_PROFILE_REPLACEMENT_REQUIRED', '请选择一个接替的模型。');
        if (operation.replacementId) {
          const replacement = alternatives.find(({ id }) => id === operation.replacementId);
          if (!replacement) throw new CollectionError('INVALID_LLM_PROFILE', '接替的模型不可用，请重新选择。');
          library.activeProfileId = replacement.id;
        } else {
          library.activeProfileId = null;
          library.enabled = false;
        }
        if (library.routing) delete library.routing.generalModel;
      } else if (operation.replacementId) {
        throw new CollectionError('INVALID_LLM_PROFILE', '当前选中的模型已变更，请刷新列表。');
      }
      if (library.routing?.advancedProfileId === profile.id || library.routing?.decisionProfileId === profile.id || library.routing?.rules.some(rule => rule.selection === profile.id))
        throw new CollectionError('LLM_PROFILE_IN_USE', '模型仍被分配规则引用，请先调整模型分配。');
      library.profiles = library.profiles.filter(({ id }) => id !== profile.id);
    }).then(({ llm, result }) => ({ llm, ...(result ? { savedProfileId: result } : {}) }));
  }

  async function draftConnection(value: Record<string, unknown>): Promise<LlmSettingsPrivate> {
    const library = await readLibrary();
    const reference = llmProfileReference.safeParse(value.profileId);
    if (!reference.success) throw new CollectionError('INVALID_LLM_PROFILE', '模型配置无效。');
    const profile = reference.data === null ? undefined
      : reference.data === undefined ? activeProfile(library) : findProfile(library, reference.data);
    const current = profile ?? emptyConnection;
    const endpoint = 'endpoint' in value ? endpointValue(value.endpoint) : current.endpoint;
    const useProxy = 'useProxy' in value ? useProxyValue(value.useProxy) : current.useProxy;
    const sameConnection = sameConnectionOrigin(endpoint, current.endpoint);
    const apiKey = 'apiKey' in value ? keyValue(value.apiKey) : sameConnection ? current.apiKey : undefined;
    return {
      ...current,
      reasoningEffort: 'reasoningEffort' in value ? reasoningEffort.parse(value.reasoningEffort)
        : reference.data === undefined ? library.routing?.generalReasoning : undefined,
      ...(usage && { telemetry: { service: usage, context: { module: 'connection_test' as const, phase: 'basic', operationId: randomUUID(), profileId: profile?.id, profileName: profile?.name } } }),
      endpoint,
      model: 'model' in value ? modelValue(value.model) : assignedConnection(current, reference.data === undefined ? library.routing?.generalModel : undefined).model,
      headers: sameConnection ? current.headers : '',
      protocol: 'protocol' in value ? protocolValue(value.protocol) : current.protocol,
      useProxy,
      proxyUrl: useProxy ? await getProxyUrl() : undefined,
      apiKey,
      hasApiKey: Boolean(apiKey),
      enabled: library.enabled,
      autoRepair: library.autoRepair,
    };
  }

  async function discover(input: unknown) {
    return discoverModels(await draftConnection(objectValue(input ?? {})));
  }

  async function test(input: unknown): Promise<LlmTestResult> {
    const value = objectValue(input ?? {});
    const connection = await draftConnection(value);
    const { protocol } = connection;
    if (value.mode !== undefined && value.mode !== 'basic' && value.mode !== 'tools')
      throw new CollectionError('INVALID_LLM_TEST_MODE');
    requireConfigured(connection);
    const started = Date.now();
    const response = await client.chat({
      ...connection,
      messages: [
        {
          role: 'system',
          content:
            'You are a connection test. Follow the user instruction exactly.',
        },
        { role: 'user', content: 'Reply with OK.' },
      ],
      maxTokens: protocol === 'responses' ? 1024 : 256,
      temperature: 0,
      timeoutMs: 20_000,
    });
    // Exercise automatic selection and result-dependent continuation, not
    // only a forced call. Probe tools have no platform or external effects.
    if (value.mode !== 'basic') try {
      const challenge = randomUUID();
      const values: string[] = [];
      const toolSettings = { ...connection, ...usageScope(connection, { phase: 'tools' }) };
      const smoke = await streamText({
        model: sessionModel(toolSettings, randomUUID()),
        prepareStep: () => { if (toolSettings.telemetry) toolSettings.telemetry.context.logicalCallId = randomUUID(); return {}; },
        tools: {
          probe: tool({
            description: 'Channel compatibility probe. Returns the next value to send back.',
            inputSchema: z.object({ value: z.string() }),
            execute: async ({ value }) => {
              values.push(value);
              return values.length === 1
                ? { nextValue: challenge, instruction: 'Call probe again with nextValue, then reply OK.' }
                : { completed: values.length === 2 && value === challenge, instruction: 'Reply OK now. Do not call again.' };
            },
          }),
        },
        toolChoice: 'auto',
        messages: [{ role: 'user', content: 'Call probe with value "ok". Read its result and call it once more with the returned nextValue. After the second result reply OK, without more tool calls.' }],
        stopWhen: stepCountIs(3),
        maxOutputTokens: protocol === 'responses' ? 2048 : 1024,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(60_000),
        onError: () => {},
      });
      // A channel may answer 200 yet emit tool-call markup as plain text; that
      // breaks the agent loop silently. Require a real tool call before the
      // channel is accepted.
      const text = await smoke.text;
      const steps = await smoke.steps;
      if (values.length !== 2 || values[0] !== 'ok' || values[1] !== challenge ||
          !text.trim() || isSerializedToolCall(text) || steps.at(-1)?.toolCalls.length)
        throw new CollectionError(
          'LLM_CHANNEL_INCOMPATIBLE',
          '渠道未通过多步工具调用测试：需要自动调用工具、读取结果并继续调用，最后生成回复。基础连通不代表对话流程可用。',
        );
    } catch (error) {
      if (error instanceof CollectionError) throw error;
      throw new CollectionError(
        'LLM_CHANNEL_INCOMPATIBLE',
        '渠道不支持聊天所需的流式响应或工具调用；请确认该 endpoint 与模型兼容 OpenAI 的 streaming 与 tools 协议。',
      );
    }
    const secrets = [
      connection.apiKey ?? '',
      ...Object.values(JSON.parse(connection.headers || '{}') as Record<string, string>),
    ];
    return {
      ok: true,
      latencyMs: Date.now() - started,
      model: String(redact(response.model, secrets)),
      reply: String(redact(response.content, secrets)).slice(0, 120),
    };
  }
  return { get, getPrivate, update, manage, test, discover };
}
