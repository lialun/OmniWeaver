import { randomUUID } from 'node:crypto';
import type { UIMessage } from 'ai';
import type { ConversationStore } from '../persistence/conversation-store.ts';
import type { RepairProgress } from '../repair/host.ts';
import type { RepairReport, RepairStatus } from '../persistence/repair-store.ts';

type RepairResult = {
  status: RepairStatus;
  diagnosis: string | null;
  report?: RepairReport;
  committed: boolean;
  runId: string | null;
  sourceId: string;
};

/** One repair is one assistant turn. Progress updates replace that turn in place. */
export function createRepairTranscript(
  store: ConversationStore,
  conversationId: string,
) {
  const message: UIMessage<
    { status: 'running' | 'completed' | 'failed' },
    {
      activity: { text: string };
      'repair-candidate': { outcome: string; diagnosis: string; code?: string; url?: string; adapterKey?: string };
      'repair-result': RepairResult;
    }
  > = {
    id: randomUUID(),
    role: 'assistant',
    parts: [],
    metadata: { status: 'running' },
  };
  const save = () =>
    store.upsert(
      conversationId,
      'assistant',
      { uiMessage: message },
      message.id,
    );
  return {
    async progress(text: string) {
      message.parts.push({ type: 'data-activity', data: { text } });
      await save();
    },
    async tool(
      event: Extract<RepairProgress, { type: 'tool-start' | 'tool-result' }>,
    ) {
      const index = message.parts.findIndex(
        (part) => part.type === 'dynamic-tool' && part.toolCallId === event.id,
      );
      const output = event.type === 'tool-result' ? event.output : undefined;
      const error =
        output && typeof output === 'object' && 'error' in output
          ? String(output.error)
          : undefined;
      const detail = output && typeof output === 'object' && 'message' in output && typeof output.message === 'string'
        ? output.message : undefined;
      const part: Extract<
        (typeof message.parts)[number],
        { type: 'dynamic-tool' }
      > = {
        type: 'dynamic-tool',
        toolCallId: event.id,
        toolName: event.name,
        input: event.input,
        ...(event.type === 'tool-start'
          ? { state: 'input-available' as const }
          : error
            ? { state: 'output-error' as const, errorText: detail === error || detail?.startsWith(error + ':')
              ? detail : [error, detail].filter(Boolean).join(': ') }
            : { state: 'output-available' as const, output }),
      };
      if (index >= 0) message.parts[index] = part;
      else message.parts.push(part);
      await save();
    },
    async candidate(outcome: string, diagnosis: string, code?: string, url?: string, adapterKey?: string) {
      message.parts.push({
        type: 'data-repair-candidate',
        data: { outcome, diagnosis, ...(code ? { code } : {}), ...(url ? { url } : {}), ...(adapterKey ? { adapterKey } : {}) },
      });
      await save();
    },
    async finish(result: RepairResult) {
      message.metadata = {
        status: ['succeeded', 'no_change', 'maintenance', 'needs_user', 'unfixable'].includes(result.status) ? 'completed' : 'failed',
      };
      message.parts = message.parts.filter(
        (part) => part.type !== 'data-repair-result' && part.type !== 'text',
      );
      message.parts.push({ type: 'data-repair-result', data: result });
      await save();
    },
  };
}
