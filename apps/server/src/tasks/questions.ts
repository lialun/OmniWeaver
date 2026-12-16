import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Database } from '../persistence/database.ts';
import { withoutAssetReferences, type PreserveAssetReferences } from '../persistence/asset-references.ts';
import { redact, redactData } from '../ai/redaction.ts';

export const taskQuestionInput = z.strictObject({
  taskId: z.uuid().toLowerCase(),
  key: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(120),
  question: z.string().trim().min(1).max(8000),
  evidence: z.string().max(16000).default(''),
  assetIds: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(8).default([]),
  context: z.json().default(null),
});
export const taskQuestionLookup = taskQuestionInput.pick({ taskId: true, key: true });
export const taskQuestionListInput = z.strictObject({
  taskId: taskQuestionInput.shape.taskId,
  limit: z.number().int().min(1).max(100).default(50),
});
export interface QuestionScope { taskId: string; id: string }

/** Durable human questions. Workflows own matching, notification and continuation. */
export function createTaskQuestionService(db: Database, preserveReferences: PreserveAssetReferences = withoutAssetReferences) {
  function checkScope(taskId: string, scope?: QuestionScope) {
    if (scope && scope.taskId !== taskId)
      throw new CollectionError('TASK_RESOURCE_DENIED');
  }
  function view(row: Record<string, unknown>) {
    const conversationId = row.conversation_id ? String(row.conversation_id) : null;
    return {
      id: String(row.id), taskId: String(row.task_id), key: String(row.question_key),
      title: String(row.title), question: String(row.question), evidence: String(row.evidence),
      assetIds: row.asset_ids, context: row.context,
      status: row.answer_text === null ? 'pending' : 'replied',
      conversationId, conversationHref: conversationId ? `#chat/${conversationId}` : null,
      answer: row.answer_text === null ? null : {
        text: String(row.answer_text), messageId: String(row.answer_message_id),
        sequence: Number(row.answer_sequence),
      },
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
  return {
    /** Native chat has already validated and normalized this conversation ID. */
    async ownsConversation(conversationId: string) {
      const result = await db.query(
        'SELECT 1 FROM task_questions WHERE conversation_id=$1 LIMIT 1',
        [conversationId],
      );
      return result.rows.length > 0;
    },
    async ask(input: unknown, scope?: QuestionScope) {
      const parsed = taskQuestionInput.safeParse(input);
      if (!parsed.success) throw new CollectionError('INVALID_ARGUMENT', '待确认问题参数无效');
      const data = parsed.data;
      checkScope(data.taskId, scope);
      const context = redactData(data.context);
      if (Buffer.byteLength(JSON.stringify(context)) > 64 * 1024)
        throw new CollectionError('TASK_DATA_LIMIT', '问题上下文超过大小限制');
      return preserveReferences([data.assetIds, context, redact(data.question), redact(data.evidence)], () => db.transaction(async tx => {
        // Serialize duplicate asks without allocating a second conversation.
        const task = (await tx.query('SELECT id FROM processing_tasks WHERE id=$1 FOR UPDATE', [data.taskId])).rows[0];
        if (!task) throw new CollectionError('TASK_NOT_FOUND');
        if (scope && !(await tx.query('SELECT id FROM processing_runs WHERE id=$1 AND task_id=$2', [scope.id, data.taskId])).rows.length)
          throw new CollectionError('TASK_RESOURCE_DENIED');
        const existing = (await tx.query('SELECT * FROM task_questions WHERE task_id=$1 AND question_key=$2', [data.taskId, data.key])).rows[0];
        if (existing) return { question: view(existing), created: false };
        const id = randomUUID(), conversationId = randomUUID(), messageId = randomUUID();
        const text = String(redact([
          data.question,
          data.evidence ? '\n已提取的文字证据：\n' + data.evidence : '',
          ...data.assetIds.map((assetId, i) => `\n[查看原图 ${i + 1}](/api/assets/${assetId})`),
          '\n请直接回复，也可以说明暂时不知道或需要补充哪些信息。回复会交给工作流判断；回复本身不代表人物已经确认。',
        ].join('\n')));
        await tx.query("INSERT INTO agent_conversations(id,kind,status,title) VALUES($1,'internal_chat','completed',$2)", [conversationId, '待确认｜' + String(redact(data.title))]);
        await tx.query("INSERT INTO agent_messages(id,conversation_id,sequence,role,content) VALUES($1,$2,1,'assistant',$3::jsonb)", [messageId, conversationId, JSON.stringify({ uiMessage: {
          id: messageId, role: 'assistant', parts: [{ type: 'text', text }],
          metadata: { status: 'completed' },
        } })]);
        const row = (await tx.query(`INSERT INTO task_questions(id,task_id,question_key,title,question,evidence,asset_ids,context,conversation_id)
          VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9) RETURNING *`, [id, data.taskId, data.key,
          redact(data.title), redact(data.question), redact(data.evidence), JSON.stringify(data.assetIds), JSON.stringify(context), conversationId])).rows[0]!;
        return { question: view(row), created: true };
      }));
    },
    async get(taskId: string, key: string, scope?: QuestionScope) {
      const parsed = taskQuestionLookup.safeParse({ taskId, key });
      if (!parsed.success) throw new CollectionError('INVALID_ARGUMENT', '待确认问题查询参数无效');
      checkScope(parsed.data.taskId, scope);
      const row = (await db.query('SELECT * FROM task_questions WHERE task_id=$1 AND question_key=$2', [parsed.data.taskId, parsed.data.key])).rows[0];
      return { question: row ? view(row) : null };
    },
    async list(taskId: string, limit = 50, scope?: QuestionScope) {
      const parsed = taskQuestionListInput.safeParse({ taskId, limit });
      if (!parsed.success) throw new CollectionError('INVALID_ARGUMENT', '待确认问题查询参数无效');
      checkScope(parsed.data.taskId, scope);
      const rows = (await db.query('SELECT * FROM task_questions WHERE task_id=$1 ORDER BY updated_at DESC,id DESC LIMIT $2', [parsed.data.taskId, parsed.data.limit])).rows;
      return { items: rows.map(view) };
    },
    /** Only persisted native user text can become an answer; never model/tool text. */
    async captureReply(conversationId: string, messageId: string) {
      return db.transaction(async tx => {
        const question = (await tx.query('SELECT * FROM task_questions WHERE conversation_id=$1 FOR UPDATE', [conversationId])).rows[0];
        if (!question) return null;
        const message = (await tx.query("SELECT sequence,content FROM agent_messages WHERE conversation_id=$1 AND role='user' AND content->'uiMessage'->>'id'=$2 ORDER BY sequence LIMIT 1", [conversationId, messageId])).rows[0];
        if (!message) throw new CollectionError('CONVERSATION_MESSAGE_CONFLICT');
        const ui = (message.content as { uiMessage?: { parts?: Array<{ type: string; text?: string }> } }).uiMessage;
        const text = ui?.parts?.filter(p => p.type === 'text').map(p => p.text ?? '').join('\n').trim();
        if (!text || text === '/compact') return view(question);
        if (Number(message.sequence) <= Number(question.answer_sequence)) return view(question);
        const row = (await tx.query(`UPDATE task_questions SET answer_text=$2,answer_message_id=$3,answer_sequence=$4,updated_at=clock_timestamp()
          WHERE id=$1 RETURNING *`, [question.id, text, messageId, message.sequence])).rows[0]!;
        return view(row);
      });
    },
  };
}
export type TaskQuestionService = ReturnType<typeof createTaskQuestionService>;
