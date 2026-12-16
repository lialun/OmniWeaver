import { CollectionError } from '@omniweaver/collector-engine';
import { redact } from '../ai/redaction.ts';
import { randomUUID } from 'node:crypto';
import type { Database } from './database.ts';
import { withoutAssetReferences, type PreserveAssetReferences } from './asset-references.ts';
import type { RepairStatus, RepairReport } from './repair-store.ts';

type Row = Record<string, unknown>;
const iso = (value: unknown) => new Date(value as string | Date).toISOString();

export interface CompactionRecord {
  summary: string;
  /** Last agent_messages.sequence covered by the summary. */
  coveredSequence: number;
  model: string;
  updatedAt: string;
}

export interface ConversationSummary {
  /** Derived from the persisted user-message metadata, including after reload. */
  purpose?: 'topic';
  id: string;
  kind: 'internal_chat' | 'auto_repair';
  sourceId: string | null;
  /** Display name of the related source, so repair titles stay readable. */
  sourceName: string | null;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  /** Recorded request/tool evidence; false distinguishes abandoned admission records. */
  executionStarted?: boolean;
  repairOutcome?: RepairStatus | Exclude<RepairReport['reason'], 'proxy' | undefined> | 'running' | 'not_started';
  compaction: CompactionRecord | null;
}
export interface ConversationMessage {
  id: string;
  conversationId: string;
  sequence: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: unknown;
  createdAt: string;
}
export interface Conversation extends ConversationSummary {
  messages: ConversationMessage[];
}

function summary(row: Row): ConversationSummary {
  return {
    id: String(row.id),
    ...(row.purpose === 'topic' ? {purpose:'topic' as const} : {}),
    kind: row.kind as ConversationSummary['kind'],
    sourceId: row.source_id ? String(row.source_id) : null,
    sourceName: row.source_name ? String(row.source_name) : null,
    status: row.status as ConversationSummary['status'],
    title: String(row.title),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    messageCount: Number(row.message_count ?? 0),
    ...(row.kind === 'auto_repair' && row.execution_started !== undefined ? {executionStarted:Boolean(row.execution_started)} : {}),
    ...(row.repair_outcome ? { repairOutcome: row.repair_outcome as ConversationSummary['repairOutcome'] } : {}),
    compaction: parseCompaction(row.compaction),
  };
}

function parseCompaction(value: unknown): CompactionRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.summary !== 'string' ||
    typeof record.coveredSequence !== 'number'
  )
    return null;
  return {
    summary: record.summary,
    coveredSequence: record.coveredSequence,
    model: typeof record.model === 'string' ? record.model : '',
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
  };
}
function message(row: Row): ConversationMessage {
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    sequence: Number(row.sequence),
    role: row.role as ConversationMessage['role'],
    content: row.content,
    createdAt: iso(row.created_at),
  };
}

export function createConversationStore(db: Database, preserveReferences: PreserveAssetReferences = withoutAssetReferences,
  repairEnabled: () => boolean = () => true) {
  // Repair outcomes describe collection. Conversation status describes the transcript.
  const conversationSummaries = () => `
    SELECT c.*,s.name AS source_name,count(m.id)::int AS message_count,
      coalesce(bool_or(m.role IN ('user','tool') OR m.content ? 'uiMessage'),false) AS execution_started,
      CASE WHEN bool_or(m.role='user' AND m.content->'uiMessage'->'metadata'->>'purpose'='topic') THEN 'topic' END AS purpose,
      r.outcome AS recorded_repair_outcome,
      bool_or(m.role='assistant' AND (m.content->>'text') ~ '^(## 调查因服务重启中断|SERVICE_RESTARTED|修复因服务重启中断)') AS restart_notice
    FROM agent_conversations c
    ${repairEnabled() ? "LEFT JOIN sources s ON s.id=c.source_id" : "CROSS JOIN (SELECT NULL::text AS name) s"}
    LEFT JOIN agent_messages m ON m.conversation_id=c.id
    ${repairEnabled() ? `LEFT JOIN LATERAL (
      SELECT CASE WHEN status <> 'failed' THEN status
        WHEN report->>'reason' IN ('interrupted','model_interrupted','model_unavailable','verification_failed') THEN report->>'reason'
        WHEN diagnosis ~ '^(修复因服务重启中断|## 调查因服务重启中断|## 结论[[:space:]]+本轮调查因平台后端重启|## Conclusion[[:space:]]+A platform backend restart)' THEN 'interrupted'
        WHEN committed THEN 'verification_failed'
        WHEN diagnosis ~ '^修复失败：LLM_NOT_CONFIGURED([[:space:]:]|$)' THEN 'model_unavailable'
        WHEN diagnosis ~ '^(AI 模型调用失败|AI model call failed|修复失败：(LLM_|REPAIR_OUTPUT_INVALID|REPAIR_PATCH_INVALID))'
          OR diagnosis ~ '^## (结论|Conclusion)[[:space:]]+(本轮 AI 诊断未完成|模型在提交完整修复方案前|AI diagnosis did not finish|AI verification did not finish|The model exhausted)' THEN 'model_interrupted'
        ELSE 'failed' END AS outcome
      FROM source_repairs
      WHERE c.kind='auto_repair' AND conversation_id=c.id
      ORDER BY created_at DESC,id DESC LIMIT 1
    ) r ON true` : "CROSS JOIN (SELECT NULL::text AS outcome) r"}`;
  const withRepairOutcome = (where: string) => `
    SELECT entry.*,
      CASE WHEN kind <> 'auto_repair' THEN NULL
        WHEN recorded_repair_outcome IS NOT NULL THEN recorded_repair_outcome
        WHEN status='running' THEN 'running'
        WHEN status='failed' AND restart_notice AND NOT execution_started THEN 'not_started'
        WHEN status='failed' AND restart_notice THEN 'interrupted'
        WHEN status='failed' THEN 'failed'
      END AS repair_outcome
    FROM (
      ${conversationSummaries()}
      ${where}
      GROUP BY c.id,s.name,r.outcome
    ) entry`;
  async function persist(conversationId: string, role: ConversationMessage['role'], content: unknown, id: string) {
    const safe = redact(content);
    await preserveReferences(safe, () => db.transaction(async tx => {
      const conversation = await tx.query('SELECT id FROM agent_conversations WHERE id=$1 FOR UPDATE', [conversationId]);
      if (!conversation.rows.length) throw new CollectionError('CONVERSATION_NOT_FOUND');
      const previous = await tx.query('SELECT sequence FROM agent_messages WHERE id=$1 AND conversation_id=$2 AND role=$3', [id, conversationId, role]);
      const sequence = previous.rows[0]?.sequence ?? (await tx.query('SELECT coalesce(max(sequence),0)+1 AS next FROM agent_messages WHERE conversation_id=$1', [conversationId])).rows[0]?.next ?? 1;
      const written = await tx.query(`INSERT INTO agent_messages(id,conversation_id,sequence,role,content)
        VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(id) DO UPDATE SET content=EXCLUDED.content
        WHERE agent_messages.conversation_id=EXCLUDED.conversation_id AND agent_messages.role=EXCLUDED.role RETURNING id`,
        [id, conversationId, sequence, role, JSON.stringify(safe)]);
      if (!written.rows.length) throw new CollectionError('CONVERSATION_MESSAGE_CONFLICT');
      await tx.query('UPDATE agent_conversations SET updated_at=clock_timestamp() WHERE id=$1', [conversationId]);
    }));
  }
  return {
    /** A previous process cannot still own a live interactive generation. */
    async interruptChats() {
      const interrupted = await db.query("UPDATE agent_conversations SET status='failed',updated_at=clock_timestamp() WHERE kind='internal_chat' AND status='running' RETURNING id");
      for (const row of interrupted.rows) {
        const conversationId = String(row.id);
        const last = (await db.query('SELECT * FROM agent_messages WHERE conversation_id=$1 ORDER BY sequence DESC LIMIT 1', [conversationId])).rows[0];
        const error = '服务重启导致本轮对话中断。已完成的操作和工具结果已保留，请核对后继续。';
        const content = last?.content as { uiMessage?: { id: string; role: string; parts: unknown[]; metadata?: Record<string, unknown> } } | undefined;
        if (last?.role === 'assistant' && content?.uiMessage) {
          const uiMessage = content.uiMessage;
          await persist(conversationId, 'assistant', { uiMessage: { ...uiMessage,
            metadata: { ...uiMessage.metadata, status: 'failed', error },
          } }, String(last.id));
        } else await persist(conversationId, 'assistant', { uiMessage: {
          id: randomUUID(), role: 'assistant', parts: [], metadata: { status: 'failed', error },
        } }, randomUUID());
      }
    },
    /** Single-host startup: unfinished repair chats cannot still be running. */
    async interruptRepairs() {
      const interrupted = await db.query(
        "UPDATE agent_conversations SET status='failed',updated_at=clock_timestamp() WHERE kind='auto_repair' AND status='running' RETURNING id",
      );
      for (const row of interrupted.rows)
        await this.append(String(row.id), 'assistant', {
          text: '## 调查因服务重启中断\n\n平台后端重启导致本轮调查未完成（SERVICE_RESTARTED），不能据此认定原站、代理或模型故障。已保存的执行过程仍可查看。\n\n## 建议处理\n\n1. 平台维护者检查部署与重启记录，并安排稳定运行窗口。\n2. 继续前核对来源当前代码、已提交修改和正式运行结果；未完成的操作不会自动重放。\n3. 正式运行验证通过后，才能确认采集恢复。',
        });
    },
    async create(input: {
      /** A client turn can reserve its first conversation before an acknowledgement. */
      id?: string;
      kind: ConversationSummary['kind'];
      sourceId?: string | null;
      title: string;
    }) {
      const id = input.id ?? randomUUID();
      const row = (
        await db.query(
          `INSERT INTO agent_conversations(id,kind,source_id,status,title)
           VALUES($1,$2,$3,'running',$4) ON CONFLICT(id) DO NOTHING RETURNING *`,
          [id, input.kind, input.sourceId ?? null, input.title],
        )
      ).rows[0];
      if (!row) throw new CollectionError('CONVERSATION_ALREADY_EXISTS');
      return summary({ ...row, message_count: 0 });
    },
    /** UI turn identity is independent of the message row's storage UUID. */
    async getUiMessage(conversationId: string, id: string) {
      const { rows } = await db.query("SELECT * FROM agent_messages WHERE conversation_id=$1 AND content->'uiMessage'->>'id'=$2 ORDER BY sequence LIMIT 1", [conversationId, id]);
      return rows[0] ? message(rows[0]) : undefined;
    },
    async append(conversationId: string, role: ConversationMessage['role'], content: unknown) {
      await persist(conversationId, role, content, randomUUID());
    },
    /** Replace a live assistant turn in place, retaining its sequence and UI identity. */
    async upsert(conversationId: string, role: ConversationMessage['role'], content: unknown, messageId: string) {
      await persist(conversationId, role, content, messageId);
    },
    async finish(conversationId: string, status: ConversationSummary['status']) {
      const { rows } = await db.query(
        'UPDATE agent_conversations SET status=$2,updated_at=clock_timestamp() WHERE id=$1 RETURNING id',
        [conversationId, status],
      );
      if (status === 'running' && !rows.length)
        throw new CollectionError('CONVERSATION_NOT_FOUND');
    },
    async list(filters: {
      sourceId?: string;
      status?: string;
      kind?: string;
      repairOutcome?: string;
      query?: string;
      limit: number;
      offset: number;
    }) {
      const where: string[] = [];
      const params: unknown[] = [];
      if (filters.sourceId) {
        params.push(filters.sourceId);
        where.push(`c.source_id=$${params.length}`);
      }
      if (filters.status) {
        params.push(filters.status);
        where.push(`c.status=$${params.length}`);
      }
      if (filters.kind) {
        params.push(filters.kind);
        where.push(`c.kind=$${params.length}`);
      }
      if (filters.query) {
        params.push(filters.query);
        const query = `$${params.length}`;
        where.push(`(strpos(lower(c.title), lower(${query})) > 0 OR strpos(lower(s.name), lower(${query})) > 0)`);
      }
      const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const outcomeClause = filters.repairOutcome
        ? `WHERE repair_outcome=$${params.push(filters.repairOutcome)}`
        : '';
      params.push(filters.limit, filters.offset);
      return (
        await db.query(
          `SELECT * FROM (${withRepairOutcome(whereClause)}) conversations
           ${outcomeClause} ORDER BY created_at DESC,id DESC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params,
        )
      ).rows.map(summary);
    },
    async get(id: string, limit: number, offset: number) {
      const row = (
        await db.query(
          withRepairOutcome('WHERE c.id=$1'),
          [id],
        )
      ).rows[0];
      if (!row) return undefined;
      const messages = (
        await db.query(
          'SELECT * FROM agent_messages WHERE conversation_id=$1 ORDER BY sequence LIMIT $2 OFFSET $3',
          [id, limit, offset],
        )
      ).rows.map(message);
      return { ...summary(row), messages } as Conversation;
    },
    /** Delete the transcript/compaction atomically; independent business results and numeric usage remain. */
    async delete(conversationId: string): Promise<boolean> {
      return db.transaction(async tx => {
        const { rows } = await tx.query('SELECT status FROM agent_conversations WHERE id=$1 FOR UPDATE', [conversationId]);
        if (!rows.length) return false;
        if (rows[0]?.status === 'running')
          throw new CollectionError('CONVERSATION_BUSY', '会话仍在运行，请停止生成或等待结束后再删除');
        // A repair is independent source history, but must not link to a missing transcript.
        await tx.query('UPDATE source_repairs SET conversation_id=NULL WHERE conversation_id=$1', [conversationId]);
        await tx.query("UPDATE ai_model_calls SET context=context-'conversationId' WHERE context->>'conversationId'=$1", [conversationId]);
        // agent_messages (including tool traces and repair prompts) cascade with the owner row.
        await tx.query('DELETE FROM agent_conversations WHERE id=$1', [conversationId]);
        return true;
      });
    },
    /** Compaction record replace/update for manual `/compact` and auto runs. */
    async setCompaction(
      conversationId: string,
      record: CompactionRecord | null,
    ) {
      if (record === null) {
        await db.query(
          'UPDATE agent_conversations SET compaction=NULL,updated_at=clock_timestamp() WHERE id=$1',
          [conversationId],
        );
        return;
      }
      await db.query(
        'UPDATE agent_conversations SET compaction=$2::jsonb,updated_at=clock_timestamp() WHERE id=$1',
        [conversationId, JSON.stringify(record)],
      );
    },
  };
}
export type ConversationStore = ReturnType<typeof createConversationStore>;
