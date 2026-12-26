import type { AppContext, Json } from "@omniweaver/sdk";
import type { SourceNodePolicyItem } from "./types.ts";
import { invalidateSourcePolicyCache, SOURCE_POLICY_CACHE_TTL_MS, sourcePolicyCache } from "./engine.ts";

async function loadDeclarativeProcessingRows(ctx: AppContext) {
  const res = await ctx.db.query(
    `SELECT n.node_id, n.name, n.enabled, n.config_json, n.config_schema_json
     FROM pipeline_nodes n
     INNER JOIN pipelines p ON p.pipeline_id = n.pipeline_id
     WHERE p.enabled = true
       AND COALESCE(n.config_json->>'settingsLabel', '') <> ''
     ORDER BY p.created_at ASC, n.step_order ASC, n.created_at ASC`,
    [],
    20,
  );
  const rows: Array<Record<string, unknown>> = [];
  for (const r of res.rows) {
    const nodeId = String(r.node_id);
    const cfg = r.config_json && typeof r.config_json === 'object' ? (r.config_json as Record<string, Json>) : {};
    const schema =
      r.config_schema_json && typeof r.config_schema_json === 'object' && !Array.isArray(r.config_schema_json)
        ? (r.config_schema_json as Record<string, unknown>)
        : {};
    const label = String(cfg.settingsLabel || r.name).trim();
    const description = typeof cfg.settingsDescription === 'string' && cfg.settingsDescription.trim()
      ? cfg.settingsDescription.trim()
      : ctx.localize({ en: `Global default: ${String(r.name)}`, "zh-CN": `全局生效：${String(r.name)}` });
    rows.push({
      id: nodeId,
      kind: 'toggle',
      label,
      description,
      value: Boolean(r.enabled),
      action: 'pipeline.node_toggle',
      input: { nodeId },
      valueParam: 'enabled',
    });

    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    for (const [propKey, spec] of Object.entries(props)) {
      if (!spec || spec.exposeInSettings !== true) continue;
      const curVal = cfg[propKey] !== undefined ? cfg[propKey] : (spec.default as Json);
      const baseRow: Record<string, unknown> = {
        id: `${nodeId}:${propKey}`,
        label: String(spec.title || propKey),
        description: typeof spec.description === 'string' ? spec.description : undefined,
        value: curVal,
        action: 'pipeline.node_config_set',
        input: { nodeId, key: propKey },
        valueParam: 'value',
        visibleWhen: { field: nodeId, equals: true },
      };
      if (spec.type === 'integer' || spec.type === 'number') {
        rows.push({
          ...baseRow,
          kind: 'number',
          min: typeof spec.minimum === 'number' ? spec.minimum : undefined,
          max: typeof spec.maximum === 'number' ? spec.maximum : undefined,
          step: typeof spec.step === 'number' ? spec.step : (spec.type === 'integer' ? 1 : undefined),
          unit: typeof spec.unit === 'string' ? spec.unit : undefined,
          presets: Array.isArray(spec.presets) ? spec.presets : undefined,
          equivalents: spec.equivalents && typeof spec.equivalents === 'object' ? spec.equivalents : undefined,
          detailsTitle: typeof spec.detailsTitle === 'string' ? spec.detailsTitle : undefined,
          details: typeof spec.details === 'string' ? spec.details : undefined,
        });
      } else if (spec.type === 'boolean') {
        rows.push({ ...baseRow, kind: 'toggle', value: Boolean(curVal) });
      } else if (Array.isArray(spec.enum) && spec.enum.length > 0) {
        const enumLabels =
          spec.enumLabels && typeof spec.enumLabels === 'object' ? (spec.enumLabels as Record<string, string>) : {};
        rows.push({
          ...baseRow,
          kind: 'select',
          options: spec.enum.map((opt) => ({
            value: String(opt),
            label: enumLabels[String(opt)] || String(opt),
          })),
        });
      } else {
        rows.push({ ...baseRow, kind: 'text' });
      }
    }
  }
  return rows;
}

export async function ingest_item_card_config(ctx: AppContext) {
  const res = await ctx.db.query(
    `SELECT n.config_json, n.config_schema_json
     FROM pipeline_nodes n
     INNER JOIN pipelines p ON p.pipeline_id = n.pipeline_id
     WHERE p.enabled = true AND n.enabled = true
     ORDER BY p.created_at ASC, n.step_order ASC`,
    [],
    50,
  );
  const meta: Record<string, Json> = {};
  for (const r of res.rows) {
    const cfg = r.config_json && typeof r.config_json === 'object' ? (r.config_json as Record<string, Json>) : {};
    const schema =
      r.config_schema_json && typeof r.config_schema_json === 'object' && !Array.isArray(r.config_schema_json)
        ? (r.config_schema_json as Record<string, unknown>)
        : {};
    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    for (const [propKey, spec] of Object.entries(props)) {
      if (!spec || spec.exposeCardConfig !== true) continue;
      const val = cfg[propKey] !== undefined ? cfg[propKey] : (spec.default as Json);
      if (val !== undefined) meta[propKey] = val;
    }
  }
  return { byItemId: {}, meta };
}

export async function source_policy_get(
  ctx: AppContext,
  input: { sourceId: string; pipelineId?: string },
): Promise<{ sourceId: string; nodes: SourceNodePolicyItem[] }> {
  const sourceId = String(input?.sourceId ?? '').trim();
  if (!sourceId) throw new Error('sourceId 不能为空');
  const filterPid = input?.pipelineId ? String(input.pipelineId).trim() : '';
  const cacheKey = filterPid ? `${sourceId}::${filterPid}` : sourceId;
  const cached = sourcePolicyCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SOURCE_POLICY_CACHE_TTL_MS) {
    return { sourceId, nodes: cached.items };
  }

  const params: Json[] = [sourceId];
  let pidClause = '';
  if (filterPid) {
    params.push(filterPid);
    pidClause = `AND p.pipeline_id = $2`;
  }

  const res = await ctx.db.query(
    `SELECT n.node_id, n.pipeline_id, n.node_key, n.name, n.enabled AS global_enabled, n.config_json,
            sp.enabled AS source_enabled, sp.decided_by, sp.reason
     FROM pipeline_nodes n
     INNER JOIN pipelines p ON p.pipeline_id = n.pipeline_id
     LEFT JOIN pipeline_source_policies sp
       ON sp.node_id = n.node_id AND sp.source_id = $1
     WHERE p.enabled = true
       ${pidClause}
       AND COALESCE(n.config_json->>'settingsLabel', '') <> ''
     ORDER BY p.created_at ASC, n.step_order ASC, n.created_at ASC`,
    params,
    30,
  );

  const items: SourceNodePolicyItem[] = res.rows.map((r) => {
    const cfg = r.config_json && typeof r.config_json === 'object' ? (r.config_json as Record<string, Json>) : {};
    const globalEnabled = Boolean(r.global_enabled);
    const sourceEnabled =
      r.source_enabled === null || r.source_enabled === undefined ? null : Boolean(r.source_enabled);
    const decidedByRaw = String(r.decided_by ?? 'pending');
    const decidedBy: 'pending' | 'ai' | 'manual' =
      decidedByRaw === 'ai' || decidedByRaw === 'manual' ? decidedByRaw : 'pending';
    return {
      nodeId: String(r.node_id),
      pipelineId: String(r.pipeline_id),
      nodeKey: String(r.node_key),
      name: String(r.name),
      label: String(cfg.settingsLabel || r.name).trim(),
      description:
        typeof cfg.settingsDescription === 'string' && cfg.settingsDescription.trim()
          ? cfg.settingsDescription.trim()
          : String(r.name),
      globalEnabled,
      sourceEnabled,
      // When null (undecided), default behavior is closed (false) until sample judgment assigns true/false
      effectiveEnabled: globalEnabled && sourceEnabled === true,
      decidedBy: sourceEnabled === null ? 'pending' : decidedBy,
      reason: r.reason ? String(r.reason) : '',
    };
  });

  sourcePolicyCache.set(cacheKey, { at: Date.now(), items });
  return { sourceId, nodes: items };
}

export async function source_policy_set(
  ctx: AppContext,
  input: {
    sourceId: string;
    nodeId: string;
    value: boolean | null | 'true' | 'false' | 'null';
    decidedBy?: 'ai' | 'manual';
    reason?: string;
  },
) {
  const sourceId = String(input?.sourceId ?? '').trim();
  const nodeId = String(input?.nodeId ?? '').trim();
  if (!sourceId || !nodeId) throw new Error('必须提供 sourceId 与 nodeId');

  const nChk = await ctx.db.query('SELECT node_id FROM pipeline_nodes WHERE node_id=$1', [nodeId], 1);
  if (!nChk.rows[0]) throw new Error(`目标节点不存在: ${nodeId}`);

  let parsedVal: boolean | null;
  if (input.value === null || input.value === 'null' || input.value === undefined) {
    parsedVal = null;
  } else if (input.value === true || input.value === 'true') {
    parsedVal = true;
  } else if (input.value === false || input.value === 'false') {
    parsedVal = false;
  } else {
    throw new Error(`无效的开关值: ${String(input.value)}（仅支持 true / false / null）`);
  }

  if (parsedVal === null) {
    await ctx.db.exec(
      'DELETE FROM pipeline_source_policies WHERE source_id=$1 AND node_id=$2',
      [sourceId, nodeId],
    );
    invalidateSourcePolicyCache(sourceId);
    return { ok: true, sourceId, nodeId, enabled: null, decidedBy: 'pending', reason: '' };
  }

  const decidedBy: 'ai' | 'manual' = input.decidedBy === 'ai' ? 'ai' : 'manual';
  const reason =
    typeof input.reason === 'string' && input.reason.trim()
      ? input.reason.trim().slice(0, 200)
      : decidedBy === 'manual'
        ? (parsedVal ? '手动开启此信源处理' : '手动关闭此信源处理')
        : '';

  await ctx.db.exec(
    `INSERT INTO pipeline_source_policies(source_id, node_id, enabled, decided_by, reason, updated_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp())
     ON CONFLICT (source_id, node_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       decided_by = EXCLUDED.decided_by,
       reason = EXCLUDED.reason,
       updated_at = clock_timestamp()`,
    [sourceId, nodeId, parsedVal, decidedBy, reason],
  );
  invalidateSourcePolicyCache(sourceId);
  return { ok: true, sourceId, nodeId, enabled: parsedVal, decidedBy, reason };
}

export async function settings_schema(ctx: AppContext) {
  const rows = await loadDeclarativeProcessingRows(ctx);
  if (!rows.length) return { sections: [] };
  return {
    sections: [
      {
        id: 'pipeline_content_processing',
        sectionTitle: '内容智能处理（全局总开关）',
        sectionDescription: '控制全平台内容增强能力总开关（关闭后所有信源均跳过该能力；单个信源可在自身设置中独立控制或自动判定）。',
        sectionLink: { label: '管理数据流水线 →', route: 'app:pipeline:workbench', params: {} },
        order: 25,
        rows,
      },
    ],
  };
}

export async function ingest_source_settings(ctx: AppContext, input: { sourceId?: string } = {}) {
  const sourceId = typeof input?.sourceId === 'string' ? input.sourceId.trim() : '';
  if (!sourceId) {
    const rows = await loadDeclarativeProcessingRows(ctx);
    return {
      sectionTitle: '内容智能处理（全局）',
      slot: 'processing',
      order: 10,
      sectionLink: { label: '管理数据流水线 →', route: 'app:pipeline:workbench', params: {} },
      rows,
    };
  }

  const policy = await source_policy_get(ctx, { sourceId });
  if (!policy.nodes.length) {
    return { sectionTitle: '内容智能处理', slot: 'processing', order: 10, rows: [] };
  }

  const rows = policy.nodes.map((n) => {
    const segVal = n.sourceEnabled === null ? 'null' : n.sourceEnabled ? 'true' : 'false';
    let desc: string;
    if (!n.globalEnabled) {
      desc = '全局总开关当前已关闭（如需启用请前往「系统设置 → 数据采集调度」开启总开关）';
    } else if (n.sourceEnabled === null) {
      desc = '尚未判定（默认关闭不执行；待采集样本满足决策条件后自动赋值为开启或关闭）';
    } else if (n.decidedBy === 'ai') {
      desc = `AI 自动判定：${n.reason || (n.sourceEnabled ? '已开启处理' : '已跳过处理')}（可随时手动修改）`;
    } else {
      desc = n.reason || (n.sourceEnabled ? '已手动开启此信源处理' : '已手动关闭此信源处理');
    }

    return {
      id: `src_policy_${n.nodeId}`,
      kind: 'segmented',
      label: n.label,
      description: desc,
      value: segVal,
      options: [
        { value: 'null', label: '待自动判定' },
        { value: 'true', label: '开启' },
        { value: 'false', label: '关闭' },
      ],
      action: 'pipeline.source_policy_set',
      input: { sourceId, nodeId: n.nodeId, decidedBy: 'manual' },
      valueParam: 'value',
      reloadSource: true,
    };
  });

  return {
    sectionTitle: '内容智能处理（当前数据源）',
    slot: 'processing',
    order: 10,
    sectionLink: { label: '管理数据流水线 →', route: 'app:pipeline:workbench', params: {} },
    rows,
  };
}


export async function ai_consumers_meta(ctx: AppContext) {
  const res = await ctx.db.query(
    `SELECT p.pipeline_id, p.name, p.description, n.config_json->>'tier' AS cfg_tier
     FROM pipelines p
     JOIN pipeline_nodes n ON n.pipeline_id = p.pipeline_id
     WHERE n.config_json ? 'tier'
     ORDER BY p.pipeline_id ASC, n.step_order ASC`,
    [],
    200,
  );
  const byPipeline = new Map<string, {
    key: string;
    appId: string;
    title: string;
    description: string;
    defaultTier: 'fast' | 'smart';
    group: 'pipeline';
    order: number;
  }>();
  let order = 200;
  for (const row of res.rows) {
    const pid = String(row.pipeline_id || '').trim();
    if (!pid) continue;
    const tier: 'fast' | 'smart' = row.cfg_tier === 'fast' ? 'fast' : 'smart';
    const existing = byPipeline.get(pid);
    if (!existing) {
      byPipeline.set(pid, {
        key: `pipeline:${pid}`,
        appId: 'pipeline',
        title: String(row.name || pid),
        description: String(row.description || 'AI 驱动的业务数据流水线'),
        defaultTier: tier,
        group: 'pipeline',
        order: order++,
      });
    } else if (tier === 'smart') {
      existing.defaultTier = 'smart';
    }
  }
  return { consumers: [...byPipeline.values()] };
}
