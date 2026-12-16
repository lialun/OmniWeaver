import {z} from 'zod';
import {discoveryTools, dispatchName, dispatchDescription, dispatchSchema, dispatchTarget} from './tools/dispatch.ts';
import { usageScope } from './usage.ts';
import { taskSelectionSchema, type TaskSelection } from '../tasks/contracts.ts';
import { researchSelection, type ResearchSelection } from '../research/contracts.ts';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import {
  APICallError,
  JSONParseError,
  TypeValidationError,
  convertToModelMessages,
  generateText,
  jsonSchema,
  pipeAgentUIStreamToResponse,
  readUIMessageStream,
  streamText,
  toUIMessageStream,
  tool,
  ToolLoopAgent,
  wrapLanguageModel,
  type JSONSchema7,
  type LanguageModelUsage,
  type ToolSet,
  type ToolResultPart,
  type StreamTextOnErrorCallback,
  type StreamTextOnErrorRetryCallback,
  type UIMessage,
} from 'ai';
import { CollectionError } from '@omniweaver/collector-engine';
import { textPrefix } from '@omniweaver/runtime';
import type {
  CompactionRecord,
  ConversationStore,
} from '../persistence/conversation-store.ts';
import {
  getPlatformLanguage,
  type SettingsStore,
} from '../persistence/settings.ts';
import type { ModelInfo, ModelInfoService } from './llm/model-info.ts';
import { chatServiceDescription } from './tools/services.ts';
import { guardCatalogRead } from '../applications/catalog.ts';
import {loadGuidance} from './guidance.ts';
import { chatContext, readPrompt } from './context.ts';
import { sessionModel } from './llm/provider.ts';
import { isSerializedToolCall, toolProtocolRecovery } from './llm/tool-protocol.ts';
import type { LlmSettingsPrivate } from './llm/settings.ts';
import type { LlmSettings } from './llm/settings.ts';
import { redact } from './redaction.ts';
import type { OmniToolRegistry } from './tools/index.ts';
import { applicationReviewSummary, toolResourceUris } from './resources.ts';
import { publicToolError } from './tools/common.ts';
import type { TaskQuestionService } from '../tasks/questions.ts';

/**
 * Budget layers (industry practice; see docs/development.ts):
 * - rounds/tool calls are a generous safety backstop, not the primary stop
 * - identical repeated tool executions trigger the structured handoff
 * - token budget per task bounds runaway cost; wall clock via AbortSignal
 */
const MAX_ROUNDS = 40;
const MAX_TOOL_CALLS = 120;
const LOOP_REPEAT_LIMIT = 3;
// A turn includes model requests and host tools. The configured request timeout
// applies to each model request, while this bounds the whole tool loop.
const CHAT_TURN_TIMEOUT_MS = 10 * 60 * 1000;
/** Per-task token envelope; overridable per deployment. */
const TASK_TOKEN_BUDGET = Number(
  process.env.LLM_TASK_TOKEN_BUDGET ?? '2_000_000'.replace(/_/g, ''),
);

type ToolResultOutput = ToolResultPart['output'];

const MAX_HISTORY_MESSAGES = 80;
const DEFAULT_MAX_TOKENS = 262_144;
const COMPACT_KEEP_TOKENS = 15_000;
const HISTORY_OUTPUT_RESERVE_TOKENS = 4_096;
const MAX_TOOL_OUTPUT_CHARS = 48_000;

function stableKey(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a.localeCompare(b),
          ),
        )
      : item,
  );
}

function stepsUsedTokens(
  steps: Array<{ usage?: LanguageModelUsage }>,
): number {
  return steps.reduce(
    (sum, step) =>
      sum +
      (step.usage?.inputTokens ?? 0) +
      (step.usage?.outputTokens ?? 0),
    0,
  );
}

/** Provider "context too long" detection for the compact-retry recovery. */
export function isContextTooLong(error: unknown, depth = 0): boolean {
  if (!error || depth > 3) return false;
  const details = [
    error instanceof Error ? error.message : '',
    error instanceof Error ? error.name : typeof error,
    error instanceof APICallError ? (error.responseBody ?? '') : '',
    error instanceof CollectionError ? error.message : '',
  ].join('\n');
  if (
    /context (length|window)|context_length_exceeded|maximum context|prompt (is )?too long|too many tokens|reduce the length|request too large|exceeds? the maximum|input (length|tokens) exceed/i.test(
      details,
    )
  )
    return true;
  const cause = (error as unknown as { cause?: unknown }).cause;
  return isContextTooLong(cause, depth + 1);
}

/** CJK ideographs, kana and Hangul; roughly one token per character. */
const CJK_PATTERN =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u;

/**
 * Mixed-language token estimate without a model-specific tokenizer: dense CJK
 * text is about one token per character, latin text about 3.5 characters per
 * token. A fixed characters-per-token factor both overflows (CJK) and starves
 * (latin) the window, so estimate per message instead.
 */
export function estimateMessageTokens(message: {
  parts: Array<{ type: string }>;
}): number {
  return estimateTextTokens(JSON.stringify(message));
}

/** Replay token usage versus the per-turn history budget. */
export function computeUncoveredTokens(
  messages: AgentUIMessage[],
  budget: number,
): number {
  return (
    messages.reduce<number>(
      (sum, message) => sum + estimateMessageTokens(message),
      0,
    ) - budget
  );
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (const char of text) if (CJK_PATTERN.test(char)) cjk += 1;
  return cjk + Math.ceil((text.length - cjk) / 3.5);
}

/** Industry-default window (OpenAI/Anthropic-class) for unmatched models. */
const DEFAULT_WINDOW_TOKENS = 128_000;

/**
 * History replay budget, always in estimated tokens. Window precedence:
 * operator override, matched model metadata, then the industry-default
 * window. System prompt, output and a small safety margin are reserved
 * first; the remainder budgets history.
 */
function historyBudgetTokens(
  windowTokens: number,
  modelInfo: ModelInfo | undefined,
  systemPrompt: string,
): number {
  const window = windowTokens || modelInfo?.contextTokens || DEFAULT_WINDOW_TOKENS;
  const systemTokens = estimateTextTokens(systemPrompt);
  const outputReserve = modelInfo?.maxOutputTokens ?? 0;
  const usable =
    window - systemTokens - outputReserve - HISTORY_OUTPUT_RESERVE_TOKENS;
  return usable > 1_024 ? usable : 1_024;
}

// Start with compact discovery; describing a tool exposes its real schema on
// subsequent steps. The shared router remains available for existing clients.
const DIRECT_TOOLS = new Set([
  'platform_overview',
  'platform_applications_list',
  'platform_tools_find',
  'platform_runtime',
  'services_list',
  'platform_contract',
  'platform_tool_describe',
  'platform_errors',
  'skills_list',
  'skills_read',
  'settings_get',
]);

export interface ChatMetadata {
  purpose?: 'topic';
  model?: string;
  usage?: LanguageModelUsage;
  contextBytes?: number;
  skills?: string[];
  status?: 'running' | 'completed' | 'aborted' | 'failed';
  /** Safe failure reason for the web UI tooltip; never raw provider text. */
  error?: string;
  compaction?: boolean;
}
export type AgentUIMessage = UIMessage<ChatMetadata, { 'task-context': TaskSelection; 'research-context': ResearchSelection }>;

export interface AgentInput {
  /** Stable user-turn identity across transport loss. Also reserves a new conversation. */
  turnId?: string;
  purpose?: 'topic';
  researchContext?: ResearchSelection;
  taskContext?: TaskSelection;
  message: string;
  conversationId?: string;
  /** Re-run the existing last user message without appending another one. */
  retry?: boolean;
}

export interface UiAgentService {
  chat(input: AgentInput, signal?: AbortSignal): Promise<{
    conversationId: string;
    message: string;
    model: string;
    toolExecutions: Array<{ name: string; ok: boolean }>;
    usage?: LanguageModelUsage;
  }>;
  stream(
    input: AgentInput,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void>;
}
function taskContextForModel(part: { type: string; data: unknown }) {
  if (part.type === 'data-research-context') return {type:'text' as const,text:'[User selected research context] '+JSON.stringify(part.data)+'\nThis identifies the feedback target, not a verified fact or a grant. Read its actual task/run/candidate and content before proposing changes. Distinguish one-item judgment from a proposed general rule. Do not treat feedback submission as adopting a proposal.'};
  if (part.type !== 'data-task-context') return undefined;
  const adjustment = part.data && typeof part.data === 'object' &&
    'action' in part.data && part.data.action === 'adjust-workflow';
  return {
    type: 'text' as const,
    text: '[User selected task context] ' + JSON.stringify(part.data) +
      '\nRead the current task before editing. This is a UI reference, not execution evidence.' +
      (adjustment ? '\nUse the user’s requested outcome to review the whole workflow, including triggers, dependencies, inputs and outputs. Identify the affected steps and break the workflow change into coordinated step changes. Use any attached run as evidence and verify the resulting workflow against the requested outcome.' : ''),
  };
}
function safeAgentError(error: unknown): string {
  if (error instanceof CollectionError) return error.message;
  if (JSONParseError.isInstance(error) || TypeValidationError.isInstance(error))
    return '模型返回的响应格式不正确，请重试继续。';
  if (error instanceof APICallError) {
    if (error.statusCode === 200)
      return '模型返回的响应格式不正确，请重试继续。';
    if (error.statusCode === 401 || error.statusCode === 403)
      return '模型认证失败，请检查 API Key';
    if (error.statusCode === 404) return '模型或 Endpoint 不存在';
    if (error.statusCode === 429) return '模型请求频率受限，请稍后重试';
    return error.statusCode
      ? `模型请求失败（HTTP ${error.statusCode}）`
      : '模型请求失败';
  }
  if (error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message))
    return error.message;
  if (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  )
    return '模型请求超时';
  return 'AI 请求失败，请稍后重试';
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'text' in value)
    return String((value as { text?: unknown }).text ?? '');
  return '';
}

function storedMessage(
  value: unknown,
  role: 'system' | 'user' | 'assistant' | 'tool',
): AgentUIMessage | undefined {
  if (value && typeof value === 'object' && 'uiMessage' in value) {
    const candidate = (value as { uiMessage?: unknown }).uiMessage;
    if (
      candidate &&
      typeof candidate === 'object' &&
      typeof (candidate as { id?: unknown }).id === 'string' &&
      ((candidate as { role?: unknown }).role === 'user' ||
        (candidate as { role?: unknown }).role === 'assistant') &&
      Array.isArray((candidate as { parts?: unknown }).parts)
    )
      return candidate as AgentUIMessage;
  }
  if (role !== 'user' && role !== 'assistant') return undefined;
  const text = textOf(value);
  return {
    id: randomUUID(),
    role,
    parts: text ? [{ type: 'text', text }] : [],
  };
}

function boundedToolOutput(name:string, value: unknown, resources: string[] = [], limit=MAX_TOOL_OUTPUT_CHARS): unknown {
  if (value === undefined) return value;
  // Stable key order: the SDK serializes tool outputs into wire text with
  // JSON.stringify. Object key order would drift when a stored UIMessage is
  // parsed from the DB and re-serialized on later turns, breaking the
  // prompt-cache prefix, so normalize once at the boundary.
  const ordered = normalizeToolOutputKeys(value);
  try {
    const serialized = JSON.stringify(ordered);
    if (serialized === undefined) return value;
    if (serialized.length <= limit) return ordered;
    if (name === 'platform_applications_review') return applicationReviewSummary(ordered);
    return normalizeToolOutputKeys({
      ...toolReferences(ordered),
      truncated: true,
      originalChars: serialized.length,
      preview: textPrefix(serialized, limit),
      resources,
      hint: resources.length ? 'Read the full content with platform_resources_read({uri,offset,limit}). Follow nextOffset.' : 'Tool output was capped. Use pagination or a narrower query.',
    });
  } catch {
    return value;
  }
}

/** Keep committed object identifiers even when a large code field is capped. */
function toolReferences(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  const references: Record<string, string> = {};
  for (const key of ['id', 'taskId', 'runId', 'requestId', 'sourceId', 'connectionId', 'flowId', 'repairId']) {
    const reference = (value as Record<string, unknown>)[key];
    if (typeof reference === 'string' && /^[0-9a-f-]{36}$/i.test(reference)) references[key] = reference;
  }
  return references;
}

function normalizeToolOutputKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeToolOutputKeys);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => [key, normalizeToolOutputKeys(record[key])] as const);
    return Object.fromEntries(entries);
  }
  return value;
}

function isToolPart(part: AgentUIMessage['parts'][number]) {
  return part.type === 'dynamic-tool' || part.type.startsWith('tool-');
}

function compactHistoryMessage(
  message: AgentUIMessage,
): AgentUIMessage | undefined {
  // Reasoning is process state, not conversation evidence. Tool outputs keep
  // the exact bytes the model saw in the live turn: replaying a different
  // serialization would invalidate the prompt-cache prefix from that message
  // on, so history compaction must stay byte-stable with the live request.
  const parts = message.parts.filter((part) => part.type !== 'reasoning' &&
    !(part.type === 'text' && isSerializedToolCall(part.text)));
  if (message.role === 'assistant' && !parts.length) return undefined;
  return { ...message, parts };
}

function incompleteTurn(message: AgentUIMessage, finishReason?: string): CollectionError | undefined {
  const tools = message.parts.filter(isToolPart) as Array<{ state?: string }>;
  const lastTool = message.parts.findLastIndex(isToolPart);
  const finalText = message.parts.slice(lastTool + 1).some(part => part.type === 'text' && part.text.trim());
  if ((finishReason && finishReason !== 'stop') || tools.some(part => !['output-available', 'output-error', 'output-denied'].includes(part.state ?? '')) || !finalText)
    return new CollectionError('LLM_INCOMPLETE_TURN', '本轮未完整结束，尚有工具调用或最终答复未完成。已完成的操作已保留，请核对后继续。');
}

function buildTools(
  registry: OmniToolRegistry,
  conversationId: string,
  messages: AgentUIMessage[],
  userMessage: AgentUIMessage,
  operationId?: string,
  compact=false,
) {
  const tools: ToolSet = {};
  const available = new Set<string>([
    ...(compact ? discoveryTools : DIRECT_TOOLS),
    dispatchName,
  ]);
  // Offer at most one explicitly named instance tool. This only adds its
  // contract to the model context. The registry still validates every call.
  if (!compact) {
    const request = userMessage.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join(' ');
    const entries=registry.entries();
    for (const entry of entries) if (entry.direct) available.add(entry.name);
    const matches = entries.filter(({ name, title, release }) =>
      (name.startsWith('biz_') || Boolean(release)) &&
      (request.includes(name) || (title.length >= 2 && request.includes(title))),
    );
    if (matches.length === 1) available.add(matches[0].name);
  }
  const replay=new Set<string>(discoveryTools);
  function exposeContract(name: string) {
    if (compact) return;
    // Offer the concrete follow-up schemas only after reading the catalog or
    // the update plan. The registry still checks state, revision and approval.
    if (name === 'platform_applications_list') {
      available.add('platform_applications_change');
      available.add('platform_applications_review');
    }
    if (name === 'platform_applications_review') {
      available.add('platform_resources_read');
      available.add('platform_applications_upgrade');
    }
    if (!name.endsWith('_contract')) return;
    const group = registry.groups().find((group) => group.tools.includes(name));
    for (const member of group?.tools ?? []) available.add(member);
  }
  for (const message of messages)
    for (const part of message.parts) {
      if (
        !('state' in part) ||
        part.state !== 'output-available' ||
        !('input' in part)
      )
        continue;
      const executed =
        part.type === 'tool-platform_tool_call'
          ? (part.input as { name?: unknown })?.name
          : part.type === 'dynamic-tool'
            ? part.toolName
            : part.type.slice('tool-'.length);
      if (typeof executed === 'string'){
        exposeContract(executed);
        if(part.type!=='tool-platform_tool_call')replay.add(executed);
      }
      const name =
        part.type === 'tool-platform_tool_describe'
          ? (part.input as { name?: unknown })?.name
          : part.type === 'tool-platform_tool_call' &&
              (part.input as { name?: unknown })?.name ===
                'platform_tool_describe'
            ? (part.input as { input?: { name?: unknown } })?.input?.name
            : undefined;
      if (!compact && typeof name === 'string') available.add(name);
    }
  const imageCache = new Map<string, { data: string; mimeType: string }>();
  async function execute(name: string, input: unknown, signal?: AbortSignal) {
    try {
      // The stored user ID survives retry. The workflow store checks the
      // request per task and rejects reuse with different input or revision.
      if ((name.startsWith('biz_') || name === 'services_call') &&
          input && typeof input === 'object' && !Array.isArray(input) &&
          !Object.hasOwn(input, 'requestId')) {
        input = { ...input, requestId: userMessage.id };
      }
      const result = await registry.call(name, input, { authInfo: { clientId: `chat:${conversationId}` }, aiOperationId: operationId, signal });
      const priorSize=available.size;
      exposeContract(name);
      if (!compact && result.value && typeof result.value === 'object') {
        const described = name === 'platform_tool_describe'
          ? result.value
          : name === 'services_list' && 'item' in result.value
            ? result.value.item
            : undefined;
        if (described && typeof described === 'object' && 'name' in described &&
            typeof described.name === 'string') {
          available.add(described.name);
          // A workflow may have been published earlier in this same turn.
          install([described.name]);
        } else if (available.size!==priorSize) {
          install([...available].filter((key) => !Object.hasOwn(tools, key)));
        }
      }
      const resources=toolResourceUris(name,input,result.value);
      const value=boundedToolOutput(name,result.value,resources,compact&&resources.length?2048:MAX_TOOL_OUTPUT_CHARS);
      if (result.content.length) {
        for (const image of result.content) imageCache.set(image.assetId, image);
        // Store managed references, not binary image copies in the transcript.
        return { kind: 'platform-tool-result', value, images: result.content.map(image => ({ assetId: image.assetId, mimeType: image.mimeType })) };
      }
      return typeof value === 'string' ? value : JSON.stringify(value);
    } catch (error) {
      const safe = publicToolError(error);
      throw new CollectionError(safe.code, `${safe.code}: ${safe.message}`);
    }
  }
  async function toModelOutput({ output }: { output: unknown }): Promise<ToolResultOutput> {
    if (!output || typeof output !== 'object' || !('kind' in output) || output.kind !== 'platform-tool-result' || !('images' in output) || !Array.isArray(output.images) || !('value' in output))
      return { type: 'text', value: typeof output === 'string' ? output : JSON.stringify(output) };
    const value: Extract<ToolResultOutput, { type: 'content' }>['value'] = [{ type: 'text', text: JSON.stringify(output.value) }];
    for (const reference of output.images) {
      if (!reference || typeof reference !== 'object' || typeof reference.assetId !== 'string') continue;
      let image = imageCache.get(reference.assetId);
      if (!image) {
        try {
          const result = await registry.call('assets_get', { assetId: reference.assetId }, { authInfo: { clientId: `chat:${conversationId}` } });
          image = result.content[0];
        } catch (error) {
          if (!(error instanceof CollectionError) || error.code !== 'ASSET_NOT_FOUND') throw error;
          value.push({ type: 'text', text: `Image asset ${reference.assetId} is no longer available.` });
        }
      }
      if (image) value.push({ type: 'file', data: { type: 'data', data: image.data }, mediaType: image.mimeType });
    }
    return { type: 'content', value };
  }
  function install(names: string[]) {
    for (const definition of registry.definitions(names)) {
      const schema = { ...definition.inputSchema };
      delete schema.$schema;
      let description = definition.description;
      let pinnedRelease: string | undefined;
      if (definition.name.startsWith('biz_') && schema.properties && Array.isArray(schema.required)) {
        const properties = { ...(schema.properties as Record<string, unknown>) };
        // Bind the revision offered to the model. Never look up a newer
        // one at execution time or replace an explicit stale revision.
        const release = (properties.release as { const?: unknown })?.const;
        if (typeof release === 'string') pinnedRelease = release;
        delete properties.requestId;
        schema.properties = properties;
        schema.required = schema.required.filter(key => key !== 'requestId' && !(pinnedRelease && key === 'release'));
        description = chatServiceDescription(description);
      }
      tools[definition.name] = tool({
        description,
        inputSchema: jsonSchema(schema as JSONSchema7),
        execute: (input, { abortSignal }) => {
          const args = pinnedRelease && input && typeof input === 'object' && !Array.isArray(input)
            ? { release: pinnedRelease, ...input }
            : input;
          return execute(definition.name, args, abortSignal);
        },
        toModelOutput,
      });
    }
  }
  // History needs its tool serializers, even for currently hidden tools.
  // Avoid materializing the whole instance catalog on every turn.
  install([...new Set([...available, ...replay])]);
  const schema = z.toJSONSchema(dispatchSchema, { io: 'input' });
  delete schema.$schema;
  tools[dispatchName] = tool({
    description: dispatchDescription,
    inputSchema: jsonSchema(schema as JSONSchema7),
    toModelOutput,
    execute: async (input, { abortSignal }) => {
      const target = dispatchTarget(input);
      return execute(target.name, target.input, abortSignal);
    },
  });
  return { tools, activeTools: () => [...available].filter((name) => Object.hasOwn(tools, name)) };
}

function createAgent(
  settings: LlmSettingsPrivate,
  context: Awaited<ReturnType<typeof chatContext>>,
  prepared: ReturnType<typeof buildTools>,
  conversationId: string,
  modelInfo: ModelInfo | undefined,
  onProtocolFailure: (error: CollectionError) => void,
  onModelFailure: (error: unknown) => void,
) {
  const streamErrorHandler: StreamTextOnErrorRetryCallback = ({ error }) => {
    onModelFailure(error);
    console.warn(`AI request failed: ${safeAgentError(error)}`);
    if ((error instanceof APICallError && error.statusCode === 200) ||
        JSONParseError.isInstance(error) || TypeValidationError.isInstance(error))
      return { retry: true };
  };
  const modelSettings = { ...settings, ...usageScope(settings, { module: 'chat', phase: 'reply', conversationId }) };
  return new ToolLoopAgent({
    model: wrapLanguageModel({
      model: sessionModel(modelSettings, conversationId),
      middleware: [
        toolProtocolRecovery(onProtocolFailure),
        {
          specificationVersion: 'v4',
          transformParams: async ({ params }) => ({
            ...params,
            abortSignal: AbortSignal.any([
              ...(params.abortSignal ? [params.abortSignal] : []),
              AbortSignal.timeout(settings.timeoutSeconds * 1000),
            ]),
          }),
        },
      ],
    }),
    instructions: context.content,
    tools: prepared.tools,
    temperature: 0,
    maxOutputTokens: context.compact
      ? Math.min(
          modelInfo?.maxOutputTokens || 2048,
          2048,
          Math.max(
            128,
            Math.floor(
              (settings.contextTokens ||
                modelInfo?.contextTokens ||
                DEFAULT_WINDOW_TOKENS) / 5,
            ),
          ),
        )
      : modelInfo?.maxOutputTokens &&
          modelInfo.maxOutputTokens < DEFAULT_MAX_TOKENS
        ? modelInfo.maxOutputTokens
        : DEFAULT_MAX_TOKENS,
    maxRetries: 2,
    // ai@7.0.159 forwards streamText options but its Agent types omit retries
    // and retain observer-only onError. Bridge those two public callback types;
    // malformed-stream regressions verify buffering and the one-retry bound.
    // Opt into buffered tool parts and one callback-requested retry: a broken
    // provider stream cannot execute partial calls or replay completed steps.
    ...({ streamRetries: 0 } satisfies Pick<
      Parameters<typeof streamText>[0],
      'streamRetries'
    >),
    toolCallConcurrency: 1,
    // The SDK default logs the raw error, whose request/response body carries
    // the full prompt. Only the classified safe message may reach the logs.
    onError: streamErrorHandler as StreamTextOnErrorCallback &
      StreamTextOnErrorRetryCallback,
    prepareStep: ({ steps }) => {
      if (modelSettings.telemetry)
        modelSettings.telemetry.context.logicalCallId = randomUUID();
      onModelFailure(undefined);
      return forcesFinalStep(steps)
        ? { activeTools: [], toolChoice: 'none' }
        : { activeTools: prepared.activeTools() };
    },
    stopWhen: ({ steps }) => steps.length > MAX_ROUNDS,
  });

  // Pure function of the executed steps (no hidden state), so the loop and
  // its detector stay replay-safe and debuggable.
  function forcesFinalStep(steps: Array<{ toolCalls: Array<{ toolName: string; input: unknown }>; usage?: LanguageModelUsage }>): boolean {
    if (steps.length >= MAX_ROUNDS) return true;
    if (
      steps.reduce((total, step) => total + step.toolCalls.length, 0) >=
      MAX_TOOL_CALLS
    )
      return true;
    if (stepsUsedTokens(steps) >= TASK_TOKEN_BUDGET) return true;
    // Compare the complete call batch. Different multi-tool discovery steps
    // are progress; only repeating the same names and inputs is a loop.
    if (steps.length < LOOP_REPEAT_LIMIT) return false;
    const tail = steps.slice(-LOOP_REPEAT_LIMIT);
    if (tail.some((step) => step.toolCalls.length === 0)) return false;
    const signature = (step: { toolCalls: Array<{ toolName: string; input: unknown }>; usage?: LanguageModelUsage }) =>
      stableKey(step.toolCalls.map((call) => ({ name: call.toolName, input: call.input })));
    return tail.every(
      (step) => signature(step) === signature(tail[0]),
    );
  }
}

export function createUiAgentService(options: {
  applications?: import('../applications/catalog.ts').Applications;
  settings: LlmSettings;
  settingsStore: SettingsStore;
  conversations: ConversationStore;
  taskQuestions?: TaskQuestionService;
  tools: OmniToolRegistry;
  skillsRoot: string;
  promptsRoot?: import('../ai/context.ts').PromptSource;
  /** Model metadata (context window etc.); unmatched models keep defaults. */
  modelInfo?: ModelInfoService;
}): UiAgentService {
  const active = new Set<string>();

  async function storedHistory(conversationId: string) {
    const summary = await options.conversations.get(conversationId, 1, 0);
    if (!summary) throw new CollectionError('CONVERSATION_NOT_FOUND');
    const total = summary.messageCount;
    const record = await options.conversations.get(
      conversationId,
      Math.min(Math.max(total, 1), 200),
      Math.max(0, total - 200),
    );
    const items = (record?.messages ?? []).flatMap((message) => {
      const value = storedMessage(message.content, message.role);
      if (!value) return [];
      if (value.role === 'assistant' && (value.metadata?.compaction ||
          (value.parts.length === 1 && value.parts[0]?.type === 'text' && [
            'Compacted the conversation history. Continue the chat; use /compact anytime.',
            '已压缩对话历史。后续对话基于摘要继续；可随时输入 /compact 再次压缩。',
          ].includes(value.parts[0].text)))) return [];
      // Retain completed actions after an interruption; incomplete calls and
      // unverified reply text must not become replayed execution evidence.
      if (value.role === 'assistant' && value.metadata?.status && value.metadata.status !== 'completed') {
        value.parts = value.parts.filter(part =>
          (part.type === 'dynamic-tool' || part.type.startsWith('tool-')) &&
          (part as { state?: string }).state === 'output-available');
        if (!value.parts.length) return [];
      }
      const compact = compactHistoryMessage(value);
      return compact
        ? [{ sequence: message.sequence, message: compact }]
        : [];
    });
    return { summary, compaction: summary.compaction, items };
  }

  async function history(
    conversationId: string,
    budget: number,
    questionMessageId?: string,
  ): Promise<AgentUIMessage[]> {
    // Per-message token estimates computed once (pi-style single-pass
    // budgeting) and reused by trimming, replay accounting and compaction.
    const { compaction, items } = await storedHistory(conversationId);
    const covered = compaction?.coveredSequence ?? 0;
    // Compaction replaces the covered prefix with a summary placeholder.
    const replay: Array<{ message: AgentUIMessage; tokens: number }> = [];
    if (compaction && covered > 0) {
      const placeholderMessage: AgentUIMessage = {
        id: 'compaction-summary',
        role: 'user',
        parts: [{ type: 'text', text: compactSummaryMessage(compaction) }],
      };
      replay.push({
        message: placeholderMessage,
        tokens: estimateMessageTokens(placeholderMessage),
      });
    }
    for (const item of items.filter((entry) => entry.sequence > covered))
      replay.push({
        message: item.message,
        tokens: estimateMessageTokens(item.message),
      });

    let start = replay.length;
    let used = 0;
    while (start > 0 && replay.length - start < MAX_HISTORY_MESSAGES) {
      if (used + replay[start - 1].tokens > budget) break;
      used += replay[start - 1].tokens;
      start -= 1;
    }
    // Never start inside an exchange and never produce an empty replay: the
    // replay begins at the latest stored user message (the summary
    // placeholder counts as a user message).
    // Nothing fits: keep the newest exchange (the replay must never be
    // empty and must begin at a user message).
    if (start === replay.length && replay.length) {
      let boundary = replay.length - 1;
      while (boundary > 0 && replay[boundary].message.role !== 'user')
        boundary -= 1;
      start = boundary;
    } else if (
      start < replay.length &&
      replay[start].message.role !== 'user' &&
      replay[start].message.id !== questionMessageId
    ) {
      // Trimmed inside an exchange: move forward to the next user boundary.
      let boundary = start;
      while (
        boundary < replay.length &&
        replay[boundary].message.role !== 'user'
      )
        boundary += 1;
      if (boundary < replay.length) start = boundary;
      else {
        // The latest assistant may itself exceed the budget. Keep its user
        // boundary (including a compaction summary) rather than replay an
        // orphaned assistant/tool result with its request silently removed.
        while (start > 0 && replay[start].message.role !== 'user') start -= 1;
      }
    }
    // Degenerate empty store: return [] and let the caller fall back.
    if (!replay.length) return [];
    return replay.slice(start).map((item) => item.message);
  }

  function compactSummaryMessage(compaction: CompactionRecord): string {
    // The placeholder is language-neutral: the summary was written in the
    // platform language when it was generated.
    return `## 会话摘要（已压缩）\n\n以下摘要是本会话前半部分的浓缩记录；新消息接续其后。\n\n${compaction.summary}`;
  }

  /** Single bilingual compact text source (receipt + nothing-to-do). */
  function compactText(
    kind: 'receipt' | 'nothing',
    state: { explicit: boolean; language: string },
  ): string {
    const english = state.explicit && state.language === 'en';
    if (kind === 'nothing')
      return english ? 'Nothing to compact yet.' : '当前对话没有可压缩的历史。';
    return english
      ? 'Compacted the conversation history. Continue the chat; use /compact anytime.'
      : '已压缩对话历史。后续对话基于摘要继续；可随时输入 /compact 再次压缩。';
  }

  function transcriptText(message: AgentUIMessage): string {
    const chunks: string[] = [];
    for (const part of message.parts) {
      if (part.type === 'text') chunks.push(part.text);
      else if (part.type === 'data-task-context') chunks.push('[Selected task context] ' + JSON.stringify(part.data));
      else if (part.type === 'data-research-context') chunks.push('[Selected research context] ' + JSON.stringify(part.data));
      else if (isToolPart(part)) {
        const toolPart = part as { toolName?: string; input?: unknown; output?: unknown; state?: string };
        let output = toolPart.output;
        if (typeof output === 'string') {
          try { output = JSON.parse(output); } catch { /* A text result remains text. */ }
        }
        chunks.push(
          `[tool ${toolPart.toolName ?? part.type.slice('tool-'.length)}${
            toolPart.input
              ? ` ${textPrefix(JSON.stringify(toolPart.input), 200)}`
              : ''
          }]${toolPart.state === 'output-available' ? `\n[executed result] ${JSON.stringify(toolReferences(output))} ${textPrefix(JSON.stringify(toolPart.output) ?? 'null', 4_000)}` : ''}`,
        );
      }
    }
    return textPrefix(chunks.join('\n'), 12_000);
  }

  function summaryInstruction(
    english: boolean,
    priorSummary: string | null,
  ): string {
    const prior = priorSummary
      ? `${english
          ? 'Earlier summary (continue from it):'
          : '此前摘要（在其基础上增量衔接）：'}\n${priorSummary}\n\n`
      : '';
    return `${prior}${english
      ? 'Compact the conversation history below into a structured summary so another assistant can take over. Include these sections (write "none" when empty): Objective & requirements; Key decisions; Completed; In progress; Next steps; Failures & lessons; Sources & configuration involved. Preserve concrete identifiers (source ids, repair ids, error codes). Do not invent anything; at most 600 words. Output only the summary.'
      : '请把下面的对话历史压缩成一份结构化摘要，让另一个助手可以接手当前任务。只输出摘要本身，不要添加任何评论。必须包含以下小节（无内容写"无"）：\n## 目标与需求\n## 关键决策\n## 已完成\n## 进行中\n## 下一步\n## 失败与教训\n## 涉及的来源与配置\n规则：保留具体标识符（来源 id、修复 id、错误码等）；不要编造；不超过 600 字。'}`;
  }

  async function runCompaction(
    conversationId: string,
    {
      reason,
      settings,
      keepTokens,
      announce = true,
      signal,
      beforeMessageId,
    }: {
      reason: 'manual' | 'auto' | 'recovery';
      settings: LlmSettingsPrivate;
      /** Verbatim recent tail preserved beside the summary. */
      keepTokens: number;
      announce?: boolean;
      signal?: AbortSignal;
      /** Leave an already admitted incoming turn outside automatic summaries. */
      beforeMessageId?: string;
    },
  ): Promise<{ ok: boolean; receipt: string }> {
    const state = await getPlatformLanguage(options.settingsStore);
    const stored = await storedHistory(conversationId);
    const covered = stored.compaction?.coveredSequence ?? 0;
    const priorSummary = stored.compaction?.summary ?? null;
    // Per-message token estimates (computed once), then the single keep-tail
    // walk that every trigger shares: summarize the older prefix, keep a
    // recent verbatim tail (manual /compact and context-overflow recovery
    // keep nothing — the operator asked for it / the provider rejected the
    // full request, so everything must fit).
    const boundary = beforeMessageId
      ? stored.items.find((item) => item.message.id === beforeMessageId)
          ?.sequence
      : undefined;
    const eligible = stored.items.filter(
      (item) =>
        item.sequence > covered &&
        (boundary === undefined || item.sequence < boundary),
    );
    const working = eligible.map((item) => ({
      message: item.message,
      tokens: estimateMessageTokens(item.message),
    }));
    let keepStart = working.length;
    if (keepTokens > 0) {
      let kept = 0;
      for (let index = working.length - 1; index >= 0; index -= 1) {
        if (kept + working[index].tokens > keepTokens) break;
        kept += working[index].tokens;
        keepStart = index;
      }
    }
    const toSummarize = working.slice(0, keepStart);
    const english = state.explicit && state.language === 'en';
    if (!toSummarize.length)
      return {
        ok: false,
        receipt: compactText('nothing', {
          explicit: state.explicit,
          language: state.language,
        }),
      };
    const coveredSequence = Math.max(
      covered,
      ...eligible.slice(0, toSummarize.length).map((item) => item.sequence),
    );
    const transcript = toSummarize
      .map(
        (working_item) => `[history] ${transcriptText(working_item.message)}`,
      )
      .join('\n');
    signal?.throwIfAborted();
    const raw = await generateText({
      model: sessionModel(
        {
          ...settings,
          ...usageScope(settings, {
            module: 'chat',
            phase: 'compaction',
            conversationId,
            trigger: reason,
            logicalCallId: randomUUID(),
          }),
        },
        conversationId,
      ),
      messages: [
        {
          role: 'user',
          content: `${summaryInstruction(english, priorSummary)}\n\n=== ${
            english ? 'conversation history' : '对话历史'
          } ===\n${transcript}`,
        },
      ],
      temperature: 0,
      abortSignal: signal
        ? AbortSignal.any([
            signal,
            AbortSignal.timeout(settings.timeoutSeconds * 1000),
          ])
        : AbortSignal.timeout(settings.timeoutSeconds * 1000),
    });
    // The summary response bypasses request-cache bookkeeping on purpose
    // (single generate call); nothing else persists it.
    if (
      ['length', 'content-filter', 'tool-calls', 'error'].includes(
        raw.finishReason,
      )
    )
      throw new CollectionError(
        'LLM_INCOMPLETE_RESPONSE',
        '模型未返回完整摘要，请重试压缩。',
      );
    const summaryText = String(
      redact(raw.text.trim(), [settings.apiKey ?? '']),
    );
    if (
      !summaryText ||
      summaryText.length > 8_000 ||
      !summaryText.isWellFormed()
    )
      throw new CollectionError(
        'LLM_INVALID_RESPONSE',
        '模型摘要不符合保存要求，请重试压缩。',
      );
    const record: CompactionRecord = {
      summary: summaryText,
      coveredSequence,
      model: settings.model,
      updatedAt: new Date().toISOString(),
    };
    signal?.throwIfAborted();
    await options.conversations.setCompaction(conversationId, record);
    const receipt = compactText('receipt', {
      explicit: state.explicit,
      language: state.language,
    });
    if (announce)
      await options.conversations.append(conversationId, 'assistant', {
        uiMessage: {
          id: randomUUID(),
          role: 'assistant',
          parts: [{ type: 'text', text: receipt }],
          metadata: {
            model: settings.model,
            status: 'completed',
            compaction: true,
          },
        } satisfies AgentUIMessage,
      });
    return { ok: true, receipt };
  }

  async function persistReceipt(
    conversationId: string,
    receipt: string,
    metadata: ChatMetadata,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const messageId = randomUUID();
    await options.conversations.upsert(
      conversationId,
      'assistant',
      {
        uiMessage: {
          id: messageId,
          role: 'assistant',
          parts: [{ type: 'text', text: receipt }],
          metadata,
        } satisfies AgentUIMessage,
      },
      messageId,
    );
    return {
      kind: 'receipt' as const,
      conversationId,
      receipt,
      messageId,
      model: metadata.model ?? '',
    };
  }

  async function prepare(input: AgentInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      typeof input.message !== 'string' ||
      !input.message.isWellFormed() ||
      (input.retry !== undefined && typeof input.retry !== 'boolean')
    )
      throw new CollectionError('INVALID_ARGUMENT', '对话参数不合法');
    if (options.applications && !options.applications.enabled('chat'))
      throw new CollectionError('APPLICATION_DISABLED');
    if (input.purpose !== undefined && input.purpose !== 'topic')
      throw new CollectionError('INVALID_ARGUMENT', '对话用途不合法');
    const researchContext =
      input.researchContext === undefined
        ? undefined
        : researchSelection.safeParse(input.researchContext);
    if (researchContext && !researchContext.success)
      throw new CollectionError('INVALID_ARGUMENT', '来源反馈上下文不合法');
    const selection =
      input.taskContext === undefined
        ? undefined
        : taskSelectionSchema.safeParse(input.taskContext);
    if (selection && !selection.success)
      throw new CollectionError('INVALID_ARGUMENT', '任务上下文不合法');
    const message = input.message?.trim();
    if (!message || message.length > 32_000)
      throw new CollectionError('INVALID_ARGUMENT', '消息为空或过长');
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (
      (input.turnId !== undefined && !uuid.test(input.turnId)) ||
      (input.conversationId !== undefined && !uuid.test(input.conversationId))
    )
      throw new CollectionError('INVALID_ARGUMENT', '对话请求标识不合法');
    const turnId = input.turnId?.toLowerCase();
    let conversationId = input.conversationId?.toLowerCase() ?? turnId;
    if (conversationId && active.has(conversationId))
      throw new CollectionError('CONVERSATION_BUSY');
    let ownsLock = Boolean(conversationId);
    if (conversationId) active.add(conversationId);
    let started = false;
    try {
      let savedConversation = conversationId
        ? await options.conversations.get(conversationId, 1, 0)
        : undefined;
      if (input.conversationId && !savedConversation)
        throw new CollectionError('CONVERSATION_NOT_FOUND');
      if (savedConversation?.kind === 'auto_repair')
        throw new CollectionError(
          'INVALID_ARGUMENT',
          '修复记录不能作为交互对话继续',
        );
      const purpose = input.purpose ?? savedConversation?.purpose;
      const compactCommand = message === '/compact';
      const linkedQuestion = Boolean(
        !compactCommand &&
        savedConversation &&
        conversationId &&
        (await options.taskQuestions?.ownsConversation(conversationId)),
      );
      const settings = await options.settings
        .getPrivate(undefined, { usages: ['chat'] })
        .catch((error) => {
          if (
            linkedQuestion &&
            error instanceof CollectionError &&
            ['LLM_NOT_CONFIGURED', 'LLM_PROFILE_NOT_FOUND'].includes(error.code)
          )
            return undefined;
          throw error;
        });
      if ((!settings?.endpoint || !settings.model) && !linkedQuestion)
        throw new CollectionError('LLM_NOT_CONFIGURED', '请先配置 AI 模型');
      const proposedUser: AgentUIMessage = {
        id: turnId ?? randomUUID(),
        role: 'user',
        parts: [
          {
            type: 'text',
            text: String(redact(message, [settings?.apiKey ?? ''])),
          },
        ],
      };
      if (selection?.success)
        proposedUser.parts.push({
          type: 'data-task-context',
          data: selection.data,
        });
      if (researchContext?.success)
        proposedUser.parts.push({
          type: 'data-research-context',
          data: researchContext.data,
        });
      if (purpose) proposedUser.metadata = { purpose };
      async function reconcileUser(id: string) {
        const recorded = turnId
          ? await options.conversations.getUiMessage(id, turnId)
          : undefined;
        const recordedUser =
          recorded && storedMessage(recorded.content, recorded.role);
        if (
          recorded &&
          (recorded.conversationId !== id ||
            recordedUser?.role !== 'user' ||
            stableKey(recordedUser.parts) !==
              stableKey(redact(proposedUser.parts)) ||
            recordedUser.metadata?.purpose !== purpose)
        )
          throw new CollectionError(
            'CONVERSATION_MESSAGE_CONFLICT',
            '同一请求的内容或上下文已改变，请保留草稿并重新发送。',
          );
        let retryUser: AgentUIMessage | undefined;
        if (recordedUser || (input.retry && input.conversationId && !turnId)) {
          const previous = (await storedHistory(id)).items.map(
            (item) => item.message,
          );
          const last = previous.at(-1);
          retryUser = previous.findLast((item) => item.role === 'user');
          if (
            recordedUser &&
            (!input.retry ||
              savedConversation?.status === 'completed' ||
              retryUser?.id !== turnId ||
              (last?.role !== 'user' &&
                last?.metadata?.status !== 'failed' &&
                last?.metadata?.status !== 'aborted'))
          )
            throw new CollectionError(
              'CONVERSATION_TURN_RECORDED',
              '此请求已有保存记录，请查看结果后继续。',
            );
          if (
            !retryUser ||
            !last ||
            (last.role !== 'user' &&
              last.metadata?.status !== 'failed' &&
              last.metadata?.status !== 'aborted')
          )
            throw new CollectionError('CONVERSATION_NOT_RETRYABLE');
        }
        return retryUser;
      }
      let retryUser: AgentUIMessage | undefined;
      let questionReplyMessage: AgentUIMessage | undefined;
      if (linkedQuestion && conversationId) {
        retryUser = await reconcileUser(conversationId);
        signal?.throwIfAborted();
        await options.conversations.finish(conversationId, 'running');
        started = true;
        signal?.throwIfAborted();
        questionReplyMessage = retryUser ?? proposedUser;
        if (!retryUser)
          await options.conversations.append(conversationId, 'user', {
            uiMessage: questionReplyMessage,
          });
        const captured = await options.taskQuestions!.captureReply(
          conversationId,
          questionReplyMessage.id,
        );
        if (!captured)
          throw new CollectionError(
            'TASK_NOT_FOUND',
            '待确认问题已移除，请刷新工作流。',
          );
      }
      const state = await getPlatformLanguage(options.settingsStore);
      if (!settings?.endpoint || !settings.model) {
        return await persistReceipt(
          conversationId!,
          state.explicit && state.language === 'en'
            ? 'Your reply has been saved.'
            : '回复已保存。',
          { status: 'completed' },
          signal,
        );
      }
      const modelInfo = options.modelInfo?.peek(settings.model);
      void options.modelInfo?.refreshIfStale().catch(() => {});
      const verifyCatalog = guardCatalogRead(options.applications);
      const guidance=await loadGuidance(options.settingsStore,options.applications?.methodBodies);
      const windowTokens=settings.contextTokens||modelInfo?.contextTokens||DEFAULT_WINDOW_TOKENS;
      const context = await chatContext(
        options.skillsRoot,
        options.promptsRoot,
        state,
        guidance,
        content=>estimateTextTokens(content)>windowTokens/2,
        options.applications,
      );
      if (purpose === 'topic') {
        context.content +=
          '\n\n' + (await readPrompt('topic', options.promptsRoot, guidance));
        context.bytes = Buffer.byteLength(context.content);
      }
      verifyCatalog();
      if (questionReplyMessage) {
        context.content +=
          '\n\nThis conversation contains a workflow question. The native user reply is already durably recorded for that workflow. A reply may be a clarification or an unknown answer, not confirmed identity. Answer the user normally; do not edit workflows or repeat external effects just to acknowledge a reply. Existing extracted text evidence is available in the question; do not recognize its images again unless the user requests it or identifies missing visual evidence. The workflow determines interpretation and continuation from the stored reply.';
        context.bytes = Buffer.byteLength(context.content);
      }
      // A host question can precede the first user message. Retain that known
      // persisted anchor when it fits, without changing ordinary chat replay.
      const questionMessage =
        questionReplyMessage && savedConversation?.messages[0];
      const questionMessageId =
        questionMessage?.role === 'assistant'
          ? storedMessage(questionMessage.content, questionMessage.role)?.id
          : undefined;
      // History budget: reserve system prompt, output and margin from the
      // window. Always token-estimated; matched metadata or the
      // industry-default window supplies the capacity.
      const historyBudget = historyBudgetTokens(
        settings.contextTokens,
        modelInfo,
        context.content,
      );
      if (!savedConversation) {
        try {
          const created = await options.conversations.create({
            ...(conversationId ? { id: conversationId } : {}),
            kind: 'internal_chat',
            title: textPrefix(
              String(redact(message, [settings.apiKey ?? ''])),
              80,
            ),
          });
          conversationId = created.id;
        } catch (error) {
          if (
            !(error instanceof CollectionError) ||
            error.code !== 'CONVERSATION_ALREADY_EXISTS' ||
            !conversationId
          )
            throw error;
          savedConversation = await options.conversations.get(
            conversationId,
            1,
            0,
          );
          if (!savedConversation || savedConversation.kind !== 'internal_chat')
            throw new CollectionError('CONVERSATION_MESSAGE_CONFLICT');
        }
      }
      if (!conversationId) throw new CollectionError('CONVERSATION_NOT_FOUND');
      if (!ownsLock) {
        if (active.has(conversationId))
          throw new CollectionError('CONVERSATION_BUSY');
        active.add(conversationId);
        ownsLock = true;
      }
      if (!questionReplyMessage)
        retryUser = await reconcileUser(conversationId);
      Object.assign(
        settings,
        usageScope(settings, {
          module: 'chat',
          phase: 'reply',
          operationId: randomUUID(),
          conversationId,
          trigger: input.retry ? 'retry' : 'manual',
        }),
      );
      // Manual /compact runs inline against the stored history. It only
      // requires an existing conversation with messages to summarize.
      signal?.throwIfAborted();
      if (!started) {
        await options.conversations.finish(conversationId, 'running');
        started = true;
      }
      let compactReceipt: string | undefined;
      if (compactCommand) {
        const compacted = await runCompaction(conversationId, {
          reason: 'manual',
          settings,
          keepTokens: 0,
          announce: false,
          signal,
        });
        compactReceipt = compacted
          ? compacted.receipt
          : compactText('nothing', {
              explicit: state.explicit,
              language: state.language,
            });
      } else {
        // Auto compaction: budget trimming is about to drop real user
        // messages that the current summary does not cover. Compact once and
        // reload; if it still cannot fit, proceed with trimmed replay.
        const budget = historyBudgetTokens(
          settings.contextTokens,
          modelInfo,
          context.content,
        );
        const first = await history(
          conversationId,
          budget,
          questionMessageId || undefined,
        );
        if (computeUncoveredTokens(first, budget) > 0) {
          // Auto compaction is best effort: a channel that rejects the
          // summary request must never take the whole chat down. The trimmed
          // replay (sliding window) continues exactly as before compaction
          // existed.
          try {
            await runCompaction(conversationId, {
              reason: 'auto',
              settings,
              keepTokens: COMPACT_KEEP_TOKENS,
              signal,
              beforeMessageId:
                questionReplyMessage && !retryUser
                  ? questionReplyMessage.id
                  : undefined,
            });
          } catch {
            // keep going with the trimmed replay
          }
        }
      }
      // Window precedence: operator override, then matched model metadata.
      // `historyBudget` above is already the effective replay budget.
      signal?.throwIfAborted();
      const existing = await history(
        conversationId,
        historyBudget,
        questionMessageId || undefined,
      );
      let messages: AgentUIMessage[];
      let userMessage: AgentUIMessage;
      if (questionReplyMessage || retryUser) {
        userMessage = questionReplyMessage ?? retryUser!;
        messages = existing.some((item) => item.id === userMessage.id)
          ? existing
          : [...existing, userMessage];
      } else {
        userMessage = proposedUser;
        await options.conversations.append(conversationId, 'user', {
          uiMessage: userMessage,
        });
        messages = [...existing, userMessage];
      }
      if (compactReceipt !== undefined) {
        return await persistReceipt(
          conversationId,
          compactReceipt,
          { model: settings.model, status: 'completed', compaction: true },
          signal,
        );
      }
      const tools = buildTools(
        options.tools,
        conversationId,
        messages,
        userMessage,
        settings.telemetry?.context.operationId,
        context.compact,
      );
      let protocolFailure: CollectionError | undefined;
      let modelFailure: unknown;
      return {
        kind: 'agent' as const,
        conversationId,
        settings: settings,
        context,
        messages,
        tools: tools.tools,
        agent: createAgent(
          settings,
          context,
          tools,
          conversationId,
          modelInfo,
          (error) => {
            protocolFailure = error;
          },
          (error) => {
            modelFailure = error;
          },
        ),
        protocolFailure: () => protocolFailure,
        modelFailure: () => modelFailure,
      };
    } catch (error) {
      try {
        if (conversationId && started)
          await options.conversations
            .finish(conversationId, signal?.aborted ? 'aborted' : 'failed')
            .catch(() =>
              console.error('Conversation failure status could not be saved.'),
            );
      } finally {
        if (conversationId && ownsLock) active.delete(conversationId);
      }
      throw error;
    }
  }

  function metadata(
    settings: LlmSettingsPrivate,
    context: Awaited<ReturnType<typeof chatContext>>,
    usage: LanguageModelUsage | undefined,
    status: ChatMetadata['status'],
  ): ChatMetadata {
    return {
      model: settings.model,
      ...(usage ? { usage } : {}),
      contextBytes: context.bytes,
      skills: context.skills,
      status,
    };
  }

  return {
    async chat(input, signal) {
      const turnSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(CHAT_TURN_TIMEOUT_MS)]) : AbortSignal.timeout(CHAT_TURN_TIMEOUT_MS);
      const prepared = await prepare(input, turnSignal);
      if (prepared.kind === 'receipt') {
        await options.conversations.finish(prepared.conversationId, 'completed').finally(() => active.delete(prepared.conversationId));
        return {
          conversationId: prepared.conversationId,
          message: prepared.receipt,
          model: prepared.model,
          toolExecutions: [],
        };
      }
      let recoveryUsed = false;
      let responseMessage: AgentUIMessage | undefined;
      try {
        turnSignal.throwIfAborted();
        const messages = await convertToModelMessages(prepared.messages, { tools: prepared.tools, convertDataPart: taskContextForModel });
        const result = await prepared.agent.stream({
          messages,
          abortSignal: turnSignal,
        });
        for await (const update of readUIMessageStream<AgentUIMessage>({
          stream: toUIMessageStream({
            stream: result.fullStream,
            originalMessages: prepared.messages,
            generateMessageId: () => randomUUID(),
            sendReasoning: true,
            onError: safeAgentError,
            onStepEnd: async ({ responseMessage: message }) => {
              await options.conversations.upsert(prepared.conversationId, 'assistant', {
                uiMessage: { ...message, metadata: { ...message.metadata, status: 'running' } },
              }, message.id);
            },
          }),
        })) responseMessage = update;
        const text = (await result.text).trim();
        const protocolError = prepared.protocolFailure();
        if (protocolError) throw protocolError;
        if (responseMessage) {
          const incomplete = incompleteTurn(responseMessage, await result.finishReason);
          if (incomplete) throw incomplete;
        }
        if (!text || !responseMessage)
          throw new CollectionError('LLM_INVALID_RESPONSE', '模型没有返回内容');
        const safe = String(redact(text, [prepared.settings.apiKey ?? '']));
        const chatMetadata = metadata(prepared.settings, prepared.context, await result.totalUsage, 'completed');
        await options.conversations.upsert(
          prepared.conversationId,
          'assistant',
          {
            uiMessage: {
              ...responseMessage,
              role: 'assistant',
              parts: responseMessage.parts.map((part) =>
                part.type === 'text'
                  ? {
                      ...part,
                      text: String(
                        redact(part.text, [prepared.settings.apiKey ?? '']),
                      ),
                    }
                  : part,
              ),
              metadata: chatMetadata,
            } satisfies AgentUIMessage,
          },
          responseMessage.id,
        );
        await options.conversations.finish(
          prepared.conversationId,
          'completed',
        );
        const steps = await result.steps;
        const failed = new Set(
          steps.flatMap((step) =>
            step.content.flatMap((part) =>
              part.type === 'tool-error' ? [part.toolCallId] : [],
            ),
          ),
        );
        const totalUsage = await result.totalUsage;
        return {
          conversationId: prepared.conversationId,
          message: safe,
          model: prepared.settings.model,
          ...(totalUsage ? { usage: totalUsage } : {}),
          toolExecutions: steps.flatMap((step) =>
            step.toolCalls.map((call) => ({
              name: call.toolName,
              ok: !failed.has(call.toolCallId),
            })),
          ),
        };
      } catch (error) {
        error = prepared.protocolFailure() ?? error;
        if (error instanceof Error && error.name === 'AI_NoOutputGeneratedError' && prepared.modelFailure()) error = prepared.modelFailure();
        const status = signal?.aborted ? 'aborted' : 'failed';
        const failedMessage: AgentUIMessage = responseMessage ?? { id: randomUUID(), role: 'assistant', parts: [] };
        await options.conversations.upsert(prepared.conversationId, 'assistant', {
          uiMessage: { ...failedMessage, metadata: { ...failedMessage.metadata, status, error: safeAgentError(error) } },
        }, failedMessage.id);
        await options.conversations.finish(prepared.conversationId, status);
        if (signal?.aborted) throw new CollectionError('EXECUTION_CANCELLED', '对话已停止');
        // Provider context-overflow recovery (OpenCode-style): compact once,
        // tell the operator clearly, and surface an actionable retry so the
        // next message continues from the summarized history.
        if (
          !recoveryUsed &&
          isContextTooLong(error) &&
          'agent' in prepared
        ) {
          const platformState = await getPlatformLanguage(options.settingsStore);
          const english =
            platformState.language === 'en' && platformState.explicit;
          try {
            await runCompaction(prepared.conversationId, {
              reason: 'recovery',
              settings: prepared.settings,
              keepTokens: 0,
              signal: turnSignal,
            });
            throw new CollectionError(
              'CONTEXT_COMPACTED_RETRY',
              english
                ? 'The conversation exceeded the model context window; the history was compacted automatically. Retry to continue.'
                : '对话超出模型窗口，已自动压缩历史；请重试以继续。',
            );
          } catch (compactError) {
            if (compactError instanceof CollectionError) throw compactError;
            throw new CollectionError(
              'CONTEXT_OVERFLOW',
              english
                ? 'The conversation exceeded the model context window and automatic compaction failed for this channel. Lower the context window or clear the history, then retry.'
                : '对话超出模型窗口，且当前渠道的自动压缩失败；请调低上下文窗口或清理历史后重试。',
            );
          }
        }
        await options.conversations
          .finish(prepared.conversationId, 'failed')
          .catch(() => {});
        if (error instanceof CollectionError) throw error;
        throw new CollectionError('LLM_FAILED', safeAgentError(error));
      } finally {
        active.delete(prepared.conversationId);
      }
    },

    async stream(input, response, signal) {
      const turnSignal = AbortSignal.any([signal, AbortSignal.timeout(CHAT_TURN_TIMEOUT_MS)]);
      const prepared = await prepare(input, turnSignal);
      if (prepared.kind === 'receipt') {
        // Deterministic host receipts use the same native UIMessage stream.
        const messageId = prepared.messageId;
        await options.conversations
          .finish(prepared.conversationId, 'completed')
          .finally(() => active.delete(prepared.conversationId));
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        const chunks: unknown[] = [
          { type: 'start', messageId },
          { type: 'text-start', id: messageId },
          { type: 'text-delta', id: messageId, delta: prepared.receipt },
          { type: 'text-end', id: messageId },
          { type: 'finish' },
        ];
        for (const chunk of chunks)
          response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        response.end('data: [DONE]\n\n');
        return;
      }
      let latestResponseMessage: AgentUIMessage | undefined;
      let recovery: Promise<unknown> | undefined;
      try {
        response.setHeader('x-conversation-id', prepared.conversationId);
        let lastUsage: LanguageModelUsage | undefined;
        let terminalReason: string | undefined;
        await pipeAgentUIStreamToResponse({
          response,
          agent: prepared.agent,
          uiMessages: prepared.messages,
          convertDataPart: taskContextForModel,
          originalMessages: prepared.messages,
          generateMessageId: () => randomUUID(),
          abortSignal: turnSignal,
          timeout: CHAT_TURN_TIMEOUT_MS,
          sendReasoning: true,
          onError: (error) => {
            // Background self-heal: if the provider rejected the request as
            // too long, compact now so the NEXT turn fits. The surfaced
            // error stays the classified safe message.
            if (!turnSignal.aborted && isContextTooLong(error))
              recovery ??= runCompaction(prepared.conversationId, {
                reason: 'recovery',
                settings: prepared.settings,
                keepTokens: 0,
                signal: turnSignal,
              }).catch(() => {});
            return safeAgentError(prepared.protocolFailure() ?? error);
          },
          headers: {
            'x-conversation-id': prepared.conversationId,
            'cache-control': 'no-cache, no-transform',
          },
          messageMetadata: ({ part }) => {
            if (part.type !== 'finish') return undefined;
            terminalReason = part.finishReason;
            return { ...metadata(prepared.settings, prepared.context, part.totalUsage, terminalReason === 'stop' ? 'completed' : 'failed'),
              ...(terminalReason !== 'stop' ? { error: '模型输出未完整结束，已完成的操作已保留，请核对后继续。' } : {}),
            };
          },
          onStepEnd: (step) => {
            lastUsage = step.usage;
          },
          onUIMessageStepEnd: async ({ responseMessage }) => {
            latestResponseMessage = responseMessage;
            await options.conversations.upsert(prepared.conversationId, 'assistant', {
              uiMessage: { ...responseMessage, metadata: { ...responseMessage.metadata, status: 'running' } },
            }, responseMessage.id);
          },
          onEnd: async ({ responseMessage, isAborted, outcome }) => {
            const protocolError = prepared.protocolFailure() ?? (!isAborted && outcome.status === 'completed' ? incompleteTurn(responseMessage, terminalReason) : undefined);
            const failure =
              !isAborted && (protocolError || outcome.status === 'failed')
                ? safeAgentError(protocolError ?? (outcome.status === 'failed' ? outcome.error : undefined))
                : undefined;
            const status: ChatMetadata['status'] = isAborted
              ? 'aborted'
              : !protocolError && outcome.status === 'completed'
                ? 'completed'
                : 'failed';
            const message: AgentUIMessage = {
              ...responseMessage,
              metadata: {
                ...responseMessage.metadata,
                ...metadata(
                  prepared.settings,
                  prepared.context,
                  responseMessage.metadata?.usage ?? lastUsage,
                  status,
                ),
                ...(failure ? { error: failure } : {}),
              },
            };
            latestResponseMessage = message;
            await options.conversations.upsert(
              prepared.conversationId,
              'assistant',
              { uiMessage: message },
              message.id,
            );
            await options.conversations.finish(
              prepared.conversationId,
              status === 'aborted' ? 'aborted' : status === 'failed' ? 'failed' : 'completed',
            );
          },
        });
      } catch (error) {
        const status = signal?.aborted ? 'aborted' : 'failed';
        const message: AgentUIMessage = latestResponseMessage ?? { id: randomUUID(), role: 'assistant', parts: [] };
        await options.conversations.upsert(prepared.conversationId, 'assistant', { uiMessage: { ...message,
          metadata: { ...message.metadata, status, error: safeAgentError(prepared.protocolFailure() ?? error) },
        } }, message.id).catch(() => {});
        await options.conversations
          .finish(prepared.conversationId, status)
          .catch(() => {});
        throw error;
      } finally {
        await recovery;
        active.delete(prepared.conversationId);
      }
    },
  };
}
