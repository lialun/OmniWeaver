import { CollectionError } from '@omniweaver/collector-engine';
import { randomUUID } from 'node:crypto';
import type {
  LlmChatRequest,
  LlmChatResponse,
  LlmMessage,
  LlmStreamEvent,
  ResponseReasoning,
} from './client.ts';
import { sessionModel } from './provider.ts';
import { completionReason } from './completion.ts';

type Model = ReturnType<typeof sessionModel>;
type Call = Parameters<Model['doGenerate']>[0];
type Output = Awaited<ReturnType<Model['doGenerate']>>;
type AssistantPart = Extract<
  Call['prompt'][number],
  { role: 'assistant' }
>['content'][number];
type Metadata = Output['providerMetadata'];
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function prompt(messages: LlmMessage[]): Call['prompt'] {
  const toolNames = new Map<string, string>();
  return messages.map((message) => {
    if (message.role === 'system')
      return { role: 'system', content: message.content };
    if (message.role === 'user')
      return {
        role: 'user',
        content: [
          { type: 'text', text: message.content },
          ...(message.images ?? []).map((image) => ({
            type: 'file' as const,
            data: {
              type: 'data' as const,
              data: Buffer.from(image.data, 'base64'),
            },
            mediaType: image.mimeType,
          })),
        ],
      };
    if (message.role === 'tool') {
      const toolCallId = message.tool_call_id;
      const toolName =
        message.name ?? (toolCallId && toolNames.get(toolCallId));
      if (!toolCallId || !toolName)
        throw new CollectionError('LLM_INVALID_TOOL_HISTORY');
      return {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId,
            toolName,
            output: { type: 'text', value: message.content },
          },
        ],
      };
    }
    const content: AssistantPart[] = (message.responseReasoning ?? []).map(
      (item) => ({
        type: 'reasoning',
        text: '',
        providerOptions: {
          openai: {
            itemId: item.id,
            reasoningEncryptedContent: item.encrypted,
          },
        },
      }),
    );
    if (message.content) content.push({ type: 'text', text: message.content });
    for (const call of message.tool_calls ?? []) {
      toolNames.set(call.id, call.function.name);
      content.push({
        type: 'tool-call',
        toolCallId: call.id,
        toolName: call.function.name,
        input: JSON.parse(call.function.arguments || '{}') as unknown,
      });
    }
    return { role: 'assistant', content };
  });
}

function encryptedReasoning(metadata: Metadata): ResponseReasoning | undefined {
  const item = metadata?.openai;
  return typeof item?.itemId === 'string' &&
    typeof item.reasoningEncryptedContent === 'string'
    ? { id: item.itemId, encrypted: item.reasoningEncryptedContent }
    : undefined;
}

export async function callResponses(
  input: LlmChatRequest,
  fetcher: typeof fetch,
  signal: AbortSignal,
  onEvent?: (event: LlmStreamEvent) => void,
): Promise<LlmChatResponse> {
  const model = sessionModel(input, input.sessionId ?? randomUUID(), fetcher);
  const params: Call = {
    prompt: prompt(input.messages),
    abortSignal: signal,
    maxOutputTokens: input.maxTokens,
    responseFormat: input.responseFormat ? { type: 'json' } : undefined,
    tools: input.tools?.map(({ function: fn }) => ({
      type: 'function',
      name: fn.name,
      description: fn.description,
      inputSchema: fn.parameters,
    })),
    toolChoice:
      input.tools?.length || input.toolChoice === 'none'
        ? { type: input.toolChoice ?? 'auto' }
        : undefined,
  };
  const result: LlmChatResponse = { content: '', model: input.model };
  const reasoning = new Map<string, ResponseReasoning>();
  const calls: NonNullable<LlmChatResponse['toolCalls']> = [];
  let bytes = 0;
  function addText(text: string) {
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_RESPONSE_BYTES)
      throw new CollectionError('LLM_RESPONSE_TOO_LARGE');
    result.content += text;
    onEvent?.({ content: text });
  }
  function addReasoning(metadata: Metadata) {
    const item = encryptedReasoning(metadata);
    if (!item || reasoning.has(item.id)) return;
    bytes += Buffer.byteLength(item.encrypted);
    if (bytes > MAX_RESPONSE_BYTES)
      throw new CollectionError('LLM_RESPONSE_TOO_LARGE');
    reasoning.set(item.id, item);
  }
  function addCall(
    part: Extract<Output['content'][number], { type: 'tool-call' }>,
  ) {
    if (part.providerExecuted)
      throw new CollectionError('LLM_TOOL_PROTOCOL_ERROR');
    bytes += Buffer.byteLength(part.input);
    if (bytes > MAX_RESPONSE_BYTES)
      throw new CollectionError('LLM_RESPONSE_TOO_LARGE');
    calls.push({
      type: 'function',
      id: part.toolCallId,
      function: { name: part.toolName, arguments: part.input },
    });
  }
  function setUsage(usage: Output['usage']) {
    result.usage = {
      inputTokens: usage.inputTokens.total ?? null,
      outputTokens: usage.outputTokens.total ?? null,
    };
  }
  if (onEvent) {
    const { stream } = await model.doStream(params);
    for await (const part of stream) {
      switch (part.type) {
        case 'response-metadata':
          result.model = part.modelId ?? result.model;
          break;
        case 'text-delta':
          addText(part.delta);
          break;
        case 'reasoning-delta':
          onEvent({ reasoning: part.delta });
          break;
        case 'reasoning-end':
          addReasoning(part.providerMetadata);
          break;
        case 'tool-call':
          addCall(part);
          break;
        case 'finish':
          setUsage(part.usage);
          result.finishReason = completionReason(part.finishReason);
          break;
        case 'error':
          throw part.error;
      }
    }
  } else {
    const response = await model.doGenerate(params);
    result.model = response.response?.modelId ?? result.model;
    setUsage(response.usage);
    result.finishReason = completionReason(response.finishReason);
    for (const part of response.content) {
      if (part.type === 'text') addText(part.text);
      if (part.type === 'reasoning') addReasoning(part.providerMetadata);
      if (part.type === 'tool-call') addCall(part);
    }
  }
  if (!result.content.trim() && !calls.length)
    throw new CollectionError(
      'LLM_INVALID_RESPONSE',
      '模型没有返回可用的内容。',
    );
  if (calls.length) result.toolCalls = calls;
  if (reasoning.size) result.responseReasoning = [...reasoning.values()];
  return result;
}
