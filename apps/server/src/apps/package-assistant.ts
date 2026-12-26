import type { Database } from '../persistence/database.ts';
import type {
  AppManifest,
  AppRecordType,
  JsonValue,
} from './contracts.ts';
import { createTranslator } from './i18n.ts';
import type { StoredApp } from './runtime.ts';
import {
  AppError,
  parseManifest,
  rawToStoredApp,
  resolveAppManifest,
  resolveLocalizedText,
  rowToRawApp,
  type AppPrimaryEntry,
  type AppRecordGroupSummary,
  type RawAppRow,
} from './manifest-helpers.ts';

export type PlatformCatalogContext = {
  rawById: Map<string, RawAppRow>;
  manifestById: Map<string, AppManifest>;
  appNameById: Map<string, string>;
  appDescById: Map<string, string>;
  recordSpecByKey: Map<string, { spec: AppRecordType; defaultLocale?: string }>;
  resolveDynamicTableName: (hostApp: string, recordType: string, recordKey: string) => string | null;
  getRecordTypeLabel: (hostApp: string, recordType: string) => string;
  resolveRecordInspectTarget: (
    appId: string,
    hostApp: string,
    recordType: string,
    recordKey: string,
  ) => { route: string; params: Record<string, JsonValue> } | null;
  resolveAppPrimaryEntry: (
    appId: string,
    manifest: AppManifest | null | undefined,
    containedRecords: Array<{ hostApp: string; recordType: string; recordKey: string; title: string; hidden?: boolean }>,
  ) => AppPrimaryEntry | null;
  summarizeRecordGroups: (
    recs: Array<{ hostApp: string; recordType: string }>,
  ) => AppRecordGroupSummary[];
};

export async function loadPlatformCatalogContext(
  db: Database,
  locale: string,
): Promise<PlatformCatalogContext> {
    const { rows } = await db.query('SELECT * FROM public.platform_apps');
    const rawById = new Map<string, RawAppRow>();
    const manifestById = new Map<string, AppManifest>();
    const appNameById = new Map<string, string>();
    const appDescById = new Map<string, string>();
    const recordSpecByKey = new Map<string, { spec: AppRecordType; defaultLocale?: string }>();

    for (const row of rows) {
      const raw = rowToRawApp(row);
      rawById.set(raw.id, raw);
      try {
        const m = resolveAppManifest(raw);
        manifestById.set(raw.id, m);
        appNameById.set(raw.id, resolveLocalizedText(m.name, locale, raw.name, m.defaultLocale));
        appDescById.set(raw.id, resolveLocalizedText(m.description, locale, raw.description, m.defaultLocale));
        for (const rt of m.recordTypes ?? []) {
          recordSpecByKey.set(`${raw.id}:${rt.type}`, { spec: rt, defaultLocale: m.defaultLocale });
        }
      } catch {
        appNameById.set(raw.id, raw.name);
        appDescById.set(raw.id, raw.description);
      }
    }

    function interpolateInspectTemplate(
      tpl: string,
      vars: { appId: string; key: string; table: string },
    ): string {
      return tpl
        .replace(/\{appId\}/g, vars.appId)
        .replace(/\{key\}/g, vars.key)
        .replace(/\{table\}/g, vars.table);
    }

    function resolveDynamicTableName(
      hostApp: string,
      recordType: string,
      recordKey: string,
    ): string | null {
      if (!recordKey) return null;
      const dt = recordSpecByKey.get(`${hostApp}:${recordType}`)?.spec.dynamicTable;
      if (!dt) return null;
      return recordKey.startsWith(dt.tablePrefix) ? recordKey : `${dt.tablePrefix}${recordKey}`;
    }

    function getRecordTypeLabel(hostApp: string, recordType: string): string {
      const found = recordSpecByKey.get(`${hostApp}:${recordType}`);
      if (found) {
        return resolveLocalizedText(found.spec.title, locale, recordType, found.defaultLocale);
      }
      return recordType;
    }

    function resolveRecordInspectTarget(
      appId: string,
      hostApp: string,
      recordType: string,
      recordKey: string,
    ): { route: string; params: Record<string, JsonValue> } | null {
      const found = recordSpecByKey.get(`${hostApp}:${recordType}`);
      if (found?.spec.inspectRoute) {
        const ir = found.spec.inspectRoute;
        const pfx = ir.tablePrefix ?? found.spec.dynamicTable?.tablePrefix;
        const tbl =
          pfx && recordKey
            ? recordKey.startsWith(pfx)
              ? recordKey
              : `${pfx}${recordKey}`
            : recordKey;
        const vars = { appId, key: recordKey, table: tbl };
        const route = interpolateInspectTemplate(ir.route, vars);
        const params: Record<string, JsonValue> = {};
        for (const [pk, pv] of Object.entries(ir.params ?? {})) {
          params[pk] = typeof pv === 'string' ? interpolateInspectTemplate(pv, vars) : pv;
        }
        if (ir.keyParam && recordKey) params[ir.keyParam] = recordKey;
        return { route, params };
      }
      const hostManifest = manifestById.get(hostApp);
      const firstSetting = hostManifest?.contributes?.settings?.[0];
      if (firstSetting) {
        return { route: 'settings', params: { tab: firstSetting.group } };
      }
      return null;
    }

    function resolveAppPrimaryEntry(
      appId: string,
      manifest: AppManifest | null | undefined,
      containedRecords: Array<{ hostApp: string; recordType: string; recordKey: string; title: string; hidden?: boolean }>,
    ): AppPrimaryEntry | null {
      const firstSidebar = manifest?.contributes?.sidebar?.find((s) => Boolean(s.entry));
      if (firstSidebar) {
        return {
          kind: 'sidebar',
          label: resolveLocalizedText(firstSidebar.title, locale, firstSidebar.id, manifest?.defaultLocale),
          route: `app:${appId}:${firstSidebar.id}`,
          params: {},
        };
      }

      const isPageEntryRecord = (r: { hostApp: string; recordType: string; recordKey: string }) =>
        Boolean(
          r.recordKey &&
            recordSpecByKey.get(`${r.hostApp}:${r.recordType}`)?.spec.inspectRoute?.primaryEntryKind === 'page',
        );
      const pageRec =
        containedRecords.find((r) => isPageEntryRecord(r) && !r.hidden) ??
        containedRecords.find((r) => isPageEntryRecord(r));
      if (pageRec && pageRec.recordKey) {
        const ir = recordSpecByKey.get(`${pageRec.hostApp}:${pageRec.recordType}`)!.spec.inspectRoute!;
        const vars = { appId, key: pageRec.recordKey, table: pageRec.recordKey };
        const params: Record<string, JsonValue> = {};
        for (const [pk, pv] of Object.entries(ir.params ?? {})) {
          params[pk] = typeof pv === 'string' ? interpolateInspectTemplate(pv, vars) : pv;
        }
        if (ir.keyParam) params[ir.keyParam] = pageRec.recordKey;
        return {
          kind: 'page',
          label: pageRec.title || pageRec.recordKey,
          route: interpolateInspectTemplate(ir.route, vars),
          params,
          ...(ir.publicUrlTemplate
            ? { publicUrl: interpolateInspectTemplate(ir.publicUrlTemplate, vars) }
            : {}),
        };
      }

      const ownSetting = manifest?.contributes?.settings?.[0];
      if (ownSetting) {
        return {
          kind: 'settings',
          label: resolveLocalizedText(
            ownSetting.groupTitle ?? ownSetting.title,
            locale,
            ownSetting.group,
            manifest?.defaultLocale,
          ),
          route: 'settings',
          params: { tab: ownSetting.group },
        };
      }

      if (appId !== 'workspace' && containedRecords.length > 0) {
        const hostCounts = new Map<string, number>();
        for (const r of containedRecords) {
          if (r.hostApp === appId) continue;
          hostCounts.set(r.hostApp, (hostCounts.get(r.hostApp) ?? 0) + 1);
        }
        const sortedHosts = [...hostCounts.entries()].sort((a, b) => b[1] - a[1]);
        for (const [hostId] of sortedHosts) {
          const hm = manifestById.get(hostId);
          const hst = hm?.contributes?.settings?.[0];
          if (hst) {
            return {
              kind: 'settings',
              label: resolveLocalizedText(hst.groupTitle ?? hst.title, locale, hst.group, hm?.defaultLocale),
              route: 'settings',
              params: { tab: hst.group },
            };
          }
          const hsb = hm?.contributes?.sidebar?.find((s) => Boolean(s.entry));
          if (hsb) {
            return {
              kind: 'sidebar',
              label: resolveLocalizedText(hsb.title, locale, hsb.id, hm?.defaultLocale),
              route: `app:${hostId}:${hsb.id}`,
              params: {},
            };
          }
        }
      }

      return null;
    }

    function summarizeRecordGroups(
      recs: Array<{ hostApp: string; recordType: string }>,
    ): AppRecordGroupSummary[] {
      const map = new Map<string, AppRecordGroupSummary>();
      for (const r of recs) {
        const k = `${r.hostApp}:${r.recordType}`;
        let cur = map.get(k);
        if (!cur) {
          const hasDyn = Boolean(recordSpecByKey.get(k)?.spec.dynamicTable);
          cur = {
            hostApp: r.hostApp,
            recordType: r.recordType,
            typeLabel: getRecordTypeLabel(r.hostApp, r.recordType),
            count: 0,
            ...(hasDyn ? { createsDynamicTable: true } : {}),
          };
          map.set(k, cur);
        }
        cur.count += 1;
      }
      return [...map.values()].sort((a, b) => b.count - a.count || a.typeLabel.localeCompare(b.typeLabel));
    }

    return {
      rawById,
      manifestById,
      appNameById,
      appDescById,
      recordSpecByKey,
      resolveDynamicTableName,
      getRecordTypeLabel,
      resolveRecordInspectTarget,
      resolveAppPrimaryEntry,
      summarizeRecordGroups,
    };
}

export type PackageAssistantDeps = {
  db: Database;
  getLanguage: () => Promise<string>;
  loadRawApp: (id: string) => Promise<RawAppRow | undefined>;
  invokeActionInternal: (
    actionId: string,
    input: JsonValue,
    depth: number,
    requirePublic?: boolean,
  ) => Promise<JsonValue>;
  planPackageInstall: (input: {
    registryAppId?: string;
    stagedPackageId?: string;
  }) => Promise<any>;
  commitPackageInstall: (input: {
    registryAppId?: string;
    stagedPackageId?: string;
    actor?: string;
  }) => Promise<any>;
  exportPackageZip: (input: {
    appId: string;
    version?: string;
    auditSummary: string;
  }) => Promise<any>;
  publishPackageToGitHub: (input: {
    appId: string;
    version?: string;
    changelog?: string;
    auditSummary: string;
  }) => Promise<any>;
  listRegistry: (filter?: { query?: string }) => Promise<{ items: Array<any> }>;
  getStagedPackage: (stagedPackageId: string) => { filename: string; bundle: { files: Record<string, string> } } | undefined;
};

export function createPackageAssistant(deps: PackageAssistantDeps) {
  const {
    db,
    getLanguage,
    loadRawApp,
    invokeActionInternal,
    planPackageInstall,
    commitPackageInstall,
    exportPackageZip,
    publishPackageToGitHub,
    listRegistry,
    getStagedPackage,
  } = deps;

  const PACKAGE_COPILOT_LOCALES: Record<string, Record<string, string>> = {
    en: {
      'bubble.install': 'Please install "{title}" {version}',
      'bubble.upgrade': 'Please upgrade "{title}" to {version}',
      'bubble.latest': 'the latest version',
      'bubble.import': 'Please import package "{title}" {version}',
      'bubble.pack': 'Please run a security and zero-privacy audit and package "{title}" as a .zip archive',
      'bubble.publish': 'Please audit "{title}" for security and zero-privacy and publish a Pull Request to the GitHub marketplace',
      'done.installed': 'Installed **{name}** (`v{version}`).',
      'done.upgraded': 'Upgraded **{name}** (`v{from}` → `v{version}`).',
      'done.components': 'Included: {summary}.',
      'done.tablesPart': '{n} data table(s)',
      'done.groupPart': '{n} {label}',
      'done.authPending': 'Account connection needed: {sites}.',
      'done.followUp': 'Ask below anytime to adjust priorities, schedules, or settings.',
      'error.failed': 'Task failed: {message}',
    },
    'zh-CN': {
      'bubble.install': '请帮我安装「{title}」{version}',
      'bubble.upgrade': '请帮我将「{title}」升级至 {version}',
      'bubble.latest': '最新版本',
      'bubble.import': '请帮我导入应用包「{title}」{version}',
      'bubble.pack': '请帮我检查安全与隐私风险，并将「{title}」导出为离线 .zip 应用包',
      'bubble.publish': '请帮我对「{title}」执行安全与隐私审查，并提交 PR 发布到应用市场',
      'done.installed': '已完成 **「{name}」**（`v{version}`）安装。',
      'done.upgraded': '已将 **「{name}」** 从 `v{from}` 升级至 `v{version}`（已备份旧版快照，支持随时退回）。',
      'done.components': '本次载入：{summary}。',
      'done.tablesPart': '{n} 张数据表',
      'done.groupPart': '{n} 项{label}',
      'done.authPending': '待连接站点账号：{sites}（点击下方按钮即可登录绑定）。',
      'done.followUp': '如需调整引擎顺位、采集频率或定制配置，可直接在下方告诉我。',
      'error.failed': '执行遇到问题：{message}',
    },
  };

  async function resolvePackageCopilotExtension(): Promise<{
    appId: string;
    action: string;
    fullscreenRoute: string | null;
  } | null> {
    const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
    const actions: Array<{ appId: string; order: number; action: string }> = [];
    const uis: Array<{ appId: string; order: number; fullscreenRoute: string | null }> = [];
    for (const row of rows) {
      let app: StoredApp;
      try {
        app = rawToStoredApp(rowToRawApp(row));
      } catch {
        continue;
      }
      const sidebars = app.manifest.contributes?.sidebar ?? [];
      for (const ext of app.manifest.contributes?.extensions ?? []) {
        if (ext.point === 'platform.package_copilot' && ext.action) {
          actions.push({
            appId: app.id,
            order: ext.order,
            action: `${app.id}.${ext.action}`,
          });
        } else if (ext.point === 'platform.package_copilot_ui' && ext.entry) {
          const matchingSb = sidebars.find((s) => s.entry === ext.entry);
          uis.push({
            appId: app.id,
            order: ext.order,
            fullscreenRoute: matchingSb ? `app:${app.id}:${matchingSb.id}` : null,
          });
        }
      }
    }
    if (actions.length === 0) return null;
    actions.sort((a, b) => a.order - b.order || a.appId.localeCompare(b.appId));
    uis.sort((a, b) => a.order - b.order || a.appId.localeCompare(b.appId));
    const chosen = actions[0]!;
    const matchingUi = uis.find((u) => u.appId === chosen.appId) ?? uis[0] ?? null;
    return {
      appId: chosen.appId,
      action: chosen.action,
      fullscreenRoute: matchingUi?.fullscreenRoute ?? null,
    };
  }

  async function startPackageAssistantTask(input: {
    task: 'install' | 'upgrade' | 'import' | 'pack' | 'publish';
    appId?: string;
    stagedPackageId?: string;
    version?: string;
    changelog?: string;
  }) {
    const locale = await getLanguage();
    const t = createTranslator(PACKAGE_COPILOT_LOCALES, locale, 'en');

    let targetAppId = input.appId?.trim() || '';
    let displayTitle = targetAppId;
    let targetVer = input.version?.trim() || '';

    if (input.task === 'import' && input.stagedPackageId) {
      const staged = getStagedPackage(input.stagedPackageId);
      if (!staged) {
        throw new AppError('STAGED_PACKAGE_EXPIRED', 'Uploaded .zip staging session expired. Please upload again.');
      }
      const m = parseManifest(staged.bundle.files);
      targetAppId = m.id;
      targetVer = m.version;
      displayTitle = resolveLocalizedText(m.name, locale, m.id, m.defaultLocale);
    } else if (input.task === 'install' || input.task === 'upgrade') {
      if (!targetAppId) throw new AppError('ACTION_INPUT_INVALID', 'appId is required');
      try {
        const reg = await listRegistry();
        const found = reg.items.find((i) => i.id === targetAppId);
        if (found) {
          displayTitle = found.name;
          targetVer = found.version;
        }
      } catch {
        // fallback to local app metadata
      }
      const locApp = await loadRawApp(targetAppId);
      if (locApp && displayTitle === targetAppId) {
        const m = resolveAppManifest(locApp);
        displayTitle = resolveLocalizedText(m.name, locale, locApp.name, m.defaultLocale);
      }
    } else {
      if (!targetAppId) throw new AppError('ACTION_INPUT_INVALID', 'appId is required');
      const locApp = await loadRawApp(targetAppId);
      if (!locApp) throw new AppError('APP_NOT_FOUND', `App not found: ${targetAppId}`);
      const m = resolveAppManifest(locApp);
      displayTitle = resolveLocalizedText(m.name, locale, locApp.name, m.defaultLocale);
      targetVer = targetVer || m.version;
    }

    const copilot = await resolvePackageCopilotExtension();

    // Deterministic Zero-Copilot Fallback when no platform.package_copilot extension is installed
    if (!copilot) {
      if (input.task === 'install' || input.task === 'upgrade' || input.task === 'import') {
        const planArgs = input.stagedPackageId
          ? { stagedPackageId: input.stagedPackageId }
          : { registryAppId: targetAppId };
        const plan = await planPackageInstall(planArgs);
        if (!plan.canFastCommit) {
          const reasons = [
            ...plan.hardErrors,
            ...(plan.missingDependencies.length > 0
              ? [`Missing dependencies: ${plan.missingDependencies.join(', ')}`]
              : []),
            ...(plan.overlappingFiles.length > 0 || plan.overlappingRecords.length > 0
              ? [
                  `3-way merge overlaps (${plan.overlappingFiles.length} file(s), ${plan.overlappingRecords.length} record(s)) require a package copilot extension or explicit platform.package_commit resolution.`,
                ]
              : []),
          ];
          throw new AppError('PACKAGE_CONFLICT', reasons.join(' '));
        }
        const committed = await commitPackageInstall({
          ...planArgs,
          actor: 'ui',
        });
        return {
          ok: true,
          mode: 'direct' as const,
          committed: true,
          appId: targetAppId,
          displayTitle: committed.name || displayTitle,
          version: committed.version,
          result: committed,
        };
      }
      if (input.task === 'pack') {
        const exported = await exportPackageZip({
          appId: targetAppId,
          version: input.version,
          auditSummary: 'Direct package export (no AI copilot extension installed).',
        });
        return {
          ok: true,
          mode: 'direct' as const,
          appId: targetAppId,
          displayTitle,
          download: {
            url: exported.downloadUrl,
            filename: exported.filename,
          },
        };
      }
      const published = await publishPackageToGitHub({
        appId: targetAppId,
        version: input.version,
        changelog: input.changelog,
        auditSummary: 'Direct package marketplace submission (no AI copilot extension installed).',
      });
      return {
        ok: true,
        mode: 'direct' as const,
        appId: targetAppId,
        displayTitle,
        published,
      };
    }

    const conversationId = `pkg_${targetAppId}`;
    const threadTitle = `📦 ${displayTitle}`;
    const verLabel = targetVer ? `v${targetVer}` : '';

    const userBubble =
      input.task === 'install'
        ? t('bubble.install', { title: displayTitle, version: verLabel }).trim()
        : input.task === 'upgrade'
          ? t('bubble.upgrade', { title: displayTitle, version: verLabel || t('bubble.latest') }).trim()
          : input.task === 'import'
            ? t('bubble.import', { title: displayTitle, version: verLabel }).trim()
            : input.task === 'pack'
              ? t('bubble.pack', { title: displayTitle })
              : t('bubble.publish', { title: displayTitle });

    const systemAnchor = [
      `You are the OmniWeaver Package Copilot managing application "${targetAppId}" (${displayTitle}).`,
      `Always read skill "platform/package-review" before calling package actions (and "platform/security-review" before publishing).`,
      `Never show raw code diffs to non-technical users; explain choices in crisp plain language in locale "${locale}".`,
    ].join(' ');

    await invokeActionInternal(
      copilot.action,
      {
        op: 'open',
        conversationId,
        channel: 'packages',
        title: threadTitle,
        triggerSummary: userBubble,
        systemPrompt: systemAnchor,
        markLive: true,
      },
      0,
      false,
    );

    // Background async runner (Fast-Path Zero-Token Short-Circuit or Multi-Round Copilot Loop)
    void (async () => {
      try {
        if (input.task === 'install' || input.task === 'upgrade' || input.task === 'import') {
          const planArgs = input.stagedPackageId
            ? { stagedPackageId: input.stagedPackageId }
            : { registryAppId: targetAppId };
          const plan = await planPackageInstall(planArgs);

          // Fast-Path Short-Circuit: 0 overlaps & 0 errors -> commit in <100ms with 0 LLM tokens!
          if (plan.canFastCommit) {
            const committed = await commitPackageInstall({
              ...planArgs,
              actor: 'ui',
            });
            const authPending = (committed.requiredAuthSites as Array<{ siteKey: string; connected: boolean }>).filter((s) => !s.connected);
            const parts: string[] = [];
            if (committed.tablesCount > 0) {
              parts.push(t('done.tablesPart', { n: String(committed.tablesCount) }));
            }
            for (const grp of committed.recordGroups ?? []) {
              parts.push(t('done.groupPart', { n: String(grp.count), label: grp.typeLabel }));
            }
            const sep = locale.toLowerCase().startsWith('zh') ? '、' : ', ';
            const summaryLines: string[] = [
              committed.mode === 'upgrade' && committed.previousVersion
                ? t('done.upgraded', {
                    name: committed.name,
                    from: committed.previousVersion,
                    version: committed.version,
                  })
                : t('done.installed', {
                    name: committed.name,
                    version: committed.version,
                  }),
              ...(parts.length > 0 ? [t('done.components', { summary: parts.join(sep) })] : []),
              ...(authPending.length > 0
                ? [
                    t('done.authPending', {
                      sites: authPending.map((s) => `\`${s.siteKey}\``).join(', '),
                    }),
                  ]
                : []),
              t('done.followUp'),
            ];

            await invokeActionInternal(
              copilot.action,
              {
                op: 'complete_direct',
                conversationId,
                channel: 'packages',
                title: threadTitle,
                summaryMarkdown: summaryLines.join('\n'),
                actionId: 'platform.package_commit',
                actionInput: planArgs as unknown as Record<string, JsonValue>,
                actionOutput: committed as unknown as Record<string, JsonValue>,
              },
              0,
              false,
            );
            return;
          }

          // Slow-Path: overlaps or blockers exist -> invoke copilot loop on this thread
          const turnInstruction = [
            `Task: ${input.task} application "${targetAppId}" (${input.stagedPackageId ? `stagedPackageId="${input.stagedPackageId}"` : `registryAppId="${targetAppId}"`}).`,
            `First read skill "platform/package-review", then inspect the overlaps via "platform.package_plan".`,
            `Overlapping files: ${plan.overlappingFiles.length}; overlapping records: ${plan.overlappingRecords.length}; hardErrors: ${plan.hardErrors.join('; ') || 'none'}.`,
            `If intents are compatible (e.g. user added data sources or tweaked preferences while upstream updated code), merge them cleanly and call "platform.package_commit" with resolvedFiles/resolvedRecords.`,
            `If business intent genuinely diverges, ask the user a concise plain-language multiple-choice question (zero code diffs!) in locale "${locale}".`,
          ].join('\n');

          await invokeActionInternal(
            copilot.action,
            {
              op: 'run_turn',
              conversationId,
              channel: 'packages',
              message: userBubble,
              systemInstruction: turnInstruction,
              maxRounds: 12,
            },
            0,
            false,
          );
          return;
        }

        // Task is 'pack' or 'publish' -> engage zero-privacy & security auditor
        const packInstruction =
          input.task === 'pack'
            ? [
                `Task: Audit and package application "${targetAppId}"${input.version ? ` as version "${input.version}"` : ''} into a downloadable .zip archive.`,
                `1. Read skill "platform/package-review".`,
                `2. Call "platform.package_inspect" for appId="${targetAppId}".`,
                `3. Carefully audit all files, records, prompts, and inventory.externalUrls for semantic personal privacy (private query tokens, LAN URLs, personal names/employers/holdings) and unattachedWorkspaceRecords.`,
                `4. If unattachedWorkspaceRecords or privacy warnings/risks require a user decision, ask the user in plain language in locale "${locale}".`,
                `5. If clean, call "platform.package_export" with your English auditSummary so the user immediately receives the download card.`,
              ].join('\n')
            : [
                `Task: Audit and publish application "${targetAppId}"${input.version ? ` v${input.version}` : ''} as a Pull Request to the official GitHub marketplace.`,
                `1. Read skills "platform/package-review" and "platform/security-review".`,
                `2. Call "platform.package_inspect" for appId="${targetAppId}".`,
                `3. Perform the full 6-point security baseline + intent consistency + zero-privacy audit.`,
                `4. If unattachedWorkspaceRecords, privacy risks, version increment issues, or missing Vault secret "github:publish_token" occur, explain clearly in locale "${locale}" and guide the user.`,
                `5. Once clean and ready, call "platform.registry_publish"${input.changelog ? ` with changelog=${JSON.stringify(input.changelog)}` : ''}.`,
              ].join('\n');

        await invokeActionInternal(
          copilot.action,
          {
            op: 'run_turn',
            conversationId,
            channel: 'packages',
            message: userBubble,
            systemInstruction: packInstruction,
            maxRounds: 14,
          },
          0,
          false,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await invokeActionInternal(
          copilot.action,
          {
            op: 'record_error',
            conversationId,
            channel: 'packages',
            title: threadTitle,
            summaryMarkdown: t('error.failed', { message: msg }),
            actionId: 'platform.package_plan',
            actionInput: { appId: targetAppId },
            actionOutput: { error: msg },
          },
          0,
          false,
        ).catch(() => {});
      }
    })();

    return {
      ok: true,
      mode: 'copilot' as const,
      appId: targetAppId,
      conversationId,
      channel: 'packages',
      ...(copilot.fullscreenRoute
        ? {
            navigate: {
              route: copilot.fullscreenRoute,
              params: { channel: 'packages', conversationId },
            },
          }
        : {}),
    };
  }

  return {
    resolvePackageCopilotExtension,
    startPackageAssistantTask,
  };
}
