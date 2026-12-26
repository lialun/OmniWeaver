import { randomUUID } from 'node:crypto';
import type { AppContext, Json } from '@omniweaver/sdk';
import type { ChatMsg, ChatTier } from './catalog.ts';
import { complete, get_route, list_routes } from './gateway.ts';

// ==================== Internal Progressive Action Dispatcher ====================

export async function discover(ctx: AppContext, input: { appId?: string; query?: string }) {
  const [actions, skills] = await Promise.all([
    ctx.actions.list({ publicOnly: true, appId: input.appId, query: input.query }),
    ctx.skills.list({ appId: input.appId, query: input.query }),
  ]);
  if (!input.appId && !input.query) {
    const byMod = new Map<
      string,
      { id: string; name: string; publicActions: number; skills: number }
    >();
    for (const a of actions) {
      const cur = byMod.get(a.appId) ?? { id: a.appId, name: a.appName, publicActions: 0, skills: 0 };
      cur.publicActions += 1;
      byMod.set(a.appId, cur);
    }
    for (const s of skills) {
      const cur = byMod.get(s.appId) ?? { id: s.appId, name: s.appName, publicActions: 0, skills: 0 };
      cur.skills += 1;
      byMod.set(s.appId, cur);
    }
    return {
      level: 'apps',
      hint: "Pass appId or query to inspect that app's public actions and skill summaries; call read_skill to read a full skill guide.",
      apps: [...byMod.values()],
    };
  }
  return {
    level: 'app_detail',
    actions: actions.map((a) => ({
      actionId: a.actionId,
      title: a.title,
      description: a.description,
      uiHint: a.uiHint ?? null,
      requiresSkills: a.requiresSkills ?? [],
      inputSchema: a.inputSchema,
    })),
    skills: skills.map((s) => ({
      uri: s.uri,
      appId: s.appId,
      skillId: s.skillId,
      title: s.title,
      whenToUse: s.whenToUse,
    })),
  };
}

const SESSION_SKILL_TTL_MS = 30 * 60 * 1000;
const sessionReadSkills = new Map<string, { skills: Set<string>; expiresAt: number }>();

export function markSessionSkillRead(sessionKey: string, uri: string) {
  const now = Date.now();
  let entry = sessionReadSkills.get(sessionKey);
  if (!entry || entry.expiresAt <= now) {
    entry = { skills: new Set(), expiresAt: now + SESSION_SKILL_TTL_MS };
    sessionReadSkills.set(sessionKey, entry);
  } else {
    entry.expiresAt = now + SESSION_SKILL_TTL_MS;
  }
  entry.skills.add(uri);
}

export async function checkSessionSkillGate(
  ctx: AppContext,
  sessionKey: string,
  actionId: string,
) {
  const actions = await ctx.actions.list({ publicOnly: true });
  const target = actions.find((a) => a.actionId === actionId);
  const req = target?.requiresSkills ?? [];
  if (!req.length) return null;
  const now = Date.now();
  const entry = sessionReadSkills.get(sessionKey);
  const readSet = entry && entry.expiresAt > now ? entry.skills : undefined;
  const missing = req.filter((u) => !readSet?.has(u));
  if (!missing.length) return null;
  const [m, s] = missing[0]!.split('/');
  return {
    error: 'SKILL_REQUIRED',
    message: `Read the required skill(s) before invoking ${actionId}: ${missing.join(', ')}`,
    requiredSkills: missing,
    requiredAction: { tool: 'read_skill', arguments: { appId: m, skillId: s } },
  };
}

export async function read_skill(ctx: AppContext, input: { appId: string; skillId: string }) {
  const res = await ctx.skills.read(input.appId, input.skillId);
  const callerKey = ctx.caller?.recordId || ctx.caller?.appId || 'internal';
  markSessionSkillRead('invoke:' + callerKey, `${input.appId}/${input.skillId}`);
  return res;
}

export async function invoke(
  ctx: AppContext,
  input: { actionId: string; input?: Json },
  options?: { sessionKey?: string },
) {
  const allowed = await ctx.actions.list({ publicOnly: true });
  const target = allowed.find((a) => a.actionId === input.actionId);
  if (!target) {
    throw new Error(`Public action not found or not exposed (public: true): ${input.actionId}`);
  }
  const callerKey = ctx.caller?.recordId || ctx.caller?.appId || 'internal';
  const gateKey = options?.sessionKey || 'invoke:' + callerKey;
  const blocked = await checkSessionSkillGate(ctx, gateKey, target.actionId);
  if (blocked) {
    throw new Error(blocked.message);
  }
  const result = await ctx.actions.call(input.actionId, (input.input ?? {}) as Json);
  return {
    actionId: target.actionId,
    title: target.title,
    uiHint: target.uiHint ?? null,
    result,
  };
}

// ==================== Conversations, Channels & Tool Cards ====================

export interface AgentChannelDescriptor {
  id: string;
  icon: string;
  order: number;
  title: Record<string, string> | string;
  description?: Record<string, string> | string;
  systemPromptAddon?: string;
  blockedActions?: string[];
  suppressDefaultUiHints?: boolean;
  maxRoundsWrapUpPrompt?: string;
  starterPrompt?: {
    icon?: string;
    title: Record<string, string> | string;
    desc: Record<string, string> | string;
    prompt: Record<string, string> | string;
  };
  count?: number;
}

type LiveRunStep = {
  actionId: string;
  stepId: string;
  title: string;
  status: 'running' | 'ok' | 'skip' | 'warn' | 'error';
  detail: string;
};

type LiveRunState = {
  conversationId: string;
  steps: LiveRunStep[];
  text: string;
  startedAt: string;
};

const LIVE_RUNS_KEY = '__omniweaver_agent_live_runs__';
function getLiveRunsMap(): Map<string, LiveRunState> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[LIVE_RUNS_KEY] instanceof Map)) {
    g[LIVE_RUNS_KEY] = new Map<string, LiveRunState>();
  }
  return g[LIVE_RUNS_KEY] as Map<string, LiveRunState>;
}

export async function list_conversations(
  ctx: AppContext,
  input: { limit?: number; channel?: string } = {},
) {
  const ch = input.channel?.trim();
  const limit = Math.max(1, Math.min(200, Number(input.limit ?? 80)));
  if (ch && ch !== 'all') {
    const res = await ctx.db.query(
      "SELECT conversation_id, title, profile_id, pinned, COALESCE(channel, 'chat') AS channel, created_at, updated_at FROM agent_conversations WHERE COALESCE(channel, 'chat') = $1 ORDER BY pinned DESC, updated_at DESC",
      [ch],
      limit,
    );
    return { items: res.rows, activeConversationIds: [...getLiveRunsMap().keys()] };
  }
  const res = await ctx.db.query(
    "SELECT conversation_id, title, profile_id, pinned, COALESCE(channel, 'chat') AS channel, created_at, updated_at FROM agent_conversations ORDER BY pinned DESC, updated_at DESC",
    [],
    limit,
  );
  return { items: res.rows, activeConversationIds: [...getLiveRunsMap().keys()] };
}

export async function resolveToolUiCards(
  ctx: AppContext,
  payload: { actionId: string; input?: Json; output: Json },
): Promise<Array<Record<string, Json>>> {
  const items = await ctx.extensions
    .blocks('agent.tool_ui', {
      actionId: payload.actionId,
      input: payload.input ?? {},
      output: payload.output,
      lang: ctx.language,
    })
    .catch(() => []);
  const cards: Array<Record<string, Json>> = [];
  for (const item of items) {
    const raw = item.blocks;
    const arr = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const c of arr) {
      if (c && typeof c === 'object' && !Array.isArray(c)) {
        cards.push({
          kind: 'rich_card',
          actionId: payload.actionId,
          contributorId: item.contributorId,
          card: c as Record<string, Json>,
        });
      }
    }
  }
  return cards;
}

export async function list_channels(ctx: AppContext) {
  const [extList, cntRes] = await Promise.all([
    ctx.extensions.blocks('agent.channel', { lang: ctx.language }).catch(() => []),
    ctx.db.query(
      `SELECT COALESCE(channel, 'chat') AS channel, count(*)::int AS cnt
       FROM agent_conversations
       GROUP BY 1`,
      [],
      50,
    ),
  ]);
  const counts = new Map<string, number>();
  let total = 0;
  for (const r of cntRes.rows) {
    const ch = String(r.channel || 'chat');
    const c = Number(r.cnt || 0);
    counts.set(ch, c);
    total += c;
  }

  const dynamicMap = new Map<string, AgentChannelDescriptor>();
  for (const ext of extList) {
    const raw = ext.blocks;
    const arr = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      if (!id || id === 'all' || id === 'chat') continue;
      dynamicMap.set(id, {
        id,
        icon: typeof obj.icon === 'string' && obj.icon.trim() ? obj.icon.trim() : '⚡',
        order: Number(obj.order ?? 50) || 50,
        title: (obj.title as Record<string, string> | string) ?? id,
        description: obj.description as Record<string, string> | string | undefined,
        ...(typeof obj.systemPromptAddon === 'string' && obj.systemPromptAddon.trim()
          ? { systemPromptAddon: obj.systemPromptAddon.trim() }
          : {}),
        ...(Array.isArray(obj.blockedActions)
          ? { blockedActions: obj.blockedActions.map(String).filter(Boolean) }
          : {}),
        ...(obj.suppressDefaultUiHints === true ? { suppressDefaultUiHints: true } : {}),
        ...(typeof obj.maxRoundsWrapUpPrompt === 'string' && obj.maxRoundsWrapUpPrompt.trim()
          ? { maxRoundsWrapUpPrompt: obj.maxRoundsWrapUpPrompt.trim() }
          : {}),
        ...(obj.starterPrompt && typeof obj.starterPrompt === 'object'
          ? { starterPrompt: obj.starterPrompt as AgentChannelDescriptor['starterPrompt'] }
          : {}),
        count: counts.get(id) ?? 0,
      });
    }
  }

  for (const [ch, cnt] of counts.entries()) {
    if (ch !== 'chat' && !dynamicMap.has(ch) && cnt > 0) {
      dynamicMap.set(ch, {
        id: ch,
        icon: '📌',
        order: 99,
        title: ch,
        count: cnt,
      });
    }
  }

  const dynamicChannels = [...dynamicMap.values()].sort(
    (a, b) => a.order - b.order || a.id.localeCompare(b.id),
  );
  return {
    total,
    locale: ctx.locale,
    language: ctx.language,
    activeConversationIds: [...getLiveRunsMap().keys()],
    channels: [
      { id: 'all', icon: '🗂️', order: 0, title: { en: 'All', 'zh-CN': '全部' }, count: total },
      {
        id: 'chat',
        icon: '💬',
        order: 10,
        title: { en: 'Chat', 'zh-CN': '对话' },
        count: counts.get('chat') ?? 0,
      },
      ...dynamicChannels,
    ],
  };
}

export async function open_channel_thread(
  ctx: AppContext,
  input: {
    channel: string;
    title: string;
    triggerSummary?: string;
    systemPrompt?: string;
    conversationId?: string;
    markLive?: boolean;
  },
) {
  const channel = String(input.channel || 'chat').trim() || 'chat';
  const conversationId = input.conversationId?.trim() || randomUUID();
  const title = String(input.title || '').trim().slice(0, 80) || channel;

  const ex = await ctx.db.query(
    'SELECT conversation_id FROM agent_conversations WHERE conversation_id=$1',
    [conversationId],
    1,
  );
  const sysPrompt =
    typeof input.systemPrompt === 'string' && input.systemPrompt.trim()
      ? input.systemPrompt.trim()
      : null;
  if (!ex.rows.length) {
    await ctx.db.exec(
      'INSERT INTO agent_conversations(conversation_id, title, channel, system_prompt, updated_at) VALUES ($1,$2,$3,$4,clock_timestamp())',
      [conversationId, title, channel, sysPrompt],
    );
  } else {
    await ctx.db.exec(
      'UPDATE agent_conversations SET title=$2, channel=$3, system_prompt=COALESCE($4, system_prompt), updated_at=clock_timestamp() WHERE conversation_id=$1',
      [conversationId, title, channel, sysPrompt],
    );
  }

  if (input.triggerSummary?.trim()) {
    await ctx.db.exec(
      'INSERT INTO agent_messages(message_id, conversation_id, role, content_md) VALUES ($1,$2,$3,$4)',
      [randomUUID(), conversationId, 'user', input.triggerSummary.trim()],
    );
  }

  if (input.markLive === true) {
    if (!getLiveRunsMap().has(conversationId)) {
      getLiveRunsMap().set(conversationId, {
        conversationId,
        steps: [],
        text: '',
        startedAt: new Date().toISOString(),
      });
    }
  } else if (input.markLive === false) {
    getLiveRunsMap().delete(conversationId);
  }

  await ctx.events
    .publish('agent.thread.updated', {
      conversationId,
      channel,
      title,
      phase: input.markLive === false ? 'completed' : 'opened',
    })
    .catch(() => {});

  return { conversationId, channel };
}

export async function emit_tool_progress(
  ctx: AppContext,
  input: {
    actionId: string;
    stepId: string;
    title: string;
    status: 'running' | 'ok' | 'skip' | 'warn' | 'error';
    detail?: string;
    conversationId?: string;
    runId?: string;
  },
) {
  const targetStream = (input.conversationId || input.runId || '').trim();
  const detail = input.detail ?? '';
  if (targetStream) {
    const live = getLiveRunsMap().get(targetStream);
    if (live) {
      const idx = live.steps.findIndex(
        (s) => s.stepId === input.stepId && s.actionId === input.actionId,
      );
      const entry: LiveRunStep = {
        actionId: input.actionId,
        stepId: input.stepId,
        title: input.title,
        status: input.status,
        detail,
      };
      if (idx >= 0) live.steps[idx] = entry;
      else live.steps.push(entry);
    }
    await ctx.events
      .publish(`agent.stream.${targetStream}`, {
        type: 'step_progress',
        actionId: input.actionId,
        stepId: input.stepId,
        title: input.title,
        status: input.status,
        detail,
        conversationId: input.conversationId ?? targetStream,
        timestamp: new Date().toISOString(),
      } as unknown as Json)
      .catch(() => {});
  }
  return { ok: true };
}

export async function append_channel_result(
  ctx: AppContext,
  input: {
    conversationId: string;
    channel?: string;
    title?: string;
    summaryMarkdown: string;
    actionId: string;
    actionInput?: Record<string, Json>;
    actionOutput: Record<string, Json>;
  },
) {
  await ctx.db.exec(
    'UPDATE agent_conversations SET title = COALESCE($2, title), channel = COALESCE($3, channel), updated_at = clock_timestamp() WHERE conversation_id = $1',
    [
      input.conversationId,
      input.title?.trim() ? input.title.trim().slice(0, 80) : null,
      input.channel?.trim() ? input.channel.trim() : null,
    ],
  );

  const customCards = await resolveToolUiCards(ctx, {
    actionId: input.actionId,
    input: (input.actionInput ?? {}) as Json,
    output: input.actionOutput as unknown as Json,
  });
  const toolTrace = [
    {
      name: 'invoke',
      args: { actionId: input.actionId, input: input.actionInput ?? {} },
      result: input.actionOutput as unknown as Json,
    },
  ];
  const messageId = randomUUID();
  await ctx.db.exec(
    'INSERT INTO agent_messages(message_id, conversation_id, role, content_md, tool_calls_json, ui_blocks_json) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)',
    [
      messageId,
      input.conversationId,
      'assistant',
      input.summaryMarkdown,
      JSON.stringify(toolTrace),
      customCards.length ? JSON.stringify(customCards) : null,
    ],
  );
  await ctx.events
    .publish('agent.thread.updated', {
      conversationId: input.conversationId,
      channel: input.channel ?? null,
      messageId,
      phase: 'completed',
    })
    .catch(() => {});

  return {
    ok: true,
    conversationId: input.conversationId,
    messageId,
    uiCardsCount: customCards.length,
  };
}

export async function get_messages(ctx: AppContext, input: { conversationId: string }) {
  const res = await ctx.db.query(
    'SELECT message_id, role, content_md, tool_calls_json, ui_blocks_json, created_at FROM agent_messages WHERE conversation_id=$1 ORDER BY created_at ASC',
    [input.conversationId],
    200,
  );
  const live = getLiveRunsMap().get(input.conversationId) ?? null;
  return {
    conversationId: input.conversationId,
    items: res.rows,
    activeRun: live
      ? {
          conversationId: live.conversationId,
          steps: live.steps,
          text: live.text,
          startedAt: live.startedAt,
        }
      : null,
  };
}

export async function delete_conversation(ctx: AppContext, input: { conversationId: string }) {
  getLiveRunsMap().delete(input.conversationId);
  await ctx.db.exec('DELETE FROM agent_messages WHERE conversation_id=$1', [input.conversationId]);
  await ctx.db.exec('DELETE FROM agent_conversations WHERE conversation_id=$1', [
    input.conversationId,
  ]);
  return { deleted: true, conversationId: input.conversationId };
}

export async function is_run_active(_ctx: AppContext, input: { conversationId: string }) {
  const id = String(input.conversationId || '').trim();
  return { conversationId: id, active: Boolean(id && getLiveRunsMap().has(id)) };
}

// ==================== Universal Zero-Hardcoding Tool Step & Outcome Formatter ====================

const AGENT_TOOLS: Json[] = [
  {
    type: 'function',
    function: {
      name: 'discover',
      description:
        'Progressively discover installed OmniWeaver apps, public business actions (public: true), and Skills. Omit arguments for the app overview; pass appId or query to inspect action descriptions, requiresSkills, and input schemas.',
      parameters: {
        type: 'object',
        properties: {
          appId: { type: 'string', description: 'Optional app ID to inspect in detail.' },
          query: { type: 'string', description: 'Optional keyword filter.' },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_skill',
      description:
        'Load the full Markdown specification for a Skill. Pass appId and skillId separately (never put a slash inside skillId). Call this before invoking actions that declare requiresSkills.',
      parameters: {
        type: 'object',
        properties: {
          appId: {
            type: 'string',
            description: 'Owning app ID (or "platform" for microkernel skills).',
          },
          skillId: { type: 'string', description: 'Skill ID without slash prefix.' },
        },
        required: ['appId', 'skillId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'invoke',
      description:
        'Execute a public OmniWeaver action formatted as "<appId>.<actionName>". Confirm the actionId and schema via discover first.',
      parameters: {
        type: 'object',
        properties: {
          actionId: {
            type: 'string',
            description: 'Public action ID (e.g. "ingest.sources_list").',
          },
          input: { type: 'object', description: 'JSON input object matching the action inputSchema.' },
        },
        required: ['actionId'],
        additionalProperties: false,
      },
    },
  },
];

function shortUrlLabel(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl.trim());
    const path = u.pathname && u.pathname !== '/' ? u.pathname.slice(0, 28) : '';
    return `${u.hostname}${path}`;
  } catch {
    return rawUrl.trim().slice(0, 36);
  }
}

const CONTEXT_ARG_KEYS = [
  'appId',
  'registryAppId',
  'sourceId',
  'adapterId',
  'pipelineId',
  'datasetKey',
  'channelId',
  'siteKey',
  'missionId',
  'providerId',
  'recordId',
  'provider',
  'query',
] as const;

function extractGenericInputTag(inp: Record<string, Json>): string {
  const tags: string[] = [];
  for (const key of CONTEXT_ARG_KEYS) {
    const v = inp[key];
    if (typeof v === 'string' && v.trim()) {
      tags.push(v.trim().slice(0, 36));
      if (tags.length >= 2) break;
    }
  }
  if (typeof inp.url === 'string' && inp.url.trim() && tags.length < 2) {
    const host = shortUrlLabel(inp.url);
    if (host) tags.push(host);
  }
  return tags.join(' · ');
}

function describeToolStep(
  ctx: AppContext,
  name: string,
  args: Record<string, Json>,
  actionTitles: Map<string, string>,
): string {
  if (name === 'discover') {
    if (typeof args.appId === 'string' && args.appId) {
      return ctx.t('step.discoverApp', { appId: args.appId });
    }
    if (typeof args.query === 'string' && args.query) {
      return ctx.t('step.discoverQuery', { query: args.query.slice(0, 36) });
    }
    return ctx.t('step.discover');
  }
  if (name === 'read_skill') {
    return ctx.t('step.readSkill', {
      appId: String(args.appId || ''),
      skillId: String(args.skillId || ''),
    });
  }
  if (name === 'invoke') {
    const act = String(args.actionId || 'invoke');
    const title = actionTitles.get(act) || act;
    const inp =
      args.input && typeof args.input === 'object' && !Array.isArray(args.input)
        ? (args.input as Record<string, Json>)
        : {};
    const tag = extractGenericInputTag(inp);
    return tag ? `${title} (${tag})` : title;
  }
  return ctx.t('step.invoke', { actionId: name });
}

function summarizeToolOutcome(
  ctx: AppContext,
  name: string,
  args: Record<string, Json>,
  result: Json,
): { ok: boolean; detail: string } {
  const obj =
    result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, Json>)
      : null;
  if (!obj) return { ok: true, detail: ctx.t('sum.done') };
  if (typeof obj.error === 'string' && obj.error) {
    return { ok: false, detail: obj.error.slice(0, 180) };
  }
  const inner = (
    obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)
      ? (obj.result as Record<string, Json>)
      : obj
  ) as Record<string, Json>;

  if (typeof inner.error === 'string' && inner.error) {
    return { ok: false, detail: inner.error.slice(0, 180) };
  }
  if (inner.ok === false || inner.status === 'failed' || inner.status === 'error') {
    const msg =
      typeof inner.errorMessage === 'string' && inner.errorMessage
        ? inner.errorMessage
        : typeof inner.message === 'string' && inner.message
          ? inner.message
          : ctx.t('set.statusErr');
    return { ok: false, detail: msg.slice(0, 180) };
  }

  if (name === 'discover') {
    const apps = Array.isArray(inner.apps) ? inner.apps.length : 0;
    const acts = Array.isArray(inner.actions) ? inner.actions.length : 0;
    if (acts > 0) return { ok: true, detail: ctx.t('sum.foundActions', { n: acts }) };
    if (apps > 0) return { ok: true, detail: ctx.t('sum.listedApps', { n: apps }) };
    return { ok: true, detail: ctx.t('sum.done') };
  }

  if (name === 'read_skill') {
    const title =
      typeof inner.title === 'string' && inner.title
        ? inner.title
        : `${String(args.appId || '')}/${String(args.skillId || '')}`;
    return { ok: true, detail: ctx.t('sum.loadedSkill', { title }) };
  }

  if (typeof inner.summary === 'string' && inner.summary.trim()) {
    return { ok: true, detail: inner.summary.trim().slice(0, 160) };
  }
  if (typeof inner.message === 'string' && inner.message.trim()) {
    const ok = inner.valid === false ? false : true;
    return { ok, detail: inner.message.trim().slice(0, 160) };
  }
  if (typeof inner.validItemCount === 'number' || typeof inner.fetchedCount === 'number') {
    const fetched = Number(inner.fetchedCount ?? 0);
    const valid = Number(inner.validItemCount ?? 0);
    return {
      ok: valid > 0,
      detail:
        valid > 0
          ? ctx.t('sum.previewOk', { fetched, valid })
          : ctx.t('sum.previewZero', { fetched }),
    };
  }
  if (typeof inner.insertedCount === 'number' || typeof inner.inserted === 'number') {
    return {
      ok: true,
      detail: ctx.t('sum.runOk', {
        inserted: Number(inner.insertedCount ?? inner.inserted ?? 0),
        updated: Number(inner.updatedCount ?? inner.updated ?? 0),
      }),
    };
  }
  if (typeof inner.prNumber === 'number' && inner.prNumber > 0) {
    return { ok: true, detail: `PR #${inner.prNumber}` };
  }
  if (typeof inner.filename === 'string' && inner.filename && typeof inner.bytes === 'number') {
    const kb = Math.max(1, Math.round(inner.bytes / 1024));
    return { ok: true, detail: `${inner.filename} (${kb} KB)` };
  }
  if (Array.isArray(inner.items)) {
    return { ok: true, detail: ctx.t('ui.rowsCount', { n: inner.items.length }) };
  }
  if (Array.isArray(inner.results)) {
    return { ok: true, detail: ctx.t('ui.rowsCount', { n: inner.results.length }) };
  }
  if (typeof inner.revision === 'number') {
    return { ok: true, detail: ctx.t('sum.saved', { rev: String(inner.revision) }) };
  }
  if (typeof inner.status === 'number') {
    return { ok: inner.status >= 200 && inner.status < 400, detail: `HTTP ${inner.status}` };
  }
  return { ok: true, detail: ctx.t('sum.done') };
}

export async function chat_send(
  ctx: AppContext,
  input: {
    conversationId?: string;
    message: string;
    profileId?: string;
    tier?: ChatTier;
    channel?: string;
    title?: string;
    maxRounds?: number;
    skipUserMessage?: boolean;
    systemInstruction?: string;
  },
) {
  const conversationId = input.conversationId || randomUUID();
  const streamKey = conversationId;
  const requestedChannel =
    typeof input.channel === 'string' && input.channel.trim() ? input.channel.trim() : null;
  const requestedTitle =
    typeof input.title === 'string' && input.title.trim()
      ? input.title.trim().slice(0, 80)
      : null;
  const maxRounds = Math.min(20, Math.max(1, Number(input.maxRounds ?? 12)));

  const existingConv = await ctx.db.query(
    'SELECT conversation_id, channel, system_prompt FROM agent_conversations WHERE conversation_id=$1',
    [conversationId],
    1,
  );
  let activeChannel = requestedChannel || 'chat';
  const convSystemPrompt =
    existingConv.rows.length && typeof existingConv.rows[0]!.system_prompt === 'string'
      ? existingConv.rows[0]!.system_prompt.trim()
      : '';
  if (!existingConv.rows.length) {
    const title = requestedTitle || input.message.trim().slice(0, 48) || ctx.t('ui.newChat');
    await ctx.db.exec(
      'INSERT INTO agent_conversations(conversation_id, title, profile_id, channel) VALUES ($1,$2,$3,$4)',
      [conversationId, title, input.profileId ?? null, activeChannel],
    );
  } else {
    activeChannel = requestedChannel || String(existingConv.rows[0]!.channel || 'chat');
    await ctx.db.exec(
      'UPDATE agent_conversations SET title = COALESCE($2, title), channel = COALESCE($3, channel), updated_at=clock_timestamp() WHERE conversation_id=$1',
      [conversationId, requestedTitle, requestedChannel],
    );
  }

  if (!input.skipUserMessage) {
    await ctx.db.exec(
      'INSERT INTO agent_messages(message_id, conversation_id, role, content_md) VALUES ($1,$2,$3,$4)',
      [randomUUID(), conversationId, 'user', input.message],
    );
  }

  const [hist, channelsMeta, publicActions] = await Promise.all([
    ctx.db.query(
      'SELECT role, content_md FROM agent_messages WHERE conversation_id=$1 ORDER BY created_at ASC',
      [conversationId],
      30,
    ),
    list_channels(ctx).catch(() => ({ channels: [] as AgentChannelDescriptor[] })),
    ctx.actions.list({ publicOnly: true }).catch(() => []),
  ]);
  const actionTitles = new Map<string, string>(
    publicActions.map((a) => [a.actionId, a.title || a.actionId]),
  );

  const activeChanMeta = (channelsMeta.channels.find(
    (c) => c.id === activeChannel && activeChannel !== 'all' && activeChannel !== 'chat',
  ) ?? null) as AgentChannelDescriptor | null;
  const blockedActions = new Set(activeChanMeta?.blockedActions ?? []);
  const suppressDefaultUiHints = Boolean(activeChanMeta?.suppressDefaultUiHints);

  const extraSystemParts = [
    activeChanMeta?.systemPromptAddon ?? '',
    convSystemPrompt,
    typeof input.systemInstruction === 'string' ? input.systemInstruction.trim() : '',
  ].filter(Boolean);

  const baseSystemContent = [
    '<role>',
    'You are the OmniWeaver AI Assistant operating through three tools: discover, read_skill, and invoke.',
    '</role>',
    '<tool_workflow>',
    '- Before executing any create, update, or configuration mutation, call discover to inspect available actions and requiresSkills, then read_skill to load the full specification.',
    '- Always pass appId and skillId separately to read_skill (never include a slash in skillId).',
    '- Never invent action IDs, parameter names, URLs, or record keys.',
    '</tool_workflow>',
    '<grounding_and_safety>',
    '- Base every claim strictly on observed tool outputs. Quote exact numbers and state uncertainty plainly when evidence is incomplete.',
    '- Distinguish transient network/rate-limit errors from genuine authentication expiry. Never attempt to bypass CAPTCHAs, paywalls, or login walls.',
    '- Ask for explicit user confirmation before irreversible deletions or uninstalls.',
    '</grounding_and_safety>',
    '<ui_cards>',
    '- When a tool result includes uiRendered: true, the UI already renders the full interactive card, timeline, diffs, and samples. Keep your text concise and avoid repeating card contents verbatim.',
    '</ui_cards>',
    '<language>',
    `- Respond clearly and concisely in the user's active locale (${ctx.locale}).`,
    '</language>',
  ].join('\n');

  const messages: ChatMsg[] = [
    {
      role: 'system',
      content: extraSystemParts.length
        ? `${baseSystemContent}\n\n---\n${extraSystemParts.join('\n\n')}`
        : baseSystemContent,
    },
    ...hist.rows.map((r) => ({
      role: String(r.role) as 'user' | 'assistant',
      content: String(r.content_md ?? ''),
    })),
  ];

  const stripLargeStrings = (v: unknown, depth = 0): unknown => {
    if (depth > 8 || v === null || v === undefined) return v;
    if (
      typeof v === 'string' &&
      v.length > 10_000 &&
      /^(data:image\/|iVBORw0KGgo|\/9j\/)/.test(v)
    ) {
      return `[omitted binary payload: ${v.length} chars]`;
    }
    if (Array.isArray(v)) return v.map((x) => stripLargeStrings(x, depth + 1));
    if (typeof v === 'object') {
      const o: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        o[k] = stripLargeStrings(val, depth + 1);
      }
      return o;
    }
    return v;
  };

  const toolTrace: Array<Record<string, Json>> = [];
  const uiBlocks: Array<Record<string, Json>> = [];
  let finalContent = '';
  let exhaustedWithToolCalls = false;
  const liveRuns = getLiveRunsMap();
  const liveRun: LiveRunState = {
    conversationId,
    steps: [],
    text: '',
    startedAt: new Date().toISOString(),
  };
  liveRuns.set(conversationId, liveRun);

  try {
    for (let round = 0; round < maxRounds; round++) {
      if (round > 0 && liveRun.text) {
        liveRun.text = '';
        await ctx.events
          .publish(`agent.stream.${streamKey}`, { type: 'round_reset', conversationId })
          .catch(() => {});
      }
      const channelConsumerKey =
        activeChannel && activeChannel !== 'chat' ? activeChannel : 'agent';
      const explicitTier: ChatTier | undefined =
        input.tier === 'fast' || input.tier === 'smart' ? input.tier : undefined;
      const res = await complete(ctx, {
        profileId: input.profileId,
        tier: explicitTier ?? 'smart',
        skipRoute: Boolean(explicitTier),
        callerModule: channelConsumerKey,
        messages,
        tools: AGENT_TOOLS,
        streamRunId: streamKey,
      });
      finalContent = res.content;
      if (res.content) liveRun.text = res.content;
      if (!res.toolCalls.length) {
        exhaustedWithToolCalls = false;
        break;
      }

      exhaustedWithToolCalls = round === maxRounds - 1;
      messages.push({ role: 'assistant', content: res.content || '', tool_calls: res.toolCalls });
      for (const tc of res.toolCalls) {
        let args: Record<string, Json> = {};
        try {
          args = JSON.parse(tc.function.arguments || '{}');
        } catch {
          args = {};
        }
        const stepLabel = describeToolStep(ctx, tc.function.name, args, actionTitles);
        const targetAct =
          typeof args.actionId === 'string' && args.actionId ? args.actionId : tc.function.name;
        const stepStartedAt = Date.now();
        liveRun.steps.push({
          actionId: targetAct,
          stepId: tc.id,
          title: stepLabel,
          status: 'running',
          detail: ctx.t('ui.loading'),
        });
        await ctx.events.publish(`agent.stream.${streamKey}`, {
          type: 'tool_start',
          id: tc.id,
          name: tc.function.name,
          args,
          label: stepLabel,
        });
        let toolResult: Json;
        try {
          if (tc.function.name === 'discover') {
            toolResult = (await discover(
              ctx,
              args as { appId?: string; query?: string },
            )) as unknown as Json;
          } else if (tc.function.name === 'read_skill') {
            const rs = args as { appId: string; skillId: string };
            toolResult = (await read_skill(ctx, rs)) as unknown as Json;
            markSessionSkillRead('conv:' + conversationId, `${rs.appId}/${rs.skillId}`);
          } else if (tc.function.name === 'invoke') {
            const invArgs = args as { actionId: string; input?: Json };
            if (blockedActions.has(invArgs.actionId)) {
              toolResult = {
                error: `ACTION_BLOCKED_IN_CHANNEL: "${invArgs.actionId}" is blocked inside channel "${activeChannel}" to prevent recursive execution.`,
              };
            } else {
              const blocked = await checkSessionSkillGate(
                ctx,
                'conv:' + conversationId,
                invArgs.actionId,
              );
              if (blocked) {
                toolResult = blocked as unknown as Json;
              } else {
                const invoked = await invoke(ctx, invArgs, {
                  sessionKey: 'conv:' + conversationId,
                });
                const customCards = await resolveToolUiCards(ctx, {
                  actionId: invoked.actionId,
                  input: invArgs.input,
                  output: invoked.result as Json,
                });
                if (customCards.length > 0) {
                  uiBlocks.push(...customCards);
                  toolResult = { ...(invoked as Record<string, Json>), uiRendered: true };
                } else {
                  toolResult = invoked as unknown as Json;
                  if (invoked.uiHint && !suppressDefaultUiHints) {
                    uiBlocks.push({
                      kind: invoked.uiHint,
                      title: invoked.title,
                      actionId: invoked.actionId,
                      data: invoked.result as Json,
                    });
                  }
                }
              }
            }
          } else {
            toolResult = { error: `Unknown tool: ${tc.function.name}` };
          }
        } catch (err) {
          toolResult = { error: err instanceof Error ? err.message : String(err) };
        }
        const stepDurationMs = Date.now() - stepStartedAt;
        const outcome = summarizeToolOutcome(ctx, tc.function.name, args, toolResult);
        toolTrace.push({
          name: tc.function.name,
          args,
          result: stripLargeStrings(toolResult) as Json,
          label: stepLabel,
          ok: outcome.ok,
          summary: outcome.detail,
          durationMs: stepDurationMs,
        });
        const liveIdx = liveRun.steps.findIndex((s) => s.stepId === tc.id);
        if (liveIdx >= 0) {
          liveRun.steps[liveIdx] = {
            ...liveRun.steps[liveIdx]!,
            title: stepLabel,
            status: outcome.ok ? 'ok' : 'warn',
            detail: outcome.detail,
          };
        }
        await ctx.events.publish(`agent.stream.${streamKey}`, {
          type: 'tool_end',
          id: tc.id,
          name: tc.function.name,
          label: stepLabel,
          ok: outcome.ok,
          summary: outcome.detail,
          durationMs: stepDurationMs,
        });
        const serialized = JSON.stringify(stripLargeStrings(toolResult));
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content:
            serialized.length > 32000
              ? serialized.slice(0, 32000) + '\n...[truncated]'
              : serialized,
        });
      }
    }

    if (exhaustedWithToolCalls) {
      liveRun.text = '';
      await ctx.events
        .publish(`agent.stream.${streamKey}`, { type: 'round_reset', conversationId })
        .catch(() => {});
      const wrapUp =
        activeChanMeta?.maxRoundsWrapUpPrompt ||
        `Tool-call limit reached for this turn. Stop calling tools and give a concise, structured summary based strictly on the verified observations gathered so far, noting any open questions or recommended next steps. Respond in the user's active locale (${ctx.locale}).`;
      messages.push({ role: 'user', content: wrapUp });
      const channelConsumerKey =
        activeChannel && activeChannel !== 'chat' ? activeChannel : 'agent';
      const explicitTier: ChatTier | undefined =
        input.tier === 'fast' || input.tier === 'smart' ? input.tier : undefined;
      const wrapRes = await complete(ctx, {
        profileId: input.profileId,
        tier: explicitTier ?? 'smart',
        skipRoute: Boolean(explicitTier),
        callerModule: channelConsumerKey,
        messages,
        streamRunId: streamKey,
      });
      if (wrapRes.content) {
        finalContent = wrapRes.content;
        liveRun.text = wrapRes.content;
      }
    }

    const assistantMsgId = randomUUID();
    await ctx.db.exec(
      'INSERT INTO agent_messages(message_id, conversation_id, role, content_md, tool_calls_json, ui_blocks_json) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)',
      [
        assistantMsgId,
        conversationId,
        'assistant',
        finalContent,
        toolTrace.length ? JSON.stringify(toolTrace) : null,
        uiBlocks.length ? JSON.stringify(uiBlocks) : null,
      ],
    );
    liveRuns.delete(conversationId);
    await ctx.events.publish(`agent.stream.${streamKey}`, {
      type: 'done',
      conversationId,
      messageId: assistantMsgId,
    });
    await ctx.events.publish('agent.thread.updated', {
      conversationId,
      channel: activeChannel,
      messageId: assistantMsgId,
    });
    return {
      conversationId,
      channel: activeChannel,
      messageId: assistantMsgId,
      content: finalContent,
      toolTrace,
      uiBlocks,
    };
  } catch (err) {
    liveRuns.delete(conversationId);
    const errMsg = err instanceof Error ? err.message : String(err);
    const errMd = ctx.t('error.chatFailed', { msg: errMsg });
    await ctx.db
      .exec(
        'INSERT INTO agent_messages(message_id, conversation_id, role, content_md, tool_calls_json) VALUES ($1,$2,$3,$4,$5::jsonb)',
        [
          randomUUID(),
          conversationId,
          'assistant',
          errMd,
          toolTrace.length ? JSON.stringify(toolTrace) : null,
        ],
      )
      .catch(() => {});
    await ctx.events
      .publish(`agent.stream.${streamKey}`, { type: 'error', conversationId, error: errMsg })
      .catch(() => {});
    await ctx.events
      .publish('agent.thread.updated', {
        conversationId,
        channel: activeChannel,
        phase: 'error',
      })
      .catch(() => {});
    throw err;
  } finally {
    liveRuns.delete(conversationId);
  }
}

// ==================== Universal Context-Driven UI & Package Copilot Extensions ====================

type LocalizedInput = string | Record<string, string>;

export async function consumer_controls(
  ctx: AppContext,
  input: {
    consumerKey?: string;
    defaultAiTier?: 'smart' | 'fast';
    capabilities?: string[];
    compact?: boolean;
    assistant?: {
      id?: string;
      label?: LocalizedInput;
      prompt?: string;
      channel?: string;
      fullWidth?: boolean;
    };
  } = {},
) {
  const allowAi =
    !Array.isArray(input.capabilities) || input.capabilities.length === 0 || input.capabilities.includes('ai');
  const controls: Record<string, Json>[] = [];

  const consumerKey = String(input.consumerKey || '').trim();
  if (allowAi && consumerKey) {
    const routesData = await list_routes(ctx).catch(() => null);
    let found = routesData?.items.find((it) => it.key === consumerKey) ?? null;
    if (!found && (input.defaultAiTier === 'smart' || input.defaultAiTier === 'fast')) {
      const fallback = await get_route(ctx, {
        consumerKey,
        defaultTier: input.defaultAiTier,
      }).catch(() => null);
      if (fallback?.route) {
        found = {
          key: consumerKey,
          defaultTier: input.defaultAiTier,
          effectiveLabel: fallback.route.effectiveLabel,
          value: fallback.route.value,
          options: fallback.route.options,
        } as NonNullable<typeof found>;
      }
    }
    if (found) {
      controls.push({
        kind: 'select',
        id: `agent_route_${found.key}`,
        label: input.compact ? ctx.t('ext.modelCompactLabel') : ctx.t('ext.modelTierLabel'),
        ...(input.compact
          ? { title: ctx.t('ext.activePrefix', { label: found.effectiveLabel }) }
          : {
              badge: found.defaultTier === 'fast' ? ctx.t('ext.badgeFast') : ctx.t('ext.badgeSmart'),
              badgeTone: found.defaultTier === 'fast' ? 'warn' : 'accent',
              description: ctx.t('ext.activePrefix', { label: found.effectiveLabel }),
            }),
        value: found.value,
        options: found.options,
        action: `${ctx.appId}.save_route`,
        input: { consumerKey: found.key, defaultTier: found.defaultTier },
      });
    }
  }

  const prompt = typeof input.assistant?.prompt === 'string' ? input.assistant.prompt.trim() : '';
  if (allowAi && prompt) {
    const channel = typeof input.assistant?.channel === 'string' ? input.assistant.channel.trim() : '';
    controls.push({
      kind: 'action',
      id: typeof input.assistant?.id === 'string' && input.assistant.id.trim()
        ? input.assistant.id.trim()
        : 'agent_context_assist',
      label: ctx.localize(input.assistant?.label, ctx.t('ext.assistDefaultBtn')),
      tone: 'ai',
      ...(input.assistant?.fullWidth ? { fullWidth: true } : {}),
      navigate: {
        route: `app:${ctx.appId}:assistant`,
        params: {
          ...(channel ? { channel } : {}),
          prompt,
        },
      },
    });
  }

  return { controls };
}

export async function object_settings(
  ctx: AppContext,
  input: {
    consumerKey?: string;
    defaultAiTier?: 'smart' | 'fast';
    capabilities?: string[];
    assistant?: {
      id?: string;
      sectionTitle?: LocalizedInput;
      slot?: string;
      order?: number;
      label?: LocalizedInput;
      description?: LocalizedInput;
      buttonLabel?: LocalizedInput;
      prompt?: string;
      channel?: string;
    };
  } = {},
) {
  const allowAi =
    !Array.isArray(input.capabilities) || input.capabilities.length === 0 || input.capabilities.includes('ai');
  if (!allowAi) return { sections: [] };

  const sections: Array<Record<string, Json>> = [];
  const consumerKey = String(input.consumerKey || '').trim();
  if (consumerKey) {
    const routesData = await list_routes(ctx).catch(() => null);
    let found = routesData?.items.find((it) => it.key === consumerKey) ?? null;
    if (!found && (input.defaultAiTier === 'smart' || input.defaultAiTier === 'fast')) {
      const fallback = await get_route(ctx, {
        consumerKey,
        defaultTier: input.defaultAiTier,
      }).catch(() => null);
      if (fallback?.route) {
        found = {
          key: consumerKey,
          defaultTier: input.defaultAiTier,
          effectiveLabel: fallback.route.effectiveLabel,
          value: fallback.route.value,
          options: fallback.route.options,
        } as NonNullable<typeof found>;
      }
    }
    if (found) {
      sections.push({
        id: `agent_route_sec_${found.key}`,
        sectionTitle: ctx.t('ext.modelTierLabel'),
        slot: 'processing',
        order: 35,
        rows: [
          {
            id: `agent_route_row_${found.key}`,
            kind: 'select',
            label: ctx.t('ext.modelTierLabel'),
            description: ctx.t('ext.activePrefix', { label: found.effectiveLabel }),
            value: found.value,
            options: found.options,
            action: `${ctx.appId}.save_route`,
            input: { consumerKey: found.key, defaultTier: found.defaultTier },
          },
        ],
      });
    }
  }

  const prompt = typeof input.assistant?.prompt === 'string' ? input.assistant.prompt.trim() : '';
  if (prompt) {
    const channel = typeof input.assistant?.channel === 'string' ? input.assistant.channel.trim() : '';
    const desc = input.assistant?.description ? ctx.localize(input.assistant.description, '') : '';
    sections.push({
      id: typeof input.assistant?.id === 'string' && input.assistant.id.trim()
        ? `${input.assistant.id.trim()}_sec`
        : 'agent_object_assist_sec',
      sectionTitle: ctx.localize(input.assistant?.sectionTitle, ctx.t('ext.assistSectionTitle')),
      slot: typeof input.assistant?.slot === 'string' && input.assistant.slot.trim()
        ? input.assistant.slot.trim()
        : 'assistant',
      order: typeof input.assistant?.order === 'number' ? input.assistant.order : 80,
      rows: [
        {
          id: typeof input.assistant?.id === 'string' && input.assistant.id.trim()
            ? input.assistant.id.trim()
            : 'agent_object_assist',
          kind: 'action',
          label: ctx.localize(input.assistant?.label, ctx.t('ext.assistSectionTitle')),
          ...(desc ? { description: desc } : {}),
          buttonLabel: ctx.localize(input.assistant?.buttonLabel, ctx.t('ext.assistDefaultBtn')),
          navigate: {
            route: `app:${ctx.appId}:assistant`,
            params: {
              ...(channel ? { channel } : {}),
              prompt,
            },
          },
        },
      ],
    });
  }

  return { sections };
}

export async function package_copilot_dispatch(
  ctx: AppContext,
  input: {
    op: 'open' | 'complete_direct' | 'run_turn' | 'record_error';
    conversationId: string;
    channel?: string;
    title?: string;
    triggerSummary?: string;
    systemPrompt?: string;
    markLive?: boolean;
    summaryMarkdown?: string;
    actionId?: string;
    actionInput?: Record<string, Json>;
    actionOutput?: Record<string, Json>;
    message?: string;
    systemInstruction?: string;
    maxRounds?: number;
  },
) {
  const channel = String(input.channel || 'packages').trim() || 'packages';
  const title = String(input.title || input.conversationId);
  if (input.op === 'open') {
    return open_channel_thread(ctx, {
      conversationId: input.conversationId,
      channel,
      title,
      ...(input.triggerSummary !== undefined ? { triggerSummary: input.triggerSummary } : {}),
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.markLive !== undefined ? { markLive: input.markLive } : {}),
    });
  }
  if (input.op === 'complete_direct' || input.op === 'record_error') {
    await open_channel_thread(ctx, {
      conversationId: input.conversationId,
      channel,
      title,
      markLive: false,
    });
    return append_channel_result(ctx, {
      conversationId: input.conversationId,
      channel,
      title,
      summaryMarkdown: String(input.summaryMarkdown || ''),
      actionId: String(input.actionId || 'platform.package_plan'),
      ...(input.actionInput !== undefined ? { actionInput: input.actionInput } : {}),
      actionOutput: input.actionOutput ?? {},
    });
  }
  return chat_send(ctx, {
    conversationId: input.conversationId,
    channel,
    message: String(input.message || ''),
    ...(input.systemInstruction !== undefined ? { systemInstruction: input.systemInstruction } : {}),
    skipUserMessage: true,
    maxRounds: input.maxRounds ?? 12,
  });
}

export async function packages_channel() {
  return {
    id: 'packages',
    icon: '📦',
    order: 15,
    title: { en: 'Packages', 'zh-CN': '应用管家' },
    description: {
      en: 'AI-driven application install, 3-way upgrade merge, zero-privacy packaging, and GitHub marketplace publishing.',
      'zh-CN': 'AI 驱动的应用安装、三路升级合并、零隐私打包与 GitHub 应用市场发布。',
    },
    suppressDefaultUiHints: true,
    systemPromptAddon:
      'You are operating in the Package Copilot channel ("packages"). Always read "platform/package-review" before calling platform.package_* actions (and "platform/security-review" before platform.registry_publish). Never display raw code diffs to users; explain choices in crisp plain language.',
    starterPrompt: {
      icon: '📦',
      title: { en: 'Browse or Package Apps', 'zh-CN': '浏览应用市场或打包应用' },
      desc: {
        en: 'Check available marketplace packages, audit zero-privacy before .zip export, or publish a PR.',
        'zh-CN': '查询应用市场可用应用与更新，或对本地应用执行零隐私安全体检并打包发布。',
      },
      prompt: {
        en: 'Check the application marketplace via platform.registry_list and summarize installed apps and available updates.',
        'zh-CN': '请查看应用市场目录（platform.registry_list），帮我汇总当前已安装应用与可升级版本。',
      },
    },
  };
}

export async function packages_ai_consumer(ctx: AppContext) {
  return {
    consumers: [
      {
        key: 'packages',
        appId: 'agent',
        title: ctx.t('pkg.consumerTitle'),
        description: ctx.t('pkg.consumerDesc'),
        defaultTier: 'smart',
        group: 'system',
        order: 15,
      },
    ],
  };
}

export async function packages_tool_ui(
  ctx: AppContext,
  input: {
    actionId?: string;
    input?: Record<string, unknown>;
    output?: Record<string, unknown>;
  } = {},
) {
  const act = String(input.actionId || '').trim();
  const out = input.output && typeof input.output === 'object' ? input.output : null;
  if (!out || out.error) return null;

  if (act === 'platform.package_commit') {
    const appId = String(out.appId || '');
    const name = String(out.name || appId);
    const version = String(out.version || '');
    const prevVer = typeof out.previousVersion === 'string' ? out.previousVersion : '';
    const isUpgrade = out.mode === 'upgrade' || Boolean(prevVer);
    const openRoute =
      out.openRoute && typeof out.openRoute === 'object'
        ? (out.openRoute as { route?: string; params?: Record<string, Json> })
        : null;
    const openKind = typeof out.openKind === 'string' ? out.openKind : 'detail';
    const openLabel = typeof out.openLabel === 'string' && out.openLabel ? out.openLabel : name;
    const authSites = Array.isArray(out.requiredAuthSites)
      ? (out.requiredAuthSites as Array<{
          siteKey?: string;
          connected?: boolean;
          connectModal?: { appId?: string; entry?: string; params?: Record<string, Json> };
        }>)
      : [];

    const changes: Array<{ field: string; before: string; after: string }> = [];
    if (prevVer) {
      changes.push({ field: ctx.t('pkg.fieldVersion'), before: `v${prevVer}`, after: `v${version}` });
    }
    const actions: Array<Record<string, Json>> = [];
    if (openRoute?.route) {
      const btnText =
        openKind === 'settings'
          ? ctx.t('pkg.btnOpenSettings', { label: openLabel })
          : openKind === 'detail'
            ? ctx.t('pkg.btnOpenDetail')
            : ctx.t('pkg.btnOpenApp');
      actions.push({
        label: btnText,
        tone: 'primary',
        navigate: {
          route: openRoute.route,
          params: (openRoute.params ?? {}) as Json,
        },
      });
    }
    for (const site of authSites) {
      if (
        site &&
        site.siteKey &&
        !site.connected &&
        site.connectModal &&
        typeof site.connectModal.appId === 'string' &&
        typeof site.connectModal.entry === 'string'
      ) {
        actions.push({
          label: ctx.t('pkg.btnConnectSite', { site: site.siteKey }),
          tone: actions.length === 0 ? 'primary' : 'default',
          modal: {
            appId: site.connectModal.appId,
            entry: site.connectModal.entry,
            params: (site.connectModal.params ?? { siteKey: site.siteKey }) as Json,
          },
        });
      }
    }
    if (out.canRollback && prevVer) {
      actions.push({
        label: ctx.t('pkg.btnRollback', { version: prevVer }),
        tone: 'danger',
        pendingLabel: ctx.t('pkg.btnRollingBack'),
        action: 'platform.package_rollback',
        input: { appId },
      });
    }

    return {
      title: isUpgrade
        ? ctx.t('pkg.cardUpgradedTitle', { name })
        : ctx.t('pkg.cardInstalledTitle', { name }),
      subtitle: `${appId}@${version}`,
      status: {
        tone: 'ok',
        label: isUpgrade
          ? ctx.t('pkg.cardUpgradedBadge', { version })
          : ctx.t('pkg.cardInstalledBadge', { version }),
      },
      ...(changes.length > 0 ? { changes } : {}),
      ...(actions.length > 0 ? { actions } : {}),
    };
  }

  if (act === 'platform.package_export') {
    const appId = String(out.appId || '');
    const version = String(out.version || '');
    const filename = String(out.filename || `${appId}-${version}.zip`);
    const kb = Math.max(1, Math.round(Number(out.bytes || 0) / 1024));
    const downloadUrl = String(out.downloadUrl || '');
    const actions: Array<Record<string, Json>> = [];
    if (downloadUrl) {
      actions.push({
        label: ctx.t('pkg.btnDownloadZip', { filename }),
        tone: 'primary',
        download: { url: downloadUrl, filename },
      });
    }
    actions.push({
      label: ctx.t('pkg.btnPublishPr'),
      tone: 'default',
      prompt: ctx.t('pkg.publishPrompt', { appId, version }),
    });
    return {
      title: ctx.t('pkg.cardExportTitle'),
      subtitle: `${appId}@${version}`,
      status: { tone: 'ok', label: ctx.t('pkg.cardExportBadge') },
      summaryMarkdown: ctx.t('pkg.cardExportSummary', {
        filename,
        kb,
        files: Number(out.filesCount || 0),
        records: Number(out.recordsCount || 0),
      }),
      actions,
    };
  }

  if (act === 'platform.registry_publish') {
    const appId = String(out.appId || '');
    const version = String(out.version || '');
    const pr = Number(out.prNumber || 0);
    const prUrl = String(out.prUrl || '');
    return {
      title: ctx.t('pkg.cardPublishTitle'),
      subtitle: `${appId}@${version}`,
      status: { tone: 'ok', label: ctx.t('pkg.cardPublishBadge', { pr }) },
      summaryMarkdown: ctx.t('pkg.cardPublishSummary', {
        appId,
        version,
        fork: String(out.forkRepo || ''),
        branch: String(out.branch || ''),
      }),
      ...(prUrl
        ? {
            actions: [
              {
                label: ctx.t('pkg.btnViewPr', { pr }),
                tone: 'primary',
                externalUrl: prUrl,
              },
            ],
          }
        : {}),
    };
  }

  if (act === 'platform.package_rollback') {
    const appId = String(out.appId || '');
    const prevVer = String(out.previousVersion || '');
    const ver = String(out.version || '');
    return {
      title: ctx.t('pkg.cardRollbackTitle', { appId }),
      subtitle: `${appId}@${ver}`,
      status: { tone: 'ok', label: ctx.t('pkg.cardRollbackBadge', { version: ver }) },
      summaryMarkdown: ctx.t('pkg.cardRollbackSummary', { from: prevVer, to: ver }),
      changes: [{ field: ctx.t('pkg.fieldVersion'), before: `v${prevVer}`, after: `v${ver}` }],
    };
  }

  return null;
}
