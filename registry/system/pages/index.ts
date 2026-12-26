import type { Json, AppContext } from '@omniweaver/sdk';

function sanitizePageId(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,79}$/.test(s)) {
    throw new Error(`pageId 仅允许字母、数字、下划线与短横线（2~80 字符）: ${s}`);
  }
  return s;
}

export async function list(ctx: AppContext, input: { appId?: string } = {}) {
  const sql = input.appId
    ? 'SELECT page_id, app_id, title, description, icon, sidebar_group, group_label_json, sidebar_order, enabled, updated_at FROM pages WHERE app_id=$1 ORDER BY sidebar_order ASC, title ASC'
    : 'SELECT page_id, app_id, title, description, icon, sidebar_group, group_label_json, sidebar_order, enabled, updated_at FROM pages ORDER BY sidebar_order ASC, title ASC';
  const res = await ctx.db.query(sql, input.appId ? [input.appId] : [], 200);
  return {
    items: res.rows.map((r) => ({
      ...r,
      recordId: `pages:page:${String(r.page_id)}`,
      shellRoute: `app:pages:${String(r.page_id)}`,
      standaloneUrl: `/p/${encodeURIComponent(String(r.app_id || 'workspace'))}/${encodeURIComponent(String(r.page_id))}`,
    })),
  };
}

export async function get(ctx: AppContext, input: { pageId: string }) {
  const pid = sanitizePageId(input.pageId);
  const res = await ctx.db.query('SELECT * FROM pages WHERE page_id=$1', [pid], 1);
  if (!res.rows[0]) throw new Error(`页面不存在: ${pid}`);
  const r = res.rows[0];
  return {
    page: r,
    recordId: `pages:page:${pid}`,
    shellRoute: `app:pages:${pid}`,
    standaloneUrl: `/p/${encodeURIComponent(String(r.app_id || 'workspace'))}/${encodeURIComponent(pid)}`,
  };
}

export async function save(
  ctx: AppContext,
  input: {
    pageId: string;
    appId?: string;
    title: string;
    description?: string;
    icon?: string;
    sidebarGroup?: string;
    groupLabel?: string | Record<string, string> | null;
    sidebarOrder?: number;
    enabled?: boolean;
    origin?: 'package' | 'local';
    html: string;
  },
) {
  const pid = sanitizePageId(input.pageId);
  const html = String(input.html ?? '').trim();
  if (!html) throw new Error('页面 HTML 不能为空');

  const exRes = await ctx.db.query('SELECT * FROM pages WHERE page_id=$1', [pid], 1);
  const existing = exRes.rows[0] as Record<string, Json> | undefined;

  const appId = String(input.appId ?? existing?.app_id ?? 'workspace').trim() || 'workspace';
  const title = input.title.trim();
  if (!title) throw new Error('页面标题不能为空');
  const description = input.description !== undefined ? input.description.trim() : String(existing?.description ?? '');
  const icon = (input.icon !== undefined ? input.icon.trim() : String(existing?.icon ?? '📄')) || '📄';
  const sidebarGroup = (input.sidebarGroup !== undefined ? input.sidebarGroup.trim() : String(existing?.sidebar_group ?? 'topics')) || 'topics';
  const groupLabel =
    input.groupLabel !== undefined
      ? input.groupLabel
      : ((existing?.group_label_json as string | Record<string, string> | null) ?? null);
  const sidebarOrder = Math.round(Number(input.sidebarOrder ?? existing?.sidebar_order ?? 100));
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing ? Boolean(existing.enabled) : true;

  const saved = await ctx.records.save('page', pid, {
    appId,
    origin: input.origin ?? (appId === 'system' ? 'package' : 'local'),
    summary: `Save page "${title}" (${pid})`,
    row: {
      page_id: pid,
      app_id: appId,
      title,
      description,
      icon,
      sidebar_group: sidebarGroup,
      group_label_json: groupLabel as unknown as Json,
      sidebar_order: sidebarOrder,
      enabled,
      html,
    },
  });

  await ctx.events.publish('pages.updated', { pageId: pid, appId });

  return {
    ok: true,
    pageId: pid,
    appId,
    recordId: saved.recordId,
    revision: saved.revision,
    shellRoute: `app:pages:${pid}`,
    standaloneUrl: `/p/${encodeURIComponent(appId)}/${encodeURIComponent(pid)}`,
  };
}

export async function toggle(ctx: AppContext, input: { pageId: string; enabled: boolean }) {
  const pid = sanitizePageId(input.pageId);
  const ex = await ctx.db.query('SELECT app_id FROM pages WHERE page_id=$1', [pid], 1);
  if (!ex.rows[0]) throw new Error(`页面不存在: ${pid}`);
  const en = Boolean(input.enabled);
  await ctx.db.exec('UPDATE pages SET enabled=$2, updated_at=clock_timestamp() WHERE page_id=$1', [pid, en]);
  await ctx.records.sync('page', pid, {
    appId: String(ex.rows[0].app_id || 'workspace'),
    summary: `Toggle page ${pid} enabled=${en}`,
  });
  await ctx.events.publish('pages.updated', { pageId: pid, enabled: en });
  return { ok: true, pageId: pid, enabled: en };
}

export async function delete_page(ctx: AppContext, input: { pageId: string }) {
  const pid = sanitizePageId(input.pageId);
  await ctx.records.delete('page', pid, { forceInternal: true });
  await ctx.events.publish('pages.updated', { pageId: pid, deleted: true });
  return { deleted: true, pageId: pid };
}

export async function sidebar_entries(ctx: AppContext) {
  const res = await ctx.db.query(
    "SELECT page_id, app_id, title, icon, sidebar_group, group_label_json, sidebar_order FROM pages WHERE enabled = true AND sidebar_group <> 'hidden' ORDER BY sidebar_order ASC, title ASC",
    [],
    200,
  );
  const lang = ctx.language;
  const items = res.rows.map((r) => {
    const pid = String(r.page_id);
    const appId = String(r.app_id || 'workspace');
    const lblObj =
      r.group_label_json && typeof r.group_label_json === 'object' && !Array.isArray(r.group_label_json)
        ? (r.group_label_json as Record<string, string>)
        : null;
    const groupTitle = lblObj ? (lblObj[lang] || lblObj.zh || lblObj.en || undefined) : undefined;
    return {
      id: `pages:${pid}`,
      title: String(r.title),
      icon: String(r.icon || '📄'),
      group: String(r.sidebar_group || 'topics'),
      ...(groupTitle ? { groupTitle } : {}),
      order: Number(r.sidebar_order ?? 100),
      appId,
      pageId: pid,
      entry: `record-html/page/${encodeURIComponent(pid)}`,
    };
  });
  return { items };
}

