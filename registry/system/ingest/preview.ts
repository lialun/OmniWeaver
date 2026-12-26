import { randomUUID } from 'node:crypto';
import type { Json, AppContext } from '@omniweaver/sdk';
import {
  fetchWithProxy,
  isBrowserProvider,
  parseRssOrAtom,
  type CollectedItemInput,
  type ContentKind,
  type EnrichResult,
  type IngestSourceConfig,
  type ListResult,
} from '@omniweaver/apps/ingest_sdk';
import { invokeAdapter, loadAdapterEntry } from './adapters.ts';
import { resolveSourceExecutionAuth } from './auth.ts';
import { ensureIngestHostHooks, registerDryRunTrap, runWithActiveIngestSource, type DryRunTrap } from './host_hooks.ts';
import type { AuthMode } from './scheduler.ts';
import { adapterSupportsEnrich, codeSupportsEnrich } from './stream.ts';

export async function preview_candidate(
  ctx: AppContext,
  input: {
    sourceId?: string;
    name?: string;
    type?: string;
    contentKind?: ContentKind;
    url?: string;
    useProxy?: boolean;
    browserProvider?: string | null;
    adapterId?: string | null;
    adapterCodeOverride?: string | null;
    code?: string | null;
    config?: Record<string, Json>;
    authMode?: AuthMode;
    authSiteKey?: string | null;
    authConnectionId?: string | null;
    sampleLimit?: number;
  } = {},
) {
  ensureIngestHostHooks(ctx);
  let baseRow: Record<string, Json> | null = null;
  if (input.sourceId?.trim()) {
    const res = await ctx.db.query(
      `SELECT s.*, COALESCE(st.cursor_json, '{}'::jsonb) AS cursor_json
       FROM ingest_sources s
       LEFT JOIN ingest_source_states st ON st.source_id = s.source_id
       WHERE s.source_id = $1`,
      [input.sourceId.trim()],
      1,
    );
    if (!res.rows[0]) throw new Error(`数据源不存在: ${input.sourceId}`);
    baseRow = res.rows[0] as Record<string, Json>;
  }

  const rawBrowser =
    input.browserProvider !== undefined
      ? (input.browserProvider?.trim() || null)
      : ((baseRow?.browser_provider as string | null) ?? null);
  if (rawBrowser !== null && !isBrowserProvider(rawBrowser)) {
    throw new Error(`BROWSER_PROVIDER_INVALID: 无效的浏览器引擎 "${rawBrowser}"`);
  }

  const candidateCode =
    input.code !== undefined ? String(input.code ?? '').trim() : String(baseRow?.code ?? '').trim();
  if (candidateCode) {
    const chk = await ctx.runtime.check(candidateCode);
    if (!chk.ok) {
      return {
        ok: false,
        stage: 'compile',
        error: '候选数据源采集代码类型检查失败: ' + chk.diagnostics.join(' | '),
        fetchedCount: 0,
        validItemCount: 0,
        mediaArchivedCount: 0,
        sampleItems: [],
      };
    }
  }

  const adapterOverride = input.adapterCodeOverride ? String(input.adapterCodeOverride).trim() : '';
  if (adapterOverride) {
    const chk = await ctx.runtime.check(adapterOverride);
    if (!chk.ok) {
      return {
        ok: false,
        stage: 'compile_adapter',
        error: '候选协议适配器代码类型检查失败: ' + chk.diagnostics.join(' | '),
        fetchedCount: 0,
        validItemCount: 0,
        mediaArchivedCount: 0,
        sampleItems: [],
      };
    }
  }

  const adapterId =
    input.adapterId !== undefined
      ? (input.adapterId?.trim() || null)
      : ((baseRow?.adapter_id as string | null) ?? null);

  if (adapterId && !adapterOverride) {
    const adp = await loadAdapterEntry(ctx, adapterId);
    if (!adp) {
      return {
        ok: false,
        stage: 'adapter_lookup',
        error: `协议适配器不存在: ${adapterId}`,
        fetchedCount: 0,
        validItemCount: 0,
        mediaArchivedCount: 0,
        sampleItems: [],
      };
    }
  }

  const previewSourceId = `__preview__${randomUUID()}`;
  const trap: DryRunTrap = {
    realSourceId: baseRow ? String(baseRow.source_id) : null,
    archivedAssets: [],
  };
  const releaseTrap = registerDryRunTrap(previewSourceId, trap);
  const startedAt = Date.now();

  try {
    return await runWithActiveIngestSource(previewSourceId, async () => {
    const candidateSource: IngestSourceConfig & { code?: string } = {
      source_id: previewSourceId,
      name: input.name ?? String(baseRow?.name ?? 'Candidate Source'),
      type: (input.type ?? String(baseRow?.type ?? 'rss')) as IngestSourceConfig['type'],
      content_kind: input.contentKind ?? ((baseRow?.content_kind as ContentKind) ?? 'document'),
      adapter_id: adapterId,
      url: input.url !== undefined ? input.url : String(baseRow?.url ?? ''),
      config_json: input.config !== undefined ? input.config : ((baseRow?.config_json as Record<string, Json>) ?? {}),
      use_proxy: input.useProxy !== undefined ? Boolean(input.useProxy) : Boolean(baseRow?.use_proxy ?? false),
      browser_provider: rawBrowser as IngestSourceConfig['browser_provider'],
      allow_anonymous: baseRow ? baseRow.allow_anonymous !== false : true,
      auth_mode: input.authMode ?? ((baseRow?.auth_mode as AuthMode) ?? 'anonymous'),
      auth_site_key: input.authSiteKey !== undefined ? input.authSiteKey : ((baseRow?.auth_site_key as string | null) ?? null),
      auth_connection_id:
        input.authConnectionId !== undefined
          ? input.authConnectionId
          : ((baseRow?.auth_connection_id as string | null) ?? null),
      cursor_json: {},
      code: candidateCode,
    };

    const resolvedAuth = await resolveSourceExecutionAuth(ctx, candidateSource, candidateSource.auth_connection_id, true, {
      reserve: false,
    });
    const effectiveSource = { ...candidateSource, auth_connection_id: resolvedAuth.connectionId };
    const credentials = resolvedAuth.credentials;

    let listed: ListResult;
    let hasEnrich = false;

    if (candidateCode) {
      listed = await ctx.runtime.run<ListResult>(
        candidateCode,
        { phase: 'list', source: effectiveSource as unknown as Json, cursor: {}, credentials },
        { cacheKey: `prv_src_${randomUUID()}` },
      );
      hasEnrich = codeSupportsEnrich(candidateCode);
    } else if (adapterOverride) {
      const exps = await ctx.runtime.exports(adapterOverride, { cacheKey: `prv_adp_exp_${randomUUID()}` });
      listed = await ctx.runtime.run<ListResult>(
        adapterOverride,
        { source: effectiveSource as unknown as Json, cursor: {}, credentials },
        { cacheKey: `prv_adp_${randomUUID()}`, exportName: 'list' },
      );
      hasEnrich = exps.includes('enrich');
    } else if (adapterId) {
      listed = await invokeAdapter<ListResult>(ctx, adapterId, 'list', {
        source: effectiveSource as unknown as Json,
        cursor: {},
        credentials,
      });
      hasEnrich = await adapterSupportsEnrich(ctx, adapterId);
    } else if (effectiveSource.type === 'rss' && effectiveSource.url) {
      const resp = await fetchWithProxy(ctx, effectiveSource.url, {}, Boolean(effectiveSource.use_proxy));
      if (!resp.ok) throw new Error(`RSS HTTP ${resp.status}`);
      listed = { items: parseRssOrAtom(await resp.text(), 20) };
    } else {
      throw new Error('候选数据源既未绑定适配器也未提供采集代码或有效 RSS URL');
    }

    const rawItems = Array.isArray(listed?.items) ? listed.items : [];
    const sampleLimit = Math.min(10, Math.max(1, Number(input.sampleLimit ?? 5)));
    const finalSamples: CollectedItemInput[] = [];
    const enrichTargetCount = hasEnrich ? Math.min(2, sampleLimit, rawItems.length) : 0;
    let enrichTestedCount = 0;
    let enrichSucceededCount = 0;
    const enrichErrors: string[] = [];

    for (const item of rawItems.slice(0, sampleLimit)) {
      if (!hasEnrich || enrichTestedCount >= enrichTargetCount) {
        finalSamples.push(item);
        continue;
      }
      enrichTestedCount += 1;
      try {
        let enriched: EnrichResult;
        if (candidateCode) {
          enriched = await ctx.runtime.run<EnrichResult>(
            candidateCode,
            { phase: 'enrich', source: effectiveSource as unknown as Json, item: item as unknown as Json, credentials, force: true },
            { cacheKey: `prv_enr_${randomUUID()}` },
          );
        } else if (adapterOverride) {
          enriched = await ctx.runtime.run<EnrichResult>(
            adapterOverride,
            { source: effectiveSource as unknown as Json, item: item as unknown as Json, credentials, force: true },
            { cacheKey: `prv_adp_enr_${randomUUID()}`, exportName: 'enrich' },
          );
        } else {
          enriched = await invokeAdapter<EnrichResult>(ctx, adapterId!, 'enrich', {
            source: effectiveSource as unknown as Json,
            item: item as unknown as Json,
            credentials,
            force: true,
          });
        }
        if (enriched.drop === true) {
          enrichSucceededCount += 1;
          continue;
        } else if (enriched.complete === false) {
          enrichErrors.push(`${item.externalId}: ${enriched.reason || 'enrich 返回 complete=false'}`);
          finalSamples.push(item);
        } else if (enriched.item) {
          enrichSucceededCount += 1;
          finalSamples.push({
            ...item,
            ...enriched.item,
            externalId: item.externalId,
            extra: { ...(item.extra ?? {}), ...(enriched.item.extra ?? {}) },
          });
        } else {
          enrichSucceededCount += 1;
          finalSamples.push(item);
        }
      } catch (enrErr) {
        const msg = enrErr instanceof Error ? enrErr.message : String(enrErr);
        enrichErrors.push(`${item.externalId}: ${msg.slice(0, 320)}`);
      }
    }

    if (hasEnrich && enrichTestedCount > 0 && enrichSucceededCount === 0) {
      const durationMs = Date.now() - startedAt;
      return {
        ok: false,
        stage: 'enrich',
        error: `两阶段试跑在详情充实（enrich）阶段失败：${enrichErrors.join(' | ')}`,
        fetchedCount: rawItems.length,
        validItemCount: 0,
        enrichTestedCount,
        enrichSucceededCount: 0,
        mediaArchivedCount: trap.archivedAssets.length,
        durationMs,
        sampleItems: [],
      };
    }

    const validItems = finalSamples.filter((it) => {
      const t = String(it.title ?? '').trim();
      const body = String(it.contentText ?? it.contentHtml ?? it.summary ?? '').trim();
      return Boolean(it.externalId && (t.length >= 2 || body.length >= 8));
    });

    const durationMs = Date.now() - startedAt;
    return {
      ok: rawItems.length > 0 && validItems.length > 0,
      stage: 'completed',
      fetchedCount: rawItems.length,
      validItemCount: validItems.length,
      mediaArchivedCount: trap.archivedAssets.length,
      durationMs,
      effectiveSettings: {
        url: effectiveSource.url,
        useProxy: Boolean(effectiveSource.use_proxy),
        browserProvider: effectiveSource.browser_provider ?? null,
        adapterId: effectiveSource.adapter_id ?? null,
      },
      sampleItems: finalSamples.map((it) => ({
        externalId: it.externalId,
        title: it.title ?? null,
        author: it.author ?? null,
        url: it.url ?? null,
        publishedAt: it.publishedAt ?? null,
        summary: it.summary ? String(it.summary).slice(0, 220) : null,
        contentExcerpt: String(it.contentText ?? it.contentHtml ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 260),
      })),
      ...(rawItems.length === 0 ? { error: '试跑未报错但抓取返回 0 条内容（可能被反爬空壳页拦截、选择器失效或需开启/关闭代理）' } : {}),
    };
    });
  } catch (err) {
    return {
      ok: false,
      stage: 'runtime',
      error: (err instanceof Error ? err.message : String(err)).slice(0, 800),
      fetchedCount: 0,
      validItemCount: 0,
      mediaArchivedCount: trap.archivedAssets.length,
      durationMs: Date.now() - startedAt,
      sampleItems: [],
    };
  } finally {
    releaseTrap();
  }
}
