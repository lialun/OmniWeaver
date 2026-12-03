import { usageScope } from './usage.ts';
import { taskSelectionSchema, type TaskSelection } from '../tasks/contracts.ts';
import { researchSelection, type ResearchSelection } from '../research/contracts.ts';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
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
import type {
  CompactionRecord,
  ConversationStore,
} from '../persistence/conversation-store.ts';
import {
  getPlatformLanguage,
  type SettingsStore,
} from '../persistence/settings.ts';
import type { ModelInfo, ModelInfoService } from './llm/model-info.ts';
import { chatContext, readPrompt } from './context.ts';
import { sessionModel } from './llm/provider.ts';
import { isSerializedToolCall, toolProtocolRecovery } from './llm/tool-protocol.ts';
import type { LlmSettingsPrivate } from './llm/settings.ts';
import type { LlmSettings } from './llm/settings.ts';
import { redact } from './redaction.ts';
import type { OmniToolRegistry } from './tools/index.ts';
import { toolResourceUris } from './resources.ts';
import { publicToolError } from './tools/common.ts';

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
  const window = windowTokens || DEFAULT_WINDOW_TOKENS;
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
  'platform_contract',
  'platform_tool_describe',
  'platform_errors',
  'skills_list',
  'skills_read',
  'sources_summary',
  'sources_list',
  'sources_get',
  'runs_list',
  'items_list',
  'auth_groups',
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
  purpose?: 'topic';
  researchContext?: ResearchSelection;
  taskContext?: TaskSelection;
  message: string;
  conversationId?: string;
  /** Re-run the existing last user message without appending another one. */
  retry?: boolean;
}

export interface UiAgentService {
  chat(input: AgentInput): Promise<{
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

function endpointBase(endpoint: string): string {
  const base = endpoint.trim().replace(/\/+$/, '');
  return base.endsWith('/chat/completions')
    ? base.slice(0, -'/chat/completions'.length)
    : base;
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

function boundedToolOutput(value: unknown, resources: string[] = []): unknown {
  if (value === undefined) return value;
  // Stable key order: the SDK serializes tool outputs into wire text with
  // JSON.stringify. Object key order would drift when a stored UIMessage is
  // parsed from the DB and re-serialized on later turns, breaking the
  // prompt-cache prefix, so normalize once at the boundary.
  const ordered = normalizeToolOutputKeys(value);
  try {
    const serialized = JSON.stringify(ordered);
    if (serialized === undefined) return value;
    if (serialized.length <= MAX_TOOL_OUTPUT_CHARS) return ordered;
    return normalizeToolOutputKeys({
      ...toolReferences(ordered),
      truncated: true,
      originalChars: serialized.length,
      preview: serialized.slice(0, MAX_TOOL_OUTPUT_CHARS),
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
  for (const key of ['id', 'taskId', 'runId', 'sourceId', 'connectionId', 'flowId', 'repairId']) {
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
  operationId?: string,
) {
  const tools: ToolSet = {};
  const available = new Set([...DIRECT_TOOLS, 'platform_tool_call']);
  function exposeContract(name: string) {
    if (!name.endsWith('_contract')) return;
    const group = registry.groups().find((group) => group.tools.includes(name));
    for (const member of group?.tools ?? []) available.add(member);
  }
  for (const message of messages) for (const part of message.parts) {
    if (!('state' in part) || part.state !== 'output-available' || !('input' in part)) continue;
    const executed = part.type === 'tool-platform_tool_call'
      ? (part.input as { name?: unknown })?.name
      : part.type === 'dynamic-tool' ? part.toolName : part.type.slice('tool-'.length);
    if (typeof executed === 'string') exposeContract(executed);
    const name = part.type === 'tool-platform_tool_describe'
      ? (part.input as { name?: unknown })?.name
      : part.type === 'tool-platform_tool_call' && (part.input as { name?: unknown })?.name === 'platform_tool_describe'
        ? (part.input as { input?: { name?: unknown } })?.input?.name : undefined;
    if (typeof name === 'string') available.add(name);
  }
  const imageCache = new Map<string, { data: string; mimeType: string }>();
  async function execute(name: string, input: unknown, signal?: AbortSignal) {
    try {
      const result = await registry.call(name, input, { authInfo: { clientId: `chat:${conversationId}` }, aiOperationId: operationId, signal });
      exposeContract(name);
      if (name === 'platform_tool_describe' && result.value && typeof result.value === 'object' &&
          'name' in result.value && typeof result.value.name === 'string')
        available.add(result.value.name);
      const value = boundedToolOutput(result.value, toolResourceUris(name, input, result.value));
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
  for (const definition of registry.definitions()) {
    const schema = { ...definition.inputSchema };
    delete schema.$schema;
    tools[definition.name] = tool({
      description: definition.description,
      inputSchema: jsonSchema(schema as JSONSchema7),
      execute: (input, { abortSignal }) => execute(definition.name, input, abortSignal),
      toModelOutput,
    });
  }
  tools.platform_tool_call = tool({
    description:
      'Invoke a platform tool that is not exposed directly. Discover names with platform_overview and read the input schema with platform_tool_describe first. Never invent a tool name.',
    inputSchema: jsonSchema({
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Exact platform tool name.',
        },
        input: {
          type: 'object',
          description: 'Arguments matching that tool input schema.',
          additionalProperties: true,
        },
      },
      required: ['name', 'input'],
      additionalProperties: false,
    } as JSONSchema7),
    toModelOutput,
    execute: async (input, { abortSignal }) => {
      const value = input as { name?: unknown; input?: unknown };
      if (typeof value.name !== 'string' || !value.name)
        throw new Error('INVALID_ARGUMENT');
      if (value.name === 'platform_tool_call')
        throw new Error('TOOL_NOT_ALLOWED');
      if (
        value.input !== undefined &&
        (!value.input ||
          typeof value.input !== 'object' ||
          Array.isArray(value.input))
      )
        throw new Error('INVALID_ARGUMENT');
      return execute(value.name, value.input ?? {}, abortSignal);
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
    maxOutputTokens:
      modelInfo?.maxOutputTokens &&
      modelInfo.maxOutputTokens < DEFAULT_MAX_TOKENS
        ? modelInfo.maxOutputTokens
        : DEFAULT_MAX_TOKENS,
    maxRetries: 2,
    // ai@7.0.159 forwards streamText options but its Agent types omit retries
    // and retain observer-only onError. Bridge those two public callback types;
    // malformed-stream regressions verify buffering and the one-retry bound.
    // Opt into buffered tool parts and one callback-requested retry: a broken
    // provider stream cannot execute partial calls or replay completed steps.
    ...({ streamRetries: 0 } satisfies Pick<Parameters<typeof streamText>[0], 'streamRetries'>),
    toolCallConcurrency: 1,
    // The SDK default logs the raw error, whose request/response body carries
    // the full prompt. Only the classified safe message may reach the logs.
    onError: streamErrorHandler as StreamTextOnErrorCallback & StreamTextOnErrorRetryCallback,
    prepareStep: ({ steps }) => {
      if (modelSettings.telemetry) modelSettings.telemetry.context.logicalCallId = randomUUID();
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
  settings: LlmSettings;
  settingsStore: SettingsStore;
  conversations: ConversationStore;
  tools: OmniToolRegistry;
  skillsRoot: string;
  promptsRoot?: string;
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
        parts: [
          { type: 'text', text: compactSummaryMessage(compaction) },
        ],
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

    // The whole replay exceeds the token budget: the caller auto-compacts so
    // stored messages are summarized instead of being dropped silently.
    const totalTokens = replay.reduce((sum, item) => sum + item.tokens, 0);
    const uncoveredOldest = totalTokens > budget;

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
    } else if (start < replay.length && replay[start].message.role !== 'user') {
      // Trimmed inside an exchange: move forward to the next user boundary.
      let boundary = start;
      while (boundary < replay.length && replay[boundary].message.role !== 'user')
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
              ? ` ${JSON.stringify(toolPart.input).slice(0, 200)}`
              : ''
          }]${toolPart.state === 'output-available' ? `\n[executed result] ${JSON.stringify(toolReferences(output))} ${(JSON.stringify(toolPart.output) ?? 'null').slice(0, 4_000)}` : ''}`,
        );
      }
    }
    return chunks
      .join('\n')
      .slice(0, 12_000);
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
      budget,
      keepTokens,
      announce = true,
    }: {
      reason: 'manual' | 'auto' | 'recovery';
      settings: LlmSettingsPrivate;
      budget: number;
      /** Verbatim recent tail preserved beside the summary. */
      keepTokens: number;
      announce?: boolean;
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
    const working = stored.items
      .filter((item) => item.sequence > covered)
      .map((item) => ({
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
      ...stored.items
        .filter((item) => item.sequence > covered)
        .slice(0, toSummarize.length)
        .map((item) => item.sequence),
    );
    const transcript = toSummarize
      .map((working_item) => `[history] ${transcriptText(working_item.message)}`)
      .join('\n');
    const raw = await generateText({
      model: sessionModel({ ...settings, ...usageScope(settings, { module: 'chat', phase: 'compaction', conversationId, trigger: reason, logicalCallId: randomUUID() }) }, conversationId),
      messages: [
        {
          role: 'user',
          content: `${summaryInstruction(english, priorSummary)}\n\n=== ${english
            ? 'conversation history'
            : '对话历史'} ===\n${transcript}`,
        },
      ],
      temperature: 0,
      abortSignal: AbortSignal.timeout(settings.timeoutSeconds * 1000),
    });
    // The summary response bypasses request-cache bookkeeping on purpose
    // (single generate call); nothing else persists it.
    const summaryText = String(
      redact(raw.text.trim(), [settings.apiKey ?? '']),
    ).slice(0, 8_000);
    if (!summaryText)
      throw new CollectionError('LLM_INVALID_RESPONSE', '模型没有返回内容');
    const record: CompactionRecord = {
      summary: summaryText,
      coveredSequence,
      model: settings.model,
      updatedAt: new Date().toISOString(),
    };
    await options.conversations.setCompaction(conversationId, record);
    const receipt = compactText('receipt', {
        explicit: state.explicit,
        language: state.language,
      });
    if (announce) await options.conversations.append(conversationId, 'assistant', {
      uiMessage: {
        id: randomUUID(),
        role: 'assistant',
        parts: [{ type: 'text', text: receipt }],
        metadata: { model: settings.model, status: 'completed', compaction: true },
      } satisfies AgentUIMessage,
    });
    return { ok: true, receipt };
  }

  async function prepare(input: AgentInput) {
    if (input.purpose !== undefined && input.purpose !== 'topic') throw new CollectionError('INVALID_ARGUMENT', '对话用途不合法');
    const researchContext = input.researchContext === undefined ? undefined : researchSelection.safeParse(input.researchContext);
    if (researchContext && !researchContext.success) throw new CollectionError('INVALID_ARGUMENT','来源反馈上下文不合法');
    const savedConversation = input.conversationId ? await options.conversations.get(input.conversationId, 1, 0) : undefined;
    if (input.conversationId && !savedConversation) throw new CollectionError('CONVERSATION_NOT_FOUND');
    if (savedConversation?.kind === 'auto_repair') throw new CollectionError('INVALID_ARGUMENT','修复记录不能作为交互对话继续');
    const purpose = input.purpose ?? savedConversation?.purpose;
    const selection = input.taskContext === undefined
      ? undefined
      : taskSelectionSchema.safeParse(input.taskContext);
    if (selection && !selection.success)
      throw new CollectionError('INVALID_ARGUMENT', '任务上下文不合法');
    const message = input.message?.trim();
    if (!message || message.length > 32_000)
      throw new CollectionError('INVALID_ARGUMENT', '消息为空或过长');
    const settings = await options.settings.getPrivate(undefined, { usages: ['chat'] });
    if (!settings.endpoint || !settings.model)
      throw new CollectionError('LLM_NOT_CONFIGURED', '请先配置 AI 模型');
    const state = await getPlatformLanguage(options.settingsStore);
    const modelInfo = options.modelInfo?.peek(settings.model);
    void options.modelInfo?.refreshIfStale().catch(() => {});
    const context = await chatContext(
      options.skillsRoot,
      options.promptsRoot,
      state,
    );
    if (purpose === 'topic') {
      context.content += '\n\n' + await readPrompt('topic',options.promptsRoot);
      context.bytes = Buffer.byteLength(context.content);
    }
    // History budget: reserve system prompt, output and margin from the
    // window. Always token-estimated; matched metadata or the
    // industry-default window supplies the capacity.
    const historyBudget = historyBudgetTokens(
      settings.contextTokens,
      modelInfo,
      context.content,
    );
    let conversationId = input.conversationId;
    if (!conversationId) {
      const created = await options.conversations.create({
        kind: 'internal_chat',
        title: String(redact(message, [settings.apiKey ?? ''])).slice(0, 80),
      });
      conversationId = created.id;
    }
    if (active.has(conversationId))
      throw new CollectionError('CONVERSATION_BUSY');
    Object.assign(settings, usageScope(settings, { module: 'chat', phase: 'reply', operationId: randomUUID(), conversationId, trigger: input.retry ? 'retry' : 'manual' }));
    active.add(conversationId);
    try {
      const compactCommand = message === '/compact';
      // Compaction receipts must not change whether a failed turn is retryable.
      let retryUser: AgentUIMessage | undefined;
      if (input.retry && input.conversationId) {
        const previous = (await storedHistory(conversationId)).items.map(item => item.message);
        const last = previous.at(-1);
        retryUser = previous.findLast(item => item.role === 'user');
        if (!retryUser || !last || (last.role !== 'user' && last.metadata?.status !== 'failed' && last.metadata?.status !== 'aborted'))
          throw new CollectionError('CONVERSATION_NOT_RETRYABLE');
      }
      // Manual /compact runs inline against the stored history. It only
      // requires an existing conversation with messages to summarize.
      await options.conversations.finish(conversationId, 'running');
      let compactReceipt: string | undefined;
      if (compactCommand) {
        const compacted = await runCompaction(conversationId, {
          reason: 'manual',
          settings,
          budget: historyBudgetTokens(
            settings.contextTokens,
            modelInfo,
            context.content,
          ),
          keepTokens: 0,
          announce: false,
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
        const first = await history(conversationId, budget);
        if (computeUncoveredTokens(first, budget) > 0) {
          // Auto compaction is best effort: a channel that rejects the
          // summary request must never take the whole chat down. The trimmed
          // replay (sliding window) continues exactly as before compaction
          // existed.
          try {
            await runCompaction(conversationId, {
              reason: 'auto',
              settings,
              budget,
              keepTokens: COMPACT_KEEP_TOKENS,
            });
          } catch {
            // keep going with the trimmed replay
          }
        }
      }
      // Window precedence: operator override, then matched model metadata.
      // `historyBudget` above is already the effective replay budget.
      const existing = await history(conversationId, historyBudget);
      let messages: AgentUIMessage[];
      let userMessage: AgentUIMessage;
      if (retryUser) {
        userMessage = retryUser;
        messages = existing.some(item => item.id === userMessage.id)
          ? existing
          : [...existing, retryUser];
      } else {
        userMessage = {
          id: randomUUID(),
          role: 'user',
          parts: [
            {
              type: 'text',
              text: String(redact(message, [settings.apiKey ?? ''])),
            },
          ],
        };
        if (selection?.success) userMessage.parts.push({ type: 'data-task-context', data: selection.data });
        if (researchContext?.success) userMessage.parts.push({type:'data-research-context',data:researchContext.data});
        if (purpose) userMessage.metadata = {purpose};
        await options.conversations.append(conversationId, 'user', {
          uiMessage: userMessage,
        });
        messages = [...existing, userMessage];
      }
      if (compactReceipt !== undefined) {
        const messageId = randomUUID();
        await options.conversations.upsert(conversationId, 'assistant', { uiMessage: {
          id: messageId, role: 'assistant', parts: [{ type: 'text', text: compactReceipt }],
          metadata: { model: settings.model, status: 'completed', compaction: true },
        } satisfies AgentUIMessage }, messageId);
        return {
          kind: 'compact' as const,
          conversationId,
          settings,
          context,
          receipt: compactReceipt,
          messageId,
        };
      }
      const tools = buildTools(options.tools, conversationId, messages, settings.telemetry?.context.operationId);
      let protocolFailure: CollectionError | undefined;
      let modelFailure: unknown;
      return {
        kind: 'agent' as const,
        conversationId,
        settings: settings,
        context,
        messages,
        tools: tools.tools,
        agent: createAgent(settings, context, tools, conversationId, modelInfo, error => { protocolFailure = error; }, error => { modelFailure = error; }),
        protocolFailure: () => protocolFailure,
        modelFailure: () => modelFailure,
      };
    } catch (error) {
      active.delete(conversationId);
      await options.conversations.finish(conversationId, 'failed').catch(() => {});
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
    async chat(input) {
      const prepared = await prepare(input);
      if (prepared.kind === 'compact') {
        await options.conversations.finish(prepared.conversationId, 'completed').finally(() => active.delete(prepared.conversationId));
        return {
          conversationId: prepared.conversationId,
          message: prepared.receipt,
          model: prepared.settings.model,
          toolExecutions: [],
        };
      }
      let recoveryUsed = false;
      let responseMessage: AgentUIMessage | undefined;
      try {
        const messages = await convertToModelMessages(prepared.messages, { tools: prepared.tools, convertDataPart: taskContextForModel });
        const result = await prepared.agent.stream({
          messages,
          abortSignal: AbortSignal.timeout(CHAT_TURN_TIMEOUT_MS),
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
        const failedMessage: AgentUIMessage = responseMessage ?? { id: randomUUID(), role: 'assistant', parts: [] };
        await options.conversations.upsert(prepared.conversationId, 'assistant', {
          uiMessage: { ...failedMessage, metadata: { ...failedMessage.metadata, status: 'failed', error: safeAgentError(error) } },
        }, failedMessage.id);
        await options.conversations.finish(prepared.conversationId, 'failed');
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
              budget: 0,
              keepTokens: 0,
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
      const prepared = await prepare(input);
      if (prepared.kind === 'compact') {
        // Manual /compact receipt over the same UIMessage stream, so the web
        // client renders it like any other turn.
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
          abortSignal: signal,
          timeout: CHAT_TURN_TIMEOUT_MS,
          sendReasoning: true,
          onError: (error) => {
            // Background self-heal: if the provider rejected the request as
            // too long, compact now so the NEXT turn fits. The surfaced
            // error stays the classified safe message.
            if (isContextTooLong(error))
              void runCompaction(prepared.conversationId, {
                reason: 'recovery',
                settings: prepared.settings,
                budget: 0,
                keepTokens: 0,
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
        active.delete(prepared.conversationId);
      }
    },
  };
}
