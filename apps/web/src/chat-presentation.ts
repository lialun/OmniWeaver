import type { UIMessage } from 'ai';
import type { TaskContext } from './task-ui';
import type { ResearchContext } from './research-chat';
import { t } from './i18n';

export interface RepairResult {
  status: string;
  diagnosis: string | null;
  committed?: boolean;
  runId?: string | null;
  sourceId?: string | null;
  report?: { summary?: string; nextStep?: string; reason?: string };
}

export const repairOutcomeLabels = {
  running: 'repair.running',
  succeeded: 'repair.succeeded',
  no_change: 'repair.noChange',
  maintenance: 'repair.maintenance',
  needs_user: 'repair.needsUser',
  unfixable: 'repair.unfixable',
  failed: 'repair.failed',
  verification_failed: 'repair.verificationFailed',
  model_interrupted: 'repair.modelInterrupted',
  model_unavailable: 'repair.modelUnavailable',
  interrupted: 'repair.restartInterrupted',
  not_started: 'repair.notStarted',
} as const;
export type RepairOutcome = keyof typeof repairOutcomeLabels;

export function repairOutcome(result: RepairResult): RepairOutcome {
  if (result.status === 'failed') {
    const reason = result.report?.reason;
    if (reason === 'interrupted' || reason === 'model_interrupted' || reason === 'model_unavailable' || reason === 'verification_failed')
      return reason;
    const diagnosis = result.diagnosis ?? '';
    if (/^(?:修复因服务重启中断|## 调查因服务重启中断|## 结论\s+本轮调查因平台后端重启|## Conclusion\s+A platform backend restart)/.test(diagnosis))
      return 'interrupted';
    if (result.committed) return 'verification_failed';
    if (/^修复失败：LLM_NOT_CONFIGURED(?:[\s:]|$)/.test(diagnosis)) return 'model_unavailable';
    if (/^(?:AI 模型调用失败|AI model call failed|修复失败：(?:LLM_|REPAIR_OUTPUT_INVALID|REPAIR_PATCH_INVALID)|## (?:结论|Conclusion)\s+(?:本轮 AI 诊断未完成|模型在提交完整修复方案前|AI diagnosis did not finish|AI verification did not finish|The model exhausted))/.test(diagnosis))
      return 'model_interrupted';
  }
  return Object.hasOwn(repairOutcomeLabels, result.status) ? result.status as RepairOutcome : 'failed';
}

/** Explain the observable failure layer without inventing a root cause. */
export function repairCheckKind(error: string): string {
  if (/^DIAG_|诊断（临时）|临时诊断/.test(error)) return 'diagnostic';
  if (/^TYPE_ERROR\b/.test(error)) return 'typecheck';
  if (/^REPAIR_REVIEW_(?:INVALID|UNAVAILABLE)/.test(error)) return 'reviewUnavailable';
  if (/^REPAIR_REVIEW_/.test(error)) return 'review';
  if (/^(?:REPAIR_ADAPTER_CHANGED|SOURCE_BUSY|RESOURCE_BUSY)\b/.test(error)) return 'adapterConflict';
  if (/^REPAIR_ADAPTER_FORMAL_FAILED\b/.test(error)) return 'adapterFormal';
  if (/^REPAIR_ADAPTER_TIMEOUT\b/.test(error)) return 'adapterTimeout';
  if (/^(?:SANDBOX_|WORKSPACE_|DISK_|EXECUTION_LIMIT|SERVICE_RESTARTED|EXECUTION_CANCELLED)/.test(error)) return 'platform';
  if (/^(?:LLM_|REPAIR_OUTPUT_INVALID|REPAIR_PATCH_INVALID)/.test(error)) return 'model';
  if (/^(?:INVALID_ARGUMENT|REPAIR_SCOPE_DENIED|CAPABILITY_DENIED)/.test(error)) return 'input';
  if (/^(?:SOURCE_AUTH_REQUIRED|SOURCE_CAPTCHA_REQUIRED|AUTH_)/.test(error)) return 'auth';
  if (/^SOURCE_MEDIA_|正文图片归档失败/.test(error)) return 'media';
  if (/^SOURCE_BODY_/.test(error)) return 'body';
  if (/^SOURCE_(?:SCHEMA_CHANGED|SELECTOR_MISSING|PARSE_FAILED)/.test(error)) return 'structure';
  if (/^(?:HTTP_|NETWORK_|BROWSER_)/.test(error)) return 'access';
  return 'source';
}

/** Reformat old prose for reading, without inventing evidence or changing stored messages. */
export function repairDiagnosisMarkdown(value: string): string {
  if (/^#{1,6} |^[-*] |```/m.test(value)) return value;
  return value.replace(/([①②③④⑤⑥⑦⑧⑨⑩])/g, '\n\n$1 ')
    .replace(/([^\n])\s*(\d+[.、] )/g, '$1\n\n$2')
    .replace(/([^\n])((?:证据|下一步|修复建议|所需操作|修改内容)[：:])/g, '$1\n\n**$2**\n\n').trim();
}
export function repairNarrative(result: RepairResult) {
  const diagnosis = result.diagnosis?.trim() ?? '';
  const lines = diagnosis.split('\n').map(line => line.trim());
  const actionHeading = lines.findIndex(line => /^#{1,6}\s+(?:建议处理|建议操作|下一步|Next steps?|Recommended action)\s*$/i.test(line));
  const nextLine = actionHeading >= 0
    ? lines.slice(actionHeading + 1).find(line => line.length)
    : undefined;
  const firstLine = lines.find(line => line && !/^(?:#{1,6}\s|\||```)/.test(line));
  const plain = (value: string) => value.replace(/^(?:[-*]|\d+[.、])\s+/, '').replace(/\*\*|`/g, '');
  const excerpt = (value: string, max: number) => value.length > max ? value.slice(0, max - 1) + '…' : value;
  const stage = result.status === 'maintenance' && !result.report?.summary
    ? /^(?:原代码正式运行仍失败：|Formal run: )SANDBOX_PREPARATION_FAILED: stage=(image|control|artifact|workspace)\b/m.exec(diagnosis)?.[1]
    : undefined;
  const outcome = repairOutcome(result);
  const legacyModelError = (outcome === 'model_unavailable' || outcome === 'model_interrupted') &&
    /^(?:修复失败|AI 模型调用失败|AI model call failed)[：:]\s*[A-Z][A-Z0-9_]{2,}\b/.test(plain(firstLine ?? ''));
  const summary = result.report?.summary ?? (stage ? t('repair.preparation.' + stage) : legacyModelError ? '' : excerpt(plain(firstLine ?? ''), 240));
  const nextStep = result.report?.nextStep ?? (stage ? t('repair.preparationNext')
    : nextLine && !nextLine.startsWith('#') ? excerpt(plain(nextLine), 320) : legacyModelError ? t('repair.modelNext') : '');
  return { summary, nextStep, diagnosis: diagnosis === summary ? '' : diagnosis };
}
export type ChatData = {
  'research-context': ResearchContext;
  'task-context': TaskContext;
  activity: { text: string };
  'repair-candidate': { outcome: string; diagnosis: string; code?: string; url?: string; adapterKey?: string };
  'repair-result': RepairResult;
};

/** Presentation only: preserve historic evidence, without rewriting stored logs. */
export function repairTurns<METADATA>(
  records: Array<{ id?: string; role: string; content: unknown }>,
  context: { id: string; sourceId?: string | null; status: string; executionStarted?: boolean; historyComplete?: boolean },
  legacyText: (content: unknown, role: string) => string,
  identities?: Map<string, string>,
): UIMessage<METADATA, ChatData>[] {
  const neverStarted = context.executionStarted === false || (context.executionStarted === undefined && context.historyComplete !== false && records.length > 0 && records.every(record =>
    record.role === 'assistant' && record.content && typeof record.content === 'object' &&
    'text' in record.content && typeof record.content.text === 'string' && record.content.text.includes('SERVICE_RESTARTED')));
  const messages: UIMessage<METADATA, ChatData>[] = [];
  let assistant: UIMessage<METADATA, ChatData> | undefined;
  let result: RepairResult | undefined;
  let group: string[] = [];
  const retainIdentity = () => {
    if (!assistant || !identities) return;
    const known = group.map(id => identities.get(id)).find(Boolean);
    if (known) assistant.id = known;
    for (const id of group) identities.set(id, assistant.id);
  };
  for (const [index, record] of records.entries()) {
    if (record.role === 'system') continue;
    const raw =
      record.content && typeof record.content === 'object'
        ? (record.content as Record<string, unknown>)
        : {};
    const ui = raw.uiMessage as UIMessage<METADATA, ChatData> | undefined;
    if (record.role === 'user') {
      retainIdentity();
      group = [];
      messages.push(
        ui ?? {
          id: record.id ?? `${context.id}:user:${index}`,
          role: 'user',
          parts: [{ type: 'text', text: legacyText(record.content, 'user') }],
        },
      );
      assistant = undefined;
      result = undefined;
      continue;
    }
    if (record.id) group.push(record.id);
    if (!assistant) {
      assistant = {
        id: ui?.id ?? record.id ?? `${context.id}:assistant:${index}`,
        role: 'assistant',
        parts: [],
      };
      messages.push(assistant);
    }
    if (
      ui?.parts.some(
        (part) =>
          part.type === 'data-repair-result' || part.type === 'data-activity',
      )
    ) {
      assistant.parts.push(...ui.parts);
      assistant.metadata = ui.metadata;
    } else if (ui) {
      for (const part of ui.parts) {
        if (part.type === 'text') {
          if (!/^(调研工具|Research tool)\s/.test(part.text))
            assistant.parts.push({
              type: 'data-activity',
              data: { text: part.text },
            });
        } else assistant.parts.push(part);
      }
    } else if (
      typeof raw.outcome === 'string' ||
      typeof raw.status === 'string'
    ) {
      if (typeof raw.diagnosis === 'string' && raw.outcome !== 'candidate')
        result = {
          status: String(raw.status ?? raw.outcome),
          diagnosis: raw.diagnosis,
          sourceId: context.sourceId,
          ...(typeof raw.committed === 'boolean'
            ? { committed: raw.committed }
            : {}),
          ...(typeof raw.runId === 'string' ? { runId: raw.runId } : {}),
        };
      if (raw.outcome === 'candidate')
        assistant.parts.push({
          type: 'data-repair-candidate',
          data: {
            outcome: 'candidate',
            diagnosis: String(raw.diagnosis ?? ''),
            ...(typeof raw.code === 'string' ? { code: raw.code } : {}),
            ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
          },
        });
    } else {
      const text = legacyText(record.content, 'assistant');
      if (text.includes('SERVICE_RESTARTED'))
        result = {
          status: neverStarted ? 'not_started' : 'interrupted',
          diagnosis: text,
          sourceId: context.sourceId,
        };
      if (text && !/^(调用调研工具|Calling research tool):?/.test(text))
        assistant.parts.push({ type: 'data-activity', data: { text } });
    }
  }
  retainIdentity();
  if (assistant && result) {
    assistant.parts.push({ type: 'data-repair-result', data: result });
    if (result.diagnosis)
      assistant.parts.push({ type: 'text', text: result.diagnosis });
  }
  if (assistant)
    assistant.metadata = {
      ...assistant.metadata,
      status:
        context.status === 'running'
          ? 'running'
          : context.status === 'failed'
            ? 'failed'
            : 'completed',
    } as METADATA;
  return messages;
}

export function platformToolValue(output: unknown): unknown {
  return output &&
    typeof output === 'object' &&
    'kind' in output &&
    output.kind === 'platform-tool-result' &&
    'value' in output
    ? output.value
    : output;
}
