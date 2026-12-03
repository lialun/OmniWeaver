import { usageScope } from './usage.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import {
  LlmError,
  llmContinuation,
  type LlmChatRequest,
  type LlmClient,
  type LlmMessage,
} from './llm/client.ts';
import type { LlmSettingsPrivate } from './llm/settings.ts';
import type { OmniToolRegistry } from './tools/index.ts';
import { publicToolError } from './tools/common.ts';
import { repairReferences } from './context.ts';

const repairEntryUrl = z.string().url().max(4096).refine(value => {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}, 'Use a public HTTP(S) entry without embedded credentials');

const repairNarrative = {
  diagnosis: z.string().trim().min(1),
  summary: z.string().trim().min(1).max(240).optional(),
  nextStep: z.string().trim().min(1).max(320).optional(),
};
const repairEdits = z.array(z.object({
  oldText: z.string().min(1), newText: z.string(),
}).strict()).min(1).max(30);

export const repairCandidate = z.discriminatedUnion('outcome', [
  z
    .object({
      outcome: z.literal('candidate'),
      ...repairNarrative,
      url: repairEntryUrl.optional(),
      code: z.string().min(1).optional(),
      edits: repairEdits.optional(),
    })
    .strict().refine(value => !(value.code && value.edits) && Boolean(value.code || value.edits || value.url), 'Provide code or exact edits, or an entry URL; never both code and edits'),
  z.object({
    outcome: z.literal('adapter_candidate'),
    ...repairNarrative,
    adapterKey: z.string().min(1).max(128),
    edits: repairEdits,
  }).strict(),
  z
    .object({
      outcome: z.enum(['no_change', 'maintenance', 'needs_user', 'unfixable']),
      ...repairNarrative,
    })
    .strict(),
]);
/** Research tools an automatic or manual repair may call while diagnosing. */
export const REPAIR_RESEARCH_TOOLS = [
  'platform_contract',
  'network_diagnose',
  'research_open_page',
  'sources_preview',
  'sources_get',
  'runs_list',
  'items_list',
  'skills_read',
  'browser_session_open',
  'browser_session_close',
  'browser_navigate',
  'browser_snapshot',
  'browser_find',
  'browser_network_requests',
  'browser_network_request',
  'browser_evaluate',
] as const;
const researchNames = new Set<string>(REPAIR_RESEARCH_TOOLS);
export type RepairProgress =
  | { type: 'model'; round: number; final: boolean }
  | { type: 'model-retry'; code: string }
  | { type: 'assistant'; text: string; model: string }
  | { type: 'tool-start'; id: string; name: string; input: unknown }
  | {
      type: 'tool-result';
      id: string;
      name: string;
      input: unknown;
      output: unknown;
    };
export async function proposeRepair(input: {
  llm: LlmClient;
  settings: LlmSettingsPrivate;
  sourceId: string;
  sourceCode?: string;
  /** Read-only code snapshots for adapter imports of the selected source. */
  adapterCodes?: ReadonlyMap<string, string>;
  sourceUrl?: string;
  /** The host supplied all source metadata and code under its source lock. */
  sourceContextComplete?: boolean;
  authBound?: boolean;
  repairId: string;
  conversationId?: string;
  messages: LlmMessage[];
  tools?: OmniToolRegistry;
  deadline: number;
  /** Host-selected source route; never grants source cookies to research. */
  useProxy?: boolean;
  browserProvider?: 'obscura' | 'chrome';
  signal?: AbortSignal;
  researchBudget?: { calls: number };
  onProgress?: (event: RepairProgress) => Promise<void>;
}) {
  // Keep original evidence in the transcript; repeated read results only need a
  // reference in model context. Always execute reads again so changed data is seen.
  const readEvidence = new Map<string, string>();
  const repeatableReads = new Set(['platform_contract', 'skills_read', 'sources_get', 'runs_list', 'items_list', 'browser_snapshot', 'browser_find', 'browser_network_requests', 'browser_network_request']);
  const sessions = new Set<string>();
  const clientId = `repair:${input.repairId}`;
  const tools = input.tools
    ?.definitions()
    .filter((t) => researchNames.has(t.name) && !(t.name === 'sources_get' && input.sourceContextComplete))
    .map((t) => {
      let parameters = t.inputSchema;
      if (t.name === 'browser_session_open') {
        // The general tool supports authenticated source contexts. Repairs do
        // not: avoid advertising parameters that the host must reject.
        const properties = {
          ...(parameters.properties as Record<string, unknown>),
        };
        delete properties.sourceId;
        delete properties.useProxy;
        parameters = { ...parameters, properties };
      }
      if (t.name === 'sources_preview') parameters = {
        type: 'object', additionalProperties: false, required: ['id','overrides'],
        properties: { id: {type:'string'}, overrides:{type:'object',additionalProperties:false,minProperties:1,properties:{code:{type:'string',minLength:1},url:{type:'string',format:'uri'}}} },
      };
      if (t.name === 'skills_read') parameters = {
        type:'object',additionalProperties:false,required:['id','path'],
        properties:{id:{type:'string',const:'omniweaver-overview'},path:{type:'string',enum:repairReferences.map(reference=>reference.path)}},
      };
      return {
        type: 'function' as const,
        function: {
          name: t.name,
          description:
            t.name === 'browser_session_open'
              ? `Open an anonymous research browser. Optional provider selects an installed browser, including Google Chrome (chrome) or Obscura (obscura). Do not pass sourceId or cookies. The host applies the selected source route (useProxy=${input.useProxy ?? false}).`
              : t.description,
          parameters,
        },
      };
    });
  const budget = input.researchBudget ?? { calls: 0 };
  const conclusionReserveMs = Math.min(
    60_000,
    Math.max(0, input.deadline - Date.now()) / 3,
  );
  const checkEntry = (url: unknown) => {
    if (!repairEntryUrl.safeParse(url).success)
      throw new CollectionError('REPAIR_SCOPE_DENIED', 'Entry must be an HTTP(S) URL without embedded credentials');
    if (input.authBound && (!input.sourceUrl || new URL(String(url)).origin !== new URL(input.sourceUrl).origin))
      throw new CollectionError('REPAIR_SCOPE_DENIED', 'A credential-bound origin change requires interactive source authorization verification; no migration was saved');
  };
  const invoke = async (name: string, args: Record<string, unknown>) => {
    input.signal?.throwIfAborted();
    if (!researchNames.has(name) || !input.tools)
      throw new CollectionError('REPAIR_TOOL_NOT_ALLOWED');
    if (name === 'sources_get' && args.id !== input.sourceId)
      throw new CollectionError('REPAIR_SCOPE_DENIED');
    if (name === 'sources_get' && input.sourceContextComplete)
      throw new CollectionError('REPAIR_CONTEXT_ALREADY_PROVIDED', 'The complete source snapshot is already in the initial task context; it remains locked during this repair.');
    if (name === 'skills_read' && (args.id !== 'omniweaver-overview' || !repairReferences.some(reference=>reference.path===args.path)))
      throw new CollectionError('REPAIR_SCOPE_DENIED');
    if (name === 'sources_preview') {
      const overrides = args.overrides;
      if (args.id !== input.sourceId || args.input !== undefined || !overrides || typeof overrides !== 'object' || Array.isArray(overrides) ||
        Object.keys(args).some(key=>!['id','overrides'].includes(key)) || !Object.keys(overrides).length ||
        Object.keys(overrides).some(key=>!['code','url'].includes(key)) ||
        ('code' in overrides && (typeof overrides.code !== 'string' || !overrides.code.trim())))
        throw new CollectionError('REPAIR_SCOPE_DENIED');
      if ('url' in overrides) checkEntry(overrides.url);
    }
    if (
      ['runs_list', 'items_list'].includes(name) &&
      args.sourceId !== input.sourceId
    )
      throw new CollectionError('REPAIR_SCOPE_DENIED');
    // Research browsers are anonymous: automatic repair cannot select a credential-bearing source.
    if (name === 'browser_session_open' && args.sourceId !== undefined)
      throw new CollectionError('REPAIR_SCOPE_DENIED');
    if (
      name.startsWith('browser_') &&
      name !== 'browser_session_open' &&
      !sessions.has(String(args.sessionId))
    )
      throw new CollectionError('REPAIR_SCOPE_DENIED');
    const result = await input.tools.invoke(
      name,
      name === 'browser_session_open'
        ? {
            ...(input.browserProvider
              ? { provider: input.browserProvider }
              : {}),
            ...args,
            useProxy: input.useProxy ?? false,
          }
        : name === 'research_open_page' ? { ...args, useProxy: input.useProxy ?? false } : args,
      {
        authInfo: { clientId },
        signal: AbortSignal.any([
          ...(input.signal ? [input.signal] : []),
          AbortSignal.timeout(
            Math.max(
              1,
              Math.floor(input.deadline - conclusionReserveMs - Date.now()),
            ),
          ),
        ]),
      },
    );
    if (
      name === 'browser_session_open' &&
      result &&
      typeof result === 'object' &&
      'sessionId' in result
    )
      sessions.add(String(result.sessionId));
    if (name === 'browser_session_close')
      sessions.delete(String(args.sessionId));
    return result;
  };
  try {
    let correctingOutput = false;
    let recoveredEmptyOutput = false;
    let outputTokens: number | undefined;
    let previousEvidence = '',
      unchanged = 0;
    for (let round = 0; ; round++) {
      input.signal?.throwIfAborted();
      if (Date.now() >= input.deadline)
        throw new CollectionError('REPAIR_TIMEOUT');
      const final =
        correctingOutput ||
        unchanged >= 2 ||
        input.deadline - Date.now() <= conclusionReserveMs;
      await input.onProgress?.({ type: 'model', round: round + 1, final });
      const request: LlmChatRequest = {
        ...input.settings,
        ...usageScope(input.settings, { module: 'repair', phase: final ? 'conclusion' : 'analysis', operationId: input.repairId, runId: input.repairId, conversationId: input.conversationId, sourceId: input.sourceId }),
        onRetry: async (failure) =>
          input.onProgress?.({
            type: 'model-retry',
            code: failure.transportCode ?? failure.code,
          }),
        sessionId: input.repairId,
        signal: input.signal,
        messages: [
          ...input.messages,
          {
            role: 'system',
            content: `Host repair scope: sourceId=${input.sourceId}. Only this source and task-owned anonymous browser sessions may be inspected. Research ${final ? 'is closed' : 'may continue while it adds evidence within the remaining time'}. ${
              final
                ? 'Research is finished. No tools are available. Return the final repair JSON now using the evidence already collected. If evidence is insufficient, select the applicable blocker outcome below and explain what is missing; never invent a fix.'
                : 'Use the supplied source code, runs and items before spending calls on more evidence. Return the final repair JSON as soon as the evidence is sufficient.'
            } Return one JSON object with outcome, summary (one plain-text sentence under 240 characters), diagnosis (short Markdown with key evidence and remaining uncertainty), and nextStep (one concrete action with its owner, under 320 characters, when follow-up is needed). Do not duplicate the summary or tool log in diagnosis. Valid outcomes: candidate (add exact edits [{oldText,newText}] for focused changes, or complete code instead; optional url must be a verified replacement for the same publisher/channel and may be the only change), no_change (no edits needed; host must verify), maintenance (confirmed blocker beyond the supported repair scope), needs_user (specific account, consent or human-verification action), unfixable (no verified remedy found).${input.adapterCodes?.size ? ' For a confirmed defect in a shared implementation, use adapter_candidate with adapterKey and edits [{oldText,newText}] against that exact adapter snapshot. Only one directly imported adapter may be proposed. Preserve named exports, source semantics and permissions. The host compiles all consumers, previews live bindings, reviews the change independently and verifies formal collection before publishing.' : ''} Describe a candidate as a proposal until the host verifies it. No outer Markdown fences or surrounding prose.`,
          },
        ],
        tools: final ? undefined : tools,
        toolChoice: final ? 'none' : 'auto',
        responseFormat: final || !tools?.length ? 'json_object' : undefined,
        temperature: 0,
        maxTokens: outputTokens,
      };
      const remaining = () =>
        input.deadline - Date.now() - (final ? 0 : conclusionReserveMs);
      const send = () =>
        input.llm.chat({
          ...request,
          timeoutMs: Math.max(
            1,
            Math.min(input.settings.timeoutSeconds * 1000, remaining()),
          ),
        });
      let response;
      try {
        response = await send();
      } catch (error) {
        input.signal?.throwIfAborted();
        if (!(error instanceof LlmError)) throw error;
        if (
          request.responseFormat &&
          ['LLM_HTTP_400', 'LLM_HTTP_422'].includes(error.code) &&
          /response[_ -]format|json mode/i.test(error.message)
        ) {
          // Some compatible gateways reject OpenAI's optional JSON mode.
          request.responseFormat = undefined;
        } else throw error;
        input.signal?.throwIfAborted();
        if (remaining() <= 0) throw error;
        response = await send();
      }
      // Reasoning can exhaust the default 8K budget before emitting any JSON.
      // Only observed truncation increases the next response allowance; the
      // existing deadline and bounded correction/continuation still apply.
      if (response.finishReason === 'length') outputTokens = 16_384;
      if (response.toolCalls?.length) {
        if (final)
          throw new CollectionError(
            'REPAIR_OUTPUT_INVALID',
            'Research is closed; return the final repair JSON without tools',
          );
        if (response.content.trim())
          await input.onProgress?.({
            type: 'assistant',
            text: response.content,
            model: response.model,
          });
        input.messages.push({
          role: 'assistant',
          content: response.content,
          tool_calls: response.toolCalls,
          ...llmContinuation(response),
        });
        const evidence: unknown[] = [];
        let onlyRepeatedReads = true;
        for (const call of response.toolCalls) {
          let result: unknown;
          let args: unknown;
          try {
            args = JSON.parse(call.function.arguments);
          } catch {
            args = { invalidJson: true };
          }
          if (['browser_session_open','research_open_page'].includes(call.function.name) && args && typeof args === 'object')
            args = { ...(call.function.name === 'browser_session_open' && input.browserProvider ? {provider:input.browserProvider} : {}), ...args, useProxy: input.useProxy ?? false };
          await input.onProgress?.({
            type: 'tool-start',
            id: call.id,
            name: call.function.name,
            input: args,
          });
          if (input.deadline - Date.now() <= conclusionReserveMs) {
            result = {
              error: 'REPAIR_RESEARCH_FINISHED',
              message:
                'Time is reserved for the final conclusion; use the evidence already collected.',
            };
          } else {
            budget.calls++;
            try {
              if (Date.now() >= input.deadline)
                throw new CollectionError('REPAIR_TIMEOUT');
              result = await invoke(
                call.function.name,
                JSON.parse(call.function.arguments),
              );
            } catch (error) {
              const safe = publicToolError(error);
              result = { error: safe.code, message: safe.message };
            }
          }
          const serialized = JSON.stringify(result);
          const evidenceKey = `${call.function.name}:${serialized}`;
          const previousCall = repeatableReads.has(call.function.name)
            && result && typeof result === 'object' && !('error' in result)
            ? readEvidence.get(evidenceKey) : undefined;
          if (!previousCall) onlyRepeatedReads = false;
          const modelContent = previousCall && serialized.length > 512
            ? JSON.stringify({ unchanged: true, evidenceToolCallId: previousCall,
                message: 'Fresh read returned exactly the same result. Use the complete evidence in that earlier tool response.' })
            : serialized;
          if (repeatableReads.has(call.function.name) && !previousCall
            && result && typeof result === 'object' && !('error' in result))
            readEvidence.set(evidenceKey, call.id);
          input.messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.function.name,
            content: modelContent,
          });
          await input.onProgress?.({
            type: 'tool-result',
            id: call.id,
            name: call.function.name,
            input: args,
            output: result,
          });
          evidence.push({ name: call.function.name, args, result });
        }
        const signature = JSON.stringify(evidence);
        unchanged = onlyRepeatedReads || signature === previousEvidence ? unchanged + 1 : 0;
        previousEvidence = signature;
        continue;
      }
      if (!response.content.trim() && response.finishReason === 'length' && !recoveredEmptyOutput && !correctingOutput) {
        recoveredEmptyOutput = true;
        await input.onProgress?.({ type: 'assistant', model: response.model, text: '模型在输出正文前达到单次响应长度限制；已保留调查证据，正在继续生成可用结果。' });
        input.messages.push(
          { role: 'assistant', content: response.content, ...llmContinuation(response) },
          { role: 'user', content: 'The previous response hit its output length limit before producing text or tool calls. Continue once from saved evidence within the same deadline and tool scope. Avoid repeating reads. Prefer focused exact edits or a concise evidence-based blocker JSON; private reasoning alone is not a final result.' },
        );
        continue;
      }
      let value: unknown;
      let parseFailure = false;
      try {
        const content = response.content.trim();
        // Accept only a single complete JSON fence, never arbitrary prose or invocation text.
        const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(content);
        value = JSON.parse(fenced ? fenced[1]! : content);
      } catch {
        parseFailure = true;
        // The schema check below rejects malformed JSON as well as an
        // incomplete candidate, without trying to extract code from prose.
      }
      const parsed = repairCandidate.safeParse(value);
      if (!parsed.success) {
        const reason = parseFailure
          ? `Invalid JSON; ${response.content.length} characters; ${response.content.trim().startsWith('```') ? 'fenced' : 'unfenced'}; finish=${response.finishReason ?? 'unknown'}`
          : 'Schema validation: ' + parsed.error.issues.slice(0, 5).map(issue => `${issue.path.filter(p=>['outcome','diagnosis','summary','nextStep','adapterKey','code','edits','oldText','newText','url'].includes(String(p))).join('.') || 'result'} (${issue.code})`).join('; ');
        await input.onProgress?.({ type: 'assistant', model: response.model, text: '修复候选未通过结构校验（未保存任何候选修改）：' + reason });
        if (!correctingOutput) {
          correctingOutput = true;
          input.messages.push(
            {
              role: 'assistant',
              content: response.content,
              ...llmContinuation(response),
            },
            {
              role: 'user',
              content:
                `Host rejected the result format: ${reason}. Return one JSON object following the repair contract. Keep summary and nextStep short and diagnosis focused on evidence. Shorten a length-truncated response, using exact edits instead of repeating a large collector. Escape newlines inside JSON strings. Use the evidence already collected without resuming research or claiming verification.`,
            },
          );
          continue;
        }
        throw new CollectionError(
          'REPAIR_OUTPUT_INVALID',
          'Repair must return a structured JSON candidate matching its schema. ' + reason,
        );
      }
      input.messages.push({
        role: 'assistant',
        content: response.content,
        ...llmContinuation(response),
      });
      if (parsed.data.outcome === 'candidate' || parsed.data.outcome === 'adapter_candidate') {
        const proposal = parsed.data;
        const original = proposal.outcome === 'candidate' ? input.sourceCode : input.adapterCodes?.get(proposal.adapterKey);
        if (proposal.outcome === 'candidate' && proposal.url) checkEntry(proposal.url);
        try {
          let code = proposal.outcome === 'candidate' ? proposal.code : undefined;
          if (proposal.edits) {
            if (original === undefined)
              throw new CollectionError('REPAIR_PATCH_INVALID', 'Exact edits require the supplied source or a directly imported adapter snapshot');
            code = original;
            for (const edit of proposal.edits) {
              const index = code.indexOf(edit.oldText);
              if (index < 0 || code.indexOf(edit.oldText, index + 1) >= 0)
                throw new CollectionError('REPAIR_PATCH_INVALID', 'Each oldText must match exactly once in the supplied artifact');
              code = code.slice(0, index) + edit.newText + code.slice(index + edit.oldText.length);
            }
          }
          code ??= original;
          if (!code) throw new CollectionError('REPAIR_PATCH_INVALID', 'Original collector is required for an entry-only repair');
          const { diagnosis, summary, nextStep } = proposal;
          if (proposal.outcome === 'adapter_candidate') {
            if (code === original) throw new CollectionError('REPAIR_PATCH_INVALID', 'The shared adapter patch has no changes');
            return { result: { outcome: 'adapter_candidate' as const, adapterKey: proposal.adapterKey, diagnosis, summary, nextStep, code }, model: response.model };
          }
          const { url } = proposal;
          return { result: { outcome: 'candidate' as const, diagnosis, summary, nextStep, code, ...(url ? {url} : {}) }, model: response.model };
        } catch (error) {
          if (correctingOutput) throw error;
          correctingOutput = true;
          input.messages.push({ role: 'user', content: 'The host rejected the edit scope or exact matches; no edit was saved. Return corrected exact edits against the supplied original artifact or a blocker. Every oldText must occur exactly once. Only directly imported adapters are in scope.' });
          continue;
        }
      }
      return { result: parsed.data, model: response.model };
    }
  } finally {
    for (const sessionId of sessions)
      await input.tools
        ?.invoke(
          'browser_session_close',
          { sessionId },
          { authInfo: { clientId } },
        )
        .catch(() => {});
  }
}
