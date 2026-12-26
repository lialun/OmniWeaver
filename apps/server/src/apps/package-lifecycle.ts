import { randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Database, SqlSession } from '../persistence/database.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import type { DbService, DeclarativeTableDef } from '../db/service.ts';
import { extractSubscriptionDependencies, type EventBus } from '../events/bus.ts';
import type { AuditService } from '../kernel/audit.ts';
import type { FileService } from '../kernel/files.ts';
import type { GraphService, OutgoingEdgeInput } from '../kernel/graph.ts';
import { formatRecordId, isRecordHandle, parseRecordId } from '../kernel/ids.ts';
import type { RecordService } from '../kernel/records.ts';
import {
  appIdSchema,
  PLATFORM_VERSION,
  semverSchema,
  type AppManifest,
  type AppRecordType,
  type JsonValue,
  type LocalizedText,
} from './contracts.ts';
import { scanHtmlDependencies, scanTypeScriptSource } from './compiler.ts';
import {
  assertPlatformVersionCompatible,
  compareSemver,
  decodeZipArchive,
  DEFAULT_REGISTRY_RAW_BASE,
  diffAndMergeBundledRecord,
  encodeZipArchive,
  expandBundleToFileTree,
  fetchRegistryAppBundle,
  fetchRegistryCatalog,
  parseFileTreeToBundle,
  publishAppPullRequestToGitHub,
  readBundleFromDir,
  sanitizeAppFilesForPackage,
  scanBundleRisks,
  writeBundleToDir,
  type AppPackageBundle,
  type BundledRecordSpec,
  type RegistryCatalogItem,
} from './package.ts';
import type { SecretApi } from './runtime.ts';
import {
  AppError,
  parseManifest,
  resolveAppManifest,
  resolveDefaultText,
  resolveLocalizedText,
  type RawAppRow,
} from './manifest-helpers.ts';
import { loadPlatformCatalogContext } from './package-assistant.ts';

export type PackageLifecycleDeps = {
  db: Database;
  dbService: DbService;
  eventBus: EventBus;
  graph: GraphService;
  files: FileService;
  records: RecordService;
  audit: AuditService;
  settings?: SettingsStore;
  vault?: SecretApi;
  resolvedRegistryDir: string;
  pendingBundledRecordIds: Set<string>;
  loadRawApp: (id: string) => Promise<RawAppRow | undefined>;
  loadHostRecordTypeMap: () => Promise<Map<string, AppRecordType>>;
  getLanguage: () => Promise<string>;
  getProxyUrl: () => Promise<string | null>;
  evaluateBlockExtensionsInternal: (
    point: string,
    payload: JsonValue,
  ) => Promise<Array<{ contributorId: string; appId: string; blocks: JsonValue }>>;
  validateCandidate: (filesMap: Record<string, string>) => Promise<{
    manifest: AppManifest;
    diagnostics: Array<{ severity: 'error' | 'warning'; file: string; message: string }>;
    edges: OutgoingEdgeInput[];
  }>;
  syncTriggers: () => Promise<void>;
};

export function createPackageLifecycle(deps: PackageLifecycleDeps) {
  const {
    db,
    dbService,
    eventBus,
    graph,
    files,
    records,
    audit,
    settings,
    vault,
    resolvedRegistryDir,
    pendingBundledRecordIds,
    loadRawApp,
    loadHostRecordTypeMap,
    getLanguage,
    getProxyUrl,
    evaluateBlockExtensionsInternal,
    validateCandidate,
    syncTriggers,
  } = deps;
  const options = { settings, vault };

  type StagedZipEntry = {
    id: string;
    filename: string;
    bundle: AppPackageBundle;
    expiresAt: number;
  };
  type ExportedZipEntry = {
    token: string;
    appId: string;
    version: string;
    filename: string;
    zip: Buffer;
    expiresAt: number;
  };
  const stagedZips = new Map<string, StagedZipEntry>();
  const exportedZips = new Map<string, ExportedZipEntry>();

  function prunePackageCaches() {
    const now = Date.now();
    for (const [k, v] of stagedZips.entries()) {
      if (v.expiresAt <= now) stagedZips.delete(k);
    }
    for (const [k, v] of exportedZips.entries()) {
      if (v.expiresAt <= now) exportedZips.delete(k);
    }
  }

  function sanitizeRecordForExport(
    recId: string,
    hostApp: string,
    recordType: string,
    recordKey: string,
    snapshot: { row: Record<string, JsonValue>; children: Record<string, Array<Record<string, JsonValue>>> },
    spec: AppRecordType | undefined,
    targetAppId: string,
  ): BundledRecordSpec {
    const redactCols = new Set(spec?.redactColumns ?? []);
    const row: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(snapshot.row)) {
      if (k === 'created_at' || k === 'updated_at') continue;
      if (redactCols.has(k)) {
        row[k] = typeof v === 'boolean' ? false : null;
        continue;
      }
      if (k === 'app_id' && typeof v === 'string') {
        row[k] = targetAppId;
        continue;
      }
      row[k] = v;
    }
    const children: Record<string, Array<Record<string, JsonValue>>> = {};
    for (const [cTbl, cRows] of Object.entries(snapshot.children ?? {})) {
      children[cTbl] = cRows.map((cr) => {
        const cleanChild: Record<string, JsonValue> = {};
        for (const [ck, cv] of Object.entries(cr)) {
          if (ck === 'created_at' || ck === 'updated_at') continue;
          cleanChild[ck] = cv;
        }
        return cleanChild;
      });
    }
    return {
      recordId: recId,
      hostApp,
      recordType,
      recordKey,
      row,
      children,
    };
  }

  function extractRecordDependencies(
    rec: BundledRecordSpec,
    spec: AppRecordType | undefined,
  ): { appDeps: Set<string>; recordDeps: Set<string> } {
    const appDeps = new Set<string>([rec.hostApp]);
    const recordDeps = new Set<string>();

    const readNested = (obj: Record<string, unknown>, fieldPath: string): unknown => {
      const parts = fieldPath.split('.').filter(Boolean);
      let cur: unknown = obj;
      for (const p of parts) {
        if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
        cur = (cur as Record<string, unknown>)[p];
      }
      return cur;
    };

    const collectRef = (obj: Record<string, JsonValue>, field: string, targetSpec: string) => {
      const val = readNested(obj as Record<string, unknown>, field);
      if (val === null || val === undefined || val === '') return;
      const [tApp, tType] = targetSpec.split(':');
      if (!tApp || !tType) return;
      appDeps.add(tApp);
      const list = Array.isArray(val) ? val : [val];
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) {
          const rid = item.includes(':') ? parseRecordId(item.trim()).id : formatRecordId(tApp, tType, item.trim());
          if (rid !== rec.recordId) recordDeps.add(rid);
        } else if (isRecordHandle(item) && item.id !== rec.recordId) {
          recordDeps.add(item.id);
        }
      }
    };

    const collectCode = (obj: Record<string, JsonValue>, col: string) => {
      const raw = obj[col];
      if (typeof raw !== 'string' || !raw.trim()) return;
      const isHtml = /^\s*</.test(raw) && /<script\b/i.test(raw);
      const scan = isHtml ? scanHtmlDependencies(raw) : scanTypeScriptSource(raw, `${col}.ts`);
      if (scan.securityViolations.length > 0) {
        throw new AppError('RECORD_CODE_SECURITY_VIOLATION', `${rec.recordId}: ${scan.securityViolations.join('\n')}`);
      }
      for (const a of scan.appDeps) appDeps.add(a);
      for (const r of scan.recordDeps) if (r !== rec.recordId) recordDeps.add(r);
    };

    for (const rf of spec?.refFields ?? []) collectRef(rec.row, rf.field, rf.target);
    for (const cc of spec?.codeColumns ?? ['code', 'driver_code', 'html']) collectCode(rec.row, cc);

    const subCol = spec?.subscriptionColumn;
    if (subCol && rec.row[subCol] !== undefined && rec.row[subCol] !== null) {
      const rawSub = rec.row[subCol];
      const filterObj =
        typeof rawSub === 'string' && rawSub.trim()
          ? (JSON.parse(rawSub) as Record<string, unknown>)
          : rawSub && typeof rawSub === 'object' && !Array.isArray(rawSub)
            ? (rawSub as Record<string, unknown>)
            : null;
      if (filterObj) {
        for (const dep of extractSubscriptionDependencies(filterObj as Parameters<typeof extractSubscriptionDependencies>[0])) {
          if (dep.toKind === 'app') appDeps.add(dep.toId);
          else if (dep.toKind === 'record' && dep.toId !== rec.recordId) recordDeps.add(dep.toId);
        }
      }
    }

    for (const childSpec of spec?.childTables ?? []) {
      for (const childRow of rec.children[childSpec.table] ?? []) {
        for (const rf of childSpec.refFields ?? []) collectRef(childRow, rf.field, rf.target);
        for (const cc of childSpec.codeColumns ?? ['code']) collectCode(childRow, cc);
      }
    }

    return { appDeps, recordDeps };
  }

  function sortRecordsTopologically(
    recs: BundledRecordSpec[],
    specMap: Map<string, AppRecordType>,
  ): BundledRecordSpec[] {
    const byId = new Map(recs.map((r) => [r.recordId, r]));
    const inDegree = new Map<string, number>();
    const dependents = new Map<string, Set<string>>();

    for (const r of recs) {
      inDegree.set(r.recordId, 0);
      dependents.set(r.recordId, new Set());
    }

    for (const r of recs) {
      const spec = specMap.get(`${r.hostApp}:${r.recordType}`);
      const { recordDeps } = extractRecordDependencies(r, spec);
      for (const depId of recordDeps) {
        if (!byId.has(depId)) continue;
        dependents.get(depId)!.add(r.recordId);
        inDegree.set(r.recordId, (inDegree.get(r.recordId) ?? 0) + 1);
      }
    }

    const queue = [...inDegree.entries()]
      .filter(([, deg]) => deg === 0)
      .map(([id]) => id)
      .sort();
    const ordered: BundledRecordSpec[] = [];
    while (queue.length > 0) {
      const id = queue.shift()!;
      ordered.push(byId.get(id)!);
      for (const nextId of [...(dependents.get(id) ?? [])].sort()) {
        const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
        inDegree.set(nextId, nextDeg);
        if (nextDeg === 0) {
          queue.push(nextId);
          queue.sort();
        }
      }
    }
    for (const r of recs) {
      if (!ordered.some((o) => o.recordId === r.recordId)) ordered.push(r);
    }
    return ordered;
  }

  async function syncDynamicRecordTableInTx(
    tx: SqlSession,
    rec: BundledRecordSpec,
    spec: AppRecordType | undefined,
  ): Promise<void> {
    const dt = spec?.dynamicTable;
    if (!dt) return;
    const rawKey = rec.recordKey.startsWith(dt.tablePrefix)
      ? rec.recordKey.slice(dt.tablePrefix.length)
      : rec.recordKey;
    const explicitTable = dt.tableNameColumn ? rec.row[dt.tableNameColumn] : undefined;
    const tableName =
      typeof explicitTable === 'string' && explicitTable.startsWith(dt.tablePrefix)
        ? explicitTable
        : `${dt.tablePrefix}${rawKey}`;
    const rawPk = dt.primaryKeyColumn ? rec.row[dt.primaryKeyColumn] : undefined;
    const pk = Array.isArray(rawPk) && rawPk.length > 0 ? rawPk.map(String) : ['id'];
    type ColDef = DeclarativeTableDef['columns'][number];
    type IdxDef = NonNullable<DeclarativeTableDef['indexes']>[number];
    const rawColsVal = rec.row[dt.columnsColumn];
    const rawCols = Array.isArray(rawColsVal) ? (rawColsVal as unknown as ColDef[]) : [];
    const cols: ColDef[] = rawCols
      .filter((c) => c.name !== 'created_at' && c.name !== 'updated_at')
      .map((c) => ({
        name: String(c.name),
        type: String(c.type || 'text').toLowerCase(),
        nullable: Boolean(c.nullable),
        ...(c.default !== undefined ? { default: String(c.default) } : {}),
        ...(c.unique ? { unique: true } : {}),
        comment: String(c.comment || c.name),
      }));
    if (dt.ensureExtraJsonb && !cols.some((c) => c.name === 'extra')) {
      cols.push({
        name: 'extra',
        type: 'jsonb',
        nullable: false,
        default: "'{}'::jsonb",
        comment: 'Flexible JSONB extension attributes',
      });
    }
    const rawIdxVal = dt.indexesColumn ? rec.row[dt.indexesColumn] : undefined;
    const indexes: IdxDef[] = Array.isArray(rawIdxVal)
      ? (rawIdxVal as unknown as IdxDef[]).map((idx) => ({
          columns: (idx.columns ?? []).map(String),
          unique: Boolean(idx.unique),
          method: idx.method ?? 'btree',
          ...(idx.where ? { where: String(idx.where) } : {}),
        }))
      : [];
    const titleCol = dt.titleColumn ?? spec?.titleColumn;
    const dsName = String((titleCol ? rec.row[titleCol] : undefined) ?? rawKey).trim();
    const dsDesc = String((dt.commentColumn ? rec.row[dt.commentColumn] : undefined) ?? dsName).trim();
    const tableDef: DeclarativeTableDef = {
      table: tableName,
      comment: `[${dsName}] ${dsDesc}`.slice(0, 480),
      primaryKey: pk,
      columns: cols,
      indexes,
    };
    await dbService.syncDeclarativeTable(tableDef, tx);
    await graph.upsertEdge(tx, 'app', rec.hostApp, {
      toKind: 'table',
      toId: tableName,
      via: 'dynamic.owned_table',
      origin: 'local',
    });
  }

  async function captureLocalAppBundleSnapshot(appId: string): Promise<AppPackageBundle> {
    const raw = await loadRawApp(appId);
    if (!raw) throw new AppError('APP_NOT_FOUND', `App not found: ${appId}`);
    const specMap = await loadHostRecordTypeMap();
    const manifest = resolveAppManifest(raw);
    const cleanFiles = sanitizeAppFilesForPackage(raw.files);
    if (typeof cleanFiles['manifest.json'] !== 'string') {
      cleanFiles['manifest.json'] = `${JSON.stringify(
        {
          id: raw.id,
          name: raw.name,
          version: raw.version,
          description: raw.description,
        },
        null,
        2,
      )}\n`;
    }
    const recRes = await db.query(
      `SELECT r.id
       FROM public.platform_edges e
       JOIN public.platform_records r ON r.id = e.to_id
       WHERE e.from_kind = 'app' AND e.from_id = $1 AND e.to_kind = 'record'
       ORDER BY r.id ASC`,
      [appId],
    );
    const bundled: BundledRecordSpec[] = [];
    for (const row of recRes.rows) {
      const recId = String(row.id);
      const got = await records.get(recId);
      bundled.push({
        recordId: got.meta.id,
        hostApp: got.meta.hostApp,
        recordType: got.meta.recordType,
        recordKey: got.meta.recordKey,
        row: got.snapshot.row,
        children: got.snapshot.children,
      });
    }
    void specMap;
    return {
      appId: raw.id,
      version: manifest.version,
      files: cleanFiles,
      records: bundled,
    };
  }

  async function inspectPackage(input: {
    appId: string;
    version?: string;
    includeWorkspaceDeps?: boolean;
    excludeRecordIds?: string[];
  }) {
    const appId = appIdSchema.parse(input.appId);
    if (appId === 'workspace') {
      throw new AppError(
        'WORKSPACE_PACK_FORBIDDEN',
        'Cannot pack the default "workspace" container directly. Create a dedicated named app and attach its records first.',
      );
    }
    const raw = await loadRawApp(appId);
    if (!raw) throw new AppError('APP_NOT_FOUND', `App not found: ${appId}`);

    const specMap = await loadHostRecordTypeMap();
    const cleanFiles = sanitizeAppFilesForPackage(raw.files);
    const targetVersion = input.version ? semverSchema.parse(input.version.trim()) : undefined;

    if (typeof cleanFiles['manifest.json'] !== 'string') {
      cleanFiles['manifest.json'] = `${JSON.stringify(
        {
          id: raw.id,
          name: raw.name,
          version: targetVersion ?? raw.version,
          description: raw.description,
        },
        null,
        2,
      )}\n`;
    } else if (targetVersion) {
      const parsedM = JSON.parse(cleanFiles['manifest.json']!) as Record<string, unknown>;
      parsedM.version = targetVersion;
      cleanFiles['manifest.json'] = `${JSON.stringify(parsedM, null, 2)}\n`;
    }

    const excluded = new Set(input.excludeRecordIds ?? []);
    const directRecRes = await db.query(
      `SELECT r.id
       FROM public.platform_edges e
       JOIN public.platform_records r ON r.id = e.to_id
       WHERE e.from_kind = 'app' AND e.from_id = $1 AND e.to_kind = 'record'
       ORDER BY r.id ASC`,
      [appId],
    );

    const candidateRecIds = new Set<string>();
    for (const r of directRecRes.rows) {
      const rid = String(r.id);
      if (!excluded.has(rid)) candidateRecIds.add(rid);
    }

    const unattachedWorkspaceRecords: Array<{ recordId: string; title: string; referencedBy: string }> = [];
    const externalAppDependencies = new Set<string>();

    // Scan app's own code for virtual imports
    const rawManifest = resolveAppManifest(raw);
    for (const [fPath, fContent] of Object.entries(cleanFiles)) {
      if (fPath.endsWith('.ts')) {
        const s = scanTypeScriptSource(fContent, fPath, { allowSystemDriver: Boolean(rawManifest.systemDriver) });
        for (const a of s.appDeps) if (a !== appId) externalAppDependencies.add(a);
        for (const rId of s.recordDeps) {
          if (!candidateRecIds.has(rId) && !excluded.has(rId)) {
            unattachedWorkspaceRecords.push({ recordId: rId, title: rId, referencedBy: fPath });
          }
        }
      } else if (fPath.endsWith('.html')) {
        const s = scanHtmlDependencies(fContent, { ownerAppId: appId });
        for (const a of s.appDeps) if (a !== appId) externalAppDependencies.add(a);
        for (const rId of s.recordDeps) {
          if (!candidateRecIds.has(rId) && !excluded.has(rId)) {
            unattachedWorkspaceRecords.push({ recordId: rId, title: rId, referencedBy: fPath });
          }
        }
      }
    }

    // BFS transitive record references so workspace-only dependencies are detected or pulled in
    const bfs = [...candidateRecIds, ...unattachedWorkspaceRecords.map((u) => u.recordId)];
    const inspectedRecs = new Set<string>();
    const discoveredMissing = new Map<string, { recordId: string; title: string; referencedBy: string }>();
    for (const u of unattachedWorkspaceRecords) {
      discoveredMissing.set(u.recordId, u);
    }

    while (bfs.length > 0) {
      const curId = bfs.shift()!;
      if (inspectedRecs.has(curId) || excluded.has(curId)) continue;
      inspectedRecs.add(curId);
      if (!(await records.exists(curId))) continue;
      const got = await records.get(curId);
      if (discoveredMissing.has(curId)) {
        const ownerRes = await db.query(
          `SELECT from_id FROM public.platform_edges
           WHERE from_kind = 'app' AND to_kind = 'record' AND to_id = $1 AND from_id <> 'workspace'`,
          [curId],
        );
        if (ownerRes.rows.length > 0) {
          // Owned by another dedicated app -> record that app as external dependency instead
          for (const ow of ownerRes.rows) externalAppDependencies.add(String(ow.from_id));
          discoveredMissing.delete(curId);
          continue;
        }
        discoveredMissing.set(curId, {
          ...discoveredMissing.get(curId)!,
          title: got.meta.title,
        });
        if (input.includeWorkspaceDeps) {
          candidateRecIds.add(curId);
          discoveredMissing.delete(curId);
        }
      }

      const spec = specMap.get(`${got.meta.hostApp}:${got.meta.recordType}`);
      const tempSpec = sanitizeRecordForExport(
        got.meta.id,
        got.meta.hostApp,
        got.meta.recordType,
        got.meta.recordKey,
        got.snapshot,
        spec,
        appId,
      );
      const deps = extractRecordDependencies(tempSpec, spec);
      for (const a of deps.appDeps) if (a !== appId) externalAppDependencies.add(a);
      for (const refRecId of deps.recordDeps) {
        if (excluded.has(refRecId) || candidateRecIds.has(refRecId)) continue;
        if (!discoveredMissing.has(refRecId)) {
          discoveredMissing.set(refRecId, {
            recordId: refRecId,
            title: refRecId,
            referencedBy: curId,
          });
          bfs.push(refRecId);
        }
      }
    }

    const bundledRecords: BundledRecordSpec[] = [];
    for (const rid of [...candidateRecIds].sort()) {
      if (!(await records.exists(rid))) continue;
      const got = await records.get(rid);
      const spec = specMap.get(`${got.meta.hostApp}:${got.meta.recordType}`);
      bundledRecords.push(
        sanitizeRecordForExport(
          got.meta.id,
          got.meta.hostApp,
          got.meta.recordType,
          got.meta.recordKey,
          got.snapshot,
          spec,
          appId,
        ),
      );
    }

    // Run full compiler diagnostics with bundled record IDs visible
    for (const r of bundledRecords) pendingBundledRecordIds.add(r.recordId);
    let manifest: AppManifest;
    let compileDiagnostics: Array<{ severity: 'error' | 'warning'; file: string; message: string }> = [];
    try {
      const validated = await validateCandidate(cleanFiles);
      manifest = validated.manifest;
      compileDiagnostics = validated.diagnostics;
      for (const e of validated.edges) {
        if (e.toKind === 'app' && e.toId !== appId) externalAppDependencies.add(e.toId);
      }
    } finally {
      for (const r of bundledRecords) pendingBundledRecordIds.delete(r.recordId);
    }

    const bundle: AppPackageBundle = {
      appId,
      version: manifest.version,
      files: cleanFiles,
      records: bundledRecords,
    };

    const { findings: riskFindings, inventory } = scanBundleRisks(bundle, (h, t) => specMap.get(`${h}:${t}`));
    const compileErrors = compileDiagnostics.filter((d) => d.severity === 'error');
    const riskErrors = riskFindings.filter((f) => f.severity === 'error');
    const missingList = [...discoveredMissing.values()];

    return {
      ok: compileErrors.length === 0 && riskErrors.length === 0 && missingList.length === 0,
      appId,
      version: manifest.version,
      dependencies: [...externalAppDependencies].sort(),
      unattachedWorkspaceRecords: missingList,
      compileDiagnostics,
      riskFindings,
      inventory,
      bundle,
    };
  }

  async function exportPackageZip(input: {
    appId: string;
    version?: string;
    includeWorkspaceDeps?: boolean;
    excludeRecordIds?: string[];
    auditSummary?: string;
    writeToLocalRegistry?: boolean;
  }) {
    prunePackageCaches();
    const inspected = await inspectPackage({
      appId: input.appId,
      version: input.version,
      includeWorkspaceDeps: input.includeWorkspaceDeps,
      excludeRecordIds: input.excludeRecordIds,
    });
    const compileErrors = inspected.compileDiagnostics.filter((d) => d.severity === 'error');
    if (compileErrors.length > 0) {
      throw new AppError(
        'PACKAGE_COMPILE_FAILED',
        compileErrors.map((d) => `${d.file}: ${d.message}`).join('\n'),
        { diagnostics: inspected.compileDiagnostics },
      );
    }
    const riskErrors = inspected.riskFindings.filter((f) => f.severity === 'error');
    if (riskErrors.length > 0) {
      throw new AppError(
        'PACKAGE_SECURITY_BLOCKED',
        riskErrors.map((f) => `[${f.code}] ${f.location}: ${f.message}`).join('\n'),
        { riskFindings: inspected.riskFindings },
      );
    }
    if (inspected.unattachedWorkspaceRecords.length > 0) {
      throw new AppError(
        'MISSING_BUNDLED_RECORD',
        `Package references unattached workspace records: ${inspected.unattachedWorkspaceRecords.map((r) => r.recordId).join(', ')}. Pass includeWorkspaceDeps: true or attach them first.`,
        { unattachedWorkspaceRecords: inspected.unattachedWorkspaceRecords },
      );
    }

    const specMap = await loadHostRecordTypeMap();
    const expandedTree = expandBundleToFileTree(inspected.bundle, (h, t) => specMap.get(`${h}:${t}`));
    const zip = encodeZipArchive(expandedTree);
    const filename = `${inspected.appId}-${inspected.version}.zip`;
    const token = `pkgdl_${randomUUID().replace(/-/g, '')}`;
    exportedZips.set(token, {
      token,
      appId: inspected.appId,
      version: inspected.version,
      filename,
      zip,
      expiresAt: Date.now() + 30 * 60 * 1000,
    });

    let writtenRegistryPath: string | null = null;
    if (input.writeToLocalRegistry) {
      const targetDir = join(resolvedRegistryDir, 'apps', inspected.appId);
      await writeBundleToDir(targetDir, inspected.bundle, (h, t) => specMap.get(`${h}:${t}`));
      writtenRegistryPath = targetDir;
    }

    await audit.log({
      actor: 'mcp',
      action: 'app.pack',
      targetKind: 'app',
      targetId: inspected.appId,
      summary: `Packaged ${inspected.appId}@${inspected.version} (${zip.length} bytes)`,
      detail: {
        version: inspected.version,
        filesCount: Object.keys(expandedTree).length,
        recordsCount: inspected.bundle.records.length,
        auditSummary: input.auditSummary ?? '',
      },
    });

    return {
      ok: true,
      appId: inspected.appId,
      version: inspected.version,
      filename,
      bytes: zip.length,
      filesCount: Object.keys(expandedTree).length,
      recordsCount: inspected.bundle.records.length,
      dependencies: inspected.dependencies,
      downloadToken: token,
      downloadUrl: `/api/packages/download/${encodeURIComponent(token)}`,
      ...(writtenRegistryPath ? { writtenRegistryPath } : {}),
      riskWarnings: inspected.riskFindings.filter((f) => f.severity === 'warning'),
    };
  }

  function consumeExportedZip(token: string): { filename: string; zip: Buffer } | null {
    prunePackageCaches();
    const entry = exportedZips.get(token);
    if (!entry) return null;
    return { filename: entry.filename, zip: entry.zip };
  }

  function stagePackageZip(zipBytes: Uint8Array, filename = 'package.zip') {
    prunePackageCaches();
    const decoded = decodeZipArchive(zipBytes);
    const bundle = parseFileTreeToBundle(decoded);
    const manifest = parseManifest(bundle.files);
    const id = `stg_${randomUUID().replace(/-/g, '').slice(0, 18)}`;
    stagedZips.set(id, {
      id,
      filename,
      bundle,
      expiresAt: Date.now() + 30 * 60 * 1000,
    });
    return {
      stagedPackageId: id,
      filename,
      appId: manifest.id,
      version: manifest.version,
      name: manifest.name,
      description: manifest.description,
      filesCount: Object.keys(bundle.files).length,
      recordsCount: bundle.records.length,
    };
  }

  async function resolveRegistryBaseUrl(): Promise<string> {
    const custom = (await options.settings?.get('registry_base_url'))?.trim();
    return custom || process.env.REGISTRY_BASE_URL?.trim() || DEFAULT_REGISTRY_RAW_BASE;
  }

  async function resolveIncomingPackageSource(input: {
    registryAppId?: string;
    stagedPackageId?: string;
    bundle?: AppPackageBundle;
    allowSystemDriver?: boolean;
  }): Promise<{
    bundle: AppPackageBundle;
    fromOfficialRegistry: boolean;
    registryItem?: RegistryCatalogItem;
  }> {
    prunePackageCaches();
    if (input.bundle) {
      return {
        bundle: input.bundle,
        fromOfficialRegistry: Boolean(input.allowSystemDriver),
      };
    }
    if (input.stagedPackageId) {
      const staged = stagedZips.get(input.stagedPackageId);
      if (!staged) {
        throw new AppError('STAGED_PACKAGE_EXPIRED', 'Uploaded .zip staging session expired or not found. Please upload again.');
      }
      return { bundle: staged.bundle, fromOfficialRegistry: false };
    }
    if (input.registryAppId) {
      const targetId = appIdSchema.parse(input.registryAppId.trim());
      const baseUrl = await resolveRegistryBaseUrl();
      const proxyUrl = await getProxyUrl();
      const ghToken = await tryResolveOptionalGitHubToken();
      const catalog = await fetchRegistryCatalog({
        registryBaseUrl: baseUrl,
        proxyUrl,
        githubToken: ghToken,
      });
      const item = catalog.index.items.find((it) => it.id === targetId);
      if (!item) {
        throw new AppError('REGISTRY_APP_NOT_FOUND', `App "${targetId}" was not found in the application registry.`);
      }
      const bundle = await fetchRegistryAppBundle({
        item,
        registryBaseUrl: baseUrl,
        proxyUrl,
        githubToken: ghToken,
      });
      return { bundle, fromOfficialRegistry: true, registryItem: item };
    }
    throw new AppError('PACKAGE_SOURCE_REQUIRED', 'Provide registryAppId, stagedPackageId, or bundle.');
  }

  async function loadLatestBaseBundle(appId: string): Promise<AppPackageBundle | null> {
    const res = await db.query(
      `SELECT bundle FROM public.platform_app_revisions
       WHERE app_id = $1 AND kind = 'package_base'
       ORDER BY revision DESC
       LIMIT 1`,
      [appId],
    );
    return res.rows[0]?.bundle ? (res.rows[0].bundle as AppPackageBundle) : null;
  }

  type RequiredAuthSiteInfo = {
    siteKey: string;
    connected: boolean;
    connectModal?: {
      appId: string;
      entry: string;
      params?: Record<string, JsonValue>;
    };
  };

  async function detectRequiredAuthSites(recs: BundledRecordSpec[]): Promise<RequiredAuthSiteInfo[]> {
    if (recs.length === 0) return [];
    const specMap = await loadHostRecordTypeMap();
    const refs: Array<{ target: string; key: string; recordId: string }> = [];
    for (const r of recs) {
      if (String(r.row.auth_mode ?? '') === 'anonymous') continue;
      const spec = specMap.get(`${r.hostApp}:${r.recordType}`);
      for (const rf of spec?.refFields ?? []) {
        const rawVal = r.row[rf.field];
        const key = typeof rawVal === 'string' ? rawVal.trim() : '';
        if (key) {
          refs.push({ target: rf.target, key, recordId: r.recordId });
        }
      }
    }
    if (refs.length === 0) return [];
    const extResults = await evaluateBlockExtensionsInternal('platform.auth_inspector', {
      op: 'check_sites',
      refs,
    });
    const bySite = new Map<string, RequiredAuthSiteInfo>();
    for (const item of extResults) {
      const sites =
        item.blocks && typeof item.blocks === 'object' && Array.isArray((item.blocks as { sites?: unknown[] }).sites)
          ? ((item.blocks as { sites: Array<Record<string, unknown>> }).sites)
          : [];
      for (const s of sites) {
        const siteKey = typeof s.siteKey === 'string' ? s.siteKey.trim() : '';
        if (!siteKey) continue;
        const modalRaw =
          s.connectModal && typeof s.connectModal === 'object'
            ? (s.connectModal as { appId?: unknown; entry?: unknown; params?: unknown })
            : null;
        const connectModal =
          modalRaw && typeof modalRaw.appId === 'string' && typeof modalRaw.entry === 'string'
            ? {
                appId: modalRaw.appId,
                entry: modalRaw.entry,
                ...(modalRaw.params && typeof modalRaw.params === 'object'
                  ? { params: modalRaw.params as Record<string, JsonValue> }
                  : {}),
              }
            : undefined;
        bySite.set(siteKey, {
          siteKey,
          connected: Boolean(s.connected),
          ...(connectModal ? { connectModal } : {}),
        });
      }
    }
    return [...bySite.values()].sort((a, b) => a.siteKey.localeCompare(b.siteKey));
  }

  async function planPackageInstall(input: {
    registryAppId?: string;
    stagedPackageId?: string;
    bundle?: AppPackageBundle;
    allowSystemDriver?: boolean;
  }) {
    const { bundle, fromOfficialRegistry } = await resolveIncomingPackageSource(input);
    const manifest = parseManifest(bundle.files);
    const appId = manifest.id;

    const hardErrors: string[] = [];
    try {
      assertPlatformVersionCompatible(manifest.minPlatformVersion, PLATFORM_VERSION);
    } catch (err) {
      hardErrors.push(err instanceof Error ? err.message : String(err));
    }

    const existingRaw = await loadRawApp(appId);
    if (existingRaw?.protected && !fromOfficialRegistry) {
      hardErrors.push(
        `PROTECTED_APP_CONFLICT: Protected platform container "${appId}" cannot be overwritten by an offline package.`,
      );
    }
    if (manifest.systemDriver && !(fromOfficialRegistry || Boolean(input.allowSystemDriver))) {
      hardErrors.push('SYSTEM_DRIVER_FORBIDDEN: Third-party packages must not declare systemDriver: true.');
    }

    // Check table ownership collisions against other apps
    for (const tbl of manifest.tables ?? []) {
      const owner = await graph.getTableOwner(tbl.table);
      if (owner && owner !== appId) {
        hardErrors.push(`TABLE_OWNED_BY_OTHER_APP: Table "${tbl.table}" is already owned by app "${owner}".`);
      }
    }

    const specMap = await loadHostRecordTypeMap();
    for (const rt of manifest.recordTypes ?? []) {
      specMap.set(`${appId}:${rt.type}`, rt);
    }

    // Check required host apps for bundled records
    const requiredApps = new Set<string>();
    for (const rec of bundle.records) {
      if (rec.hostApp !== appId) requiredApps.add(rec.hostApp);
      const spec = specMap.get(`${rec.hostApp}:${rec.recordType}`);
      const deps = extractRecordDependencies(rec, spec);
      for (const a of deps.appDeps) if (a !== appId) requiredApps.add(a);
    }
    for (const [fPath, fContent] of Object.entries(bundle.files)) {
      if (fPath.endsWith('.ts')) {
        const s = scanTypeScriptSource(fContent, fPath, { allowSystemDriver: Boolean(manifest.systemDriver) });
        for (const a of s.appDeps) if (a !== appId) requiredApps.add(a);
      } else if (fPath.endsWith('.html')) {
        const s = scanHtmlDependencies(fContent, { ownerAppId: appId });
        for (const a of s.appDeps) if (a !== appId) requiredApps.add(a);
      }
    }
    const missingDependencies: string[] = [];
    for (const depApp of [...requiredApps].sort()) {
      if (!(await loadRawApp(depApp))) {
        missingDependencies.push(depApp);
      }
    }

    const baseBundle = existingRaw ? await loadLatestBaseBundle(appId) : null;

    // 1. Compare app files
    const cleanFiles: Record<string, string> = {};
    const overlappingFiles: Array<{
      path: string;
      base: string | null;
      local: string;
      incoming: string;
    }> = [];

    if (!existingRaw) {
      Object.assign(cleanFiles, bundle.files);
    } else {
      const localFiles = sanitizeAppFilesForPackage(existingRaw.files);
      const baseFiles = baseBundle ? sanitizeAppFilesForPackage(baseBundle.files) : null;
      const allPaths = new Set([
        ...Object.keys(baseFiles ?? {}),
        ...Object.keys(localFiles),
        ...Object.keys(bundle.files),
      ]);

      for (const p of [...allPaths].sort()) {
        const bVal = baseFiles ? baseFiles[p] : undefined;
        const lVal = localFiles[p];
        const iVal = bundle.files[p];

        if (lVal === iVal) {
          if (iVal !== undefined) cleanFiles[p] = iVal;
          continue;
        }
        if (baseFiles) {
          if (lVal === bVal) {
            if (iVal !== undefined) cleanFiles[p] = iVal;
            continue;
          }
          if (iVal === bVal) {
            if (lVal !== undefined) cleanFiles[p] = lVal;
            continue;
          }
        } else if (existingRaw.revision === 1 || Object.keys(localFiles).length === 0) {
          if (iVal !== undefined) cleanFiles[p] = iVal;
          continue;
        }

        if (p === 'manifest.json' && iVal !== undefined) {
          // Version / metadata bump on manifest.json without local custom code conflict
          cleanFiles[p] = iVal;
          continue;
        }

        if (lVal !== undefined && iVal !== undefined) {
          overlappingFiles.push({
            path: p,
            base: bVal ?? null,
            local: lVal,
            incoming: iVal,
          });
        } else if (iVal !== undefined) {
          cleanFiles[p] = iVal;
        } else if (lVal !== undefined) {
          cleanFiles[p] = lVal;
        }
      }
    }

    // 2. Compare bundled configuration records
    const baseRecById = new Map((baseBundle?.records ?? []).map((r) => [r.recordId, r]));
    const cleanRecords: Array<{ op: 'create' | 'update' | 'unchanged'; spec: BundledRecordSpec }> = [];
    const overlappingRecords: Array<{
      recordId: string;
      hostApp: string;
      recordType: string;
      conflictingPaths: string[];
      base: BundledRecordSpec | null;
      local: BundledRecordSpec;
      incoming: BundledRecordSpec;
    }> = [];

    for (const incRec of bundle.records) {
      if (!(await records.exists(incRec.recordId))) {
        cleanRecords.push({ op: 'create', spec: incRec });
        continue;
      }
      const gotLocal = await records.get(incRec.recordId);
      const localSpec: BundledRecordSpec = {
        recordId: gotLocal.meta.id,
        hostApp: gotLocal.meta.hostApp,
        recordType: gotLocal.meta.recordType,
        recordKey: gotLocal.meta.recordKey,
        row: gotLocal.snapshot.row,
        children: gotLocal.snapshot.children,
      };
      const baseSpec = baseRecById.get(incRec.recordId) ?? null;
      const rtSpec = specMap.get(`${incRec.hostApp}:${incRec.recordType}`);
      const diff = diffAndMergeBundledRecord({
        base: baseSpec,
        local: localSpec,
        incoming: incRec,
        spec: rtSpec,
      });

      if (diff.conflictingPaths.length === 0) {
        cleanRecords.push({
          op: diff.unchanged ? 'unchanged' : 'update',
          spec: diff.merged,
        });
      } else {
        overlappingRecords.push({
          recordId: incRec.recordId,
          hostApp: incRec.hostApp,
          recordType: incRec.recordType,
          conflictingPaths: diff.conflictingPaths,
          base: baseSpec,
          local: localSpec,
          incoming: incRec,
        });
      }
    }

    const requiredAuthSites = await detectRequiredAuthSites(bundle.records);
    const canFastCommit =
      hardErrors.length === 0 &&
      missingDependencies.length === 0 &&
      overlappingFiles.length === 0 &&
      overlappingRecords.length === 0;

    return {
      appId,
      mode: existingRaw ? ('upgrade' as const) : ('install' as const),
      currentVersion: existingRaw?.version ?? null,
      targetVersion: manifest.version,
      name: manifest.name,
      description: manifest.description,
      canFastCommit,
      hardErrors,
      missingDependencies,
      cleanFilesCount: Object.keys(cleanFiles).length,
      cleanFiles,
      overlappingFiles,
      cleanRecordsCount: cleanRecords.length,
      cleanRecords,
      overlappingRecords,
      requiredAuthSites,
    };
  }

  async function commitPackageInstall(input: {
    registryAppId?: string;
    stagedPackageId?: string;
    bundle?: AppPackageBundle;
    allowSystemDriver?: boolean;
    resolvedFiles?: Record<string, string>;
    resolvedRecords?: BundledRecordSpec[];
    origin?: 'builtin' | 'local' | 'store';
    protected?: boolean;
    autoInstalled?: boolean;
    actor?: string;
    summary?: string;
  }) {
    const { bundle, fromOfficialRegistry } = await resolveIncomingPackageSource(input);
    const plan = await planPackageInstall({
      bundle,
      allowSystemDriver: fromOfficialRegistry || Boolean(input.allowSystemDriver),
    });

    if (plan.hardErrors.length > 0) {
      throw new AppError('PACKAGE_INSTALL_BLOCKED', plan.hardErrors.join('\n'), { hardErrors: plan.hardErrors });
    }

    // Auto-install missing dependencies from the registry when installing from registry
    const autoInstalledDeps: string[] = [];
    if (plan.missingDependencies.length > 0) {
      if (fromOfficialRegistry) {
        for (const depId of plan.missingDependencies) {
          if (await loadRawApp(depId)) continue;
          await commitPackageInstall({
            registryAppId: depId,
            origin: 'store',
            autoInstalled: true,
            actor: input.actor ?? 'system',
            summary: `Auto-installed dependency for ${plan.appId}`,
          });
          autoInstalledDeps.push(depId);
        }
      } else {
        throw new AppError(
          'MISSING_APP_DEPENDENCIES',
          `Missing required applications: ${plan.missingDependencies.join(', ')}. Install them first.`,
          { missingDependencies: plan.missingDependencies },
        );
      }
    }

    const finalFiles: Record<string, string> = {
      ...plan.cleanFiles,
      ...(input.resolvedFiles ?? {}),
    };
    // Ensure any unresolved overlappingFiles without explicit resolvedFiles are rejected rather than silently clobbered
    for (const ovFile of plan.overlappingFiles) {
      if (!input.resolvedFiles || !(ovFile.path in input.resolvedFiles)) {
        throw new AppError(
          'UNRESOLVED_FILE_OVERLAP',
          `Overlapping file "${ovFile.path}" requires explicit resolution in resolvedFiles.`,
        );
      }
    }

    const resolvedRecMap = new Map((input.resolvedRecords ?? []).map((r) => [r.recordId, r]));
    for (const ovRec of plan.overlappingRecords) {
      if (!resolvedRecMap.has(ovRec.recordId)) {
        throw new AppError(
          'UNRESOLVED_RECORD_OVERLAP',
          `Overlapping configuration record "${ovRec.recordId}" requires explicit resolution in resolvedRecords.`,
        );
      }
    }

    const finalRecordsMap = new Map<string, BundledRecordSpec>();
    for (const cr of plan.cleanRecords) finalRecordsMap.set(cr.spec.recordId, cr.spec);
    for (const [rid, rr] of resolvedRecMap.entries()) finalRecordsMap.set(rid, rr);
    const allFinalRecords = [...finalRecordsMap.values()];

    // Validate full compilation with bundled record IDs visible
    for (const r of allFinalRecords) pendingBundledRecordIds.add(r.recordId);
    let manifest: AppManifest;
    let edges: OutgoingEdgeInput[];
    try {
      const checked = await validateCandidate(finalFiles);
      const compileErrors = checked.diagnostics.filter((d) => d.severity === 'error');
      if (compileErrors.length > 0) {
        throw new AppError(
          'APP_CHECK_FAILED',
          compileErrors.map((d) => `${d.file}: ${d.message}`).join('\n'),
          { diagnostics: checked.diagnostics },
        );
      }
      manifest = checked.manifest;
      edges = checked.edges;
    } finally {
      for (const r of allFinalRecords) pendingBundledRecordIds.delete(r.recordId);
    }

    const existingRaw = await loadRawApp(manifest.id);
    const preUpgradeBundle = existingRaw ? await captureLocalAppBundleSnapshot(manifest.id) : null;
    const specMap = await loadHostRecordTypeMap();
    for (const rt of manifest.recordTypes ?? []) {
      specMap.set(`${manifest.id}:${rt.type}`, rt);
    }
    const orderedRecords = sortRecordsTopologically(allFinalRecords, specMap);

    const locale = await getLanguage();
    const defaultName = resolveDefaultText(manifest.name, manifest.defaultLocale, manifest.id);
    const defaultDesc = resolveDefaultText(manifest.description, manifest.defaultLocale, '');
    const effectiveOrigin =
      existingRaw?.origin ??
      input.origin ??
      (fromOfficialRegistry ? 'store' : 'local');
    const effectiveProtected = existingRaw?.protected ?? Boolean(input.protected ?? false);
    const actor = input.actor ?? 'mcp';

    await dbService.ensureSchema();
    const committed = await db.transaction(async (tx) => {
      for (const tbl of manifest.tables ?? []) {
        await dbService.syncDeclarativeTable(tbl, tx);
      }

      let newAppRevision = 1;
      if (!existingRaw) {
        const { rows } = await tx.query(
          `INSERT INTO public.platform_apps (id, name, description, version, origin, protected, auto_installed, revision, files)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8::jsonb)
           RETURNING revision`,
          [
            manifest.id,
            defaultName,
            defaultDesc,
            manifest.version,
            effectiveOrigin,
            effectiveProtected,
            Boolean(input.autoInstalled),
            JSON.stringify(finalFiles),
          ],
        );
        newAppRevision = Number(rows[0]!.revision);
      } else {
        const { rows } = await tx.query(
          `UPDATE public.platform_apps
           SET name = $2, description = $3, version = $4, files = $5::jsonb, revision = revision + 1, updated_at = clock_timestamp()
           WHERE id = $1
           RETURNING revision`,
          [manifest.id, defaultName, defaultDesc, manifest.version, JSON.stringify(finalFiles)],
        );
        newAppRevision = Number(rows[0]!.revision);
      }

      await graph.replaceOutgoingEdges(tx, 'app', manifest.id, edges, { onlyOrigin: 'computed' });

      // Commit bundled configuration records in topological order (syncing dynamic physical tables first)
      for (const rec of orderedRecords) {
        await syncDynamicRecordTableInTx(tx, rec, specMap.get(`${rec.hostApp}:${rec.recordType}`));
        await records.saveInTx(tx, rec.hostApp, rec.recordType, rec.recordKey, {
          row: rec.row,
          children: rec.children,
          appId: manifest.id,
          origin: 'package',
          actor,
          summary: input.summary ?? `Package ${plan.mode} ${manifest.id}@${manifest.version}`,
        });
      }

      // Record pre_upgrade rollback point + new package_base baseline in platform_app_revisions
      const maxRevRes = await tx.query(
        `SELECT coalesce(max(revision), 0)::int AS max_rev FROM public.platform_app_revisions WHERE app_id = $1`,
        [manifest.id],
      );
      let nextSnapRev = Number(maxRevRes.rows[0]?.max_rev ?? 0) + 1;

      if (preUpgradeBundle) {
        await tx.query(
          `INSERT INTO public.platform_app_revisions (app_id, revision, version, kind, bundle, actor, summary)
           VALUES ($1, $2, $3, 'pre_upgrade', $4::jsonb, $5, $6)`,
          [
            manifest.id,
            nextSnapRev++,
            preUpgradeBundle.version,
            JSON.stringify(preUpgradeBundle),
            actor,
            `Pre-upgrade snapshot before v${manifest.version}`,
          ],
        );
      }

      await tx.query(
        `INSERT INTO public.platform_app_revisions (app_id, revision, version, kind, bundle, actor, summary)
         VALUES ($1, $2, $3, 'package_base', $4::jsonb, $5, $6)`,
        [
          manifest.id,
          nextSnapRev,
          manifest.version,
          JSON.stringify(bundle),
          actor,
          input.summary ?? `${plan.mode} v${manifest.version}`,
        ],
      );

      await audit.log(
        {
          actor,
          action: plan.mode === 'upgrade' ? 'app.upgrade' : 'app.install',
          targetKind: 'app',
          targetId: manifest.id,
          summary:
            input.summary ??
            `${plan.mode === 'upgrade' ? 'Upgraded' : 'Installed'} "${defaultName}" (${manifest.id}@${manifest.version})`,
          detail: {
            previousVersion: existingRaw?.version ?? null,
            version: manifest.version,
            recordsCount: orderedRecords.length,
            autoInstalledDeps,
          },
        },
        tx,
      );

      return { newAppRevision };
    });

    // Write static assets if present without deleting runtime user files
    if (bundle.assets) {
      const appFilesApi = files.scopeFor(manifest.id);
      for (const [rel, b64] of Object.entries(bundle.assets)) {
        await appFilesApi.write(rel, Buffer.from(b64, 'base64'));
      }
    }

    if (input.stagedPackageId) {
      stagedZips.delete(input.stagedPackageId);
    }

    await syncTriggers();
    eventBus.publish(
      'platform.app_changed',
      {
        appId: manifest.id,
        action: plan.mode,
        version: manifest.version,
        revision: committed.newAppRevision,
      },
      { app: 'platform' },
    );

    const displayName = resolveLocalizedText(manifest.name, locale, defaultName, manifest.defaultLocale);
    const catalogCtx = await loadPlatformCatalogContext(db, locale);
    const primaryEntry = catalogCtx.resolveAppPrimaryEntry(
      manifest.id,
      manifest,
      orderedRecords.map((r) => ({
        hostApp: r.hostApp,
        recordType: r.recordType,
        recordKey: r.recordKey,
        title: String(r.row.title ?? r.row.name ?? r.recordKey),
        hidden: r.row.sidebar_group === 'hidden',
      })),
    );
    const openRoute: { route: string; params: Record<string, JsonValue> } = primaryEntry
      ? { route: primaryEntry.route, params: primaryEntry.params }
      : { route: 'apps', params: { detail: manifest.id } };
    const recordGroups = catalogCtx.summarizeRecordGroups(orderedRecords);

    return {
      ok: true,
      mode: plan.mode,
      appId: manifest.id,
      name: displayName,
      previousVersion: existingRaw?.version ?? null,
      version: manifest.version,
      revision: committed.newAppRevision,
      tablesCount: manifest.tables?.length ?? 0,
      recordsCount: orderedRecords.length,
      recordGroups,
      autoInstalledDeps,
      requiredAuthSites: await detectRequiredAuthSites(orderedRecords),
      openRoute,
      openKind: primaryEntry?.kind ?? 'detail',
      openLabel: primaryEntry?.label ?? displayName,
      canRollback: Boolean(preUpgradeBundle),
    };
  }

  async function listAppRevisions(appId: string) {
    const cleanId = appIdSchema.parse(appId);
    const { rows } = await db.query(
      `SELECT revision, version, kind, actor, summary, created_at
       FROM public.platform_app_revisions
       WHERE app_id = $1
       ORDER BY revision DESC`,
      [cleanId],
    );
    return rows.map((r) => ({
      revision: Number(r.revision),
      version: String(r.version),
      kind: String(r.kind) as 'package_base' | 'pre_upgrade' | 'snapshot',
      actor: String(r.actor),
      summary: String(r.summary ?? ''),
      createdAt: new Date(r.created_at as string).toISOString(),
    }));
  }

  async function rollbackPackage(input: { appId: string; targetRevision?: number; actor?: string }) {
    const appId = appIdSchema.parse(input.appId);
    const raw = await loadRawApp(appId);
    if (!raw) throw new AppError('APP_NOT_FOUND', `App not found: ${appId}`);

    const snapRes = input.targetRevision
      ? await db.query(
          `SELECT revision, version, bundle FROM public.platform_app_revisions
           WHERE app_id = $1 AND revision = $2`,
          [appId, input.targetRevision],
        )
      : await db.query(
          `SELECT revision, version, bundle FROM public.platform_app_revisions
           WHERE app_id = $1 AND kind = 'pre_upgrade'
           ORDER BY revision DESC
           LIMIT 1`,
          [appId],
        );
    if (!snapRes.rows[0]) {
      throw new AppError('APP_REVISION_NOT_FOUND', `No rollback snapshot found for app "${appId}".`);
    }

    const snapRow = snapRes.rows[0];
    const targetBundle = snapRow.bundle as AppPackageBundle;
    const targetSnapRev = Number(snapRow.revision);

    for (const r of targetBundle.records) pendingBundledRecordIds.add(r.recordId);
    let manifest: AppManifest;
    let edges: OutgoingEdgeInput[];
    try {
      const checked = await validateCandidate(targetBundle.files);
      const errors = checked.diagnostics.filter((d) => d.severity === 'error');
      if (errors.length > 0) {
        throw new AppError('APP_CHECK_FAILED', errors.map((d) => `${d.file}: ${d.message}`).join('\n'));
      }
      manifest = checked.manifest;
      edges = checked.edges;
    } finally {
      for (const r of targetBundle.records) pendingBundledRecordIds.delete(r.recordId);
    }

    const specMap = await loadHostRecordTypeMap();
    for (const rt of manifest.recordTypes ?? []) {
      specMap.set(`${manifest.id}:${rt.type}`, rt);
    }
    const orderedRecords = sortRecordsTopologically(targetBundle.records, specMap);
    const defaultName = resolveDefaultText(manifest.name, manifest.defaultLocale, raw.name);
    const defaultDesc = resolveDefaultText(manifest.description, manifest.defaultLocale, raw.description);
    const actor = input.actor ?? 'ui';

    // Find any package-installed records exclusively owned by this app that were NOT in targetBundle
    const targetRecordIds = new Set(orderedRecords.map((r) => r.recordId));
    const curPkgEdges = await db.query(
      `SELECT to_id FROM public.platform_edges
       WHERE from_kind = 'app' AND from_id = $1 AND to_kind = 'record' AND origin = 'package'`,
      [appId],
    );
    const extraPkgRecordIds: string[] = [];
    for (const r of curPkgEdges.rows) {
      const rid = String(r.to_id);
      if (!targetRecordIds.has(rid)) extraPkgRecordIds.push(rid);
    }

    // Note: Rollback strictly restores code, version, and configuration records — NEVER drops tables or business data rows!
    await dbService.ensureSchema();
    const restored = await db.transaction(async (tx) => {
      for (const tbl of manifest.tables ?? []) {
        await dbService.syncDeclarativeTable(tbl, tx);
      }
      const { rows } = await tx.query(
        `UPDATE public.platform_apps
         SET name = $2, description = $3, version = $4, files = $5::jsonb, revision = revision + 1, updated_at = clock_timestamp()
         WHERE id = $1
         RETURNING revision`,
        [appId, defaultName, defaultDesc, manifest.version, JSON.stringify(targetBundle.files)],
      );
      await graph.replaceOutgoingEdges(tx, 'app', appId, edges, { onlyOrigin: 'computed' });
      for (const rec of orderedRecords) {
        await syncDynamicRecordTableInTx(tx, rec, specMap.get(`${rec.hostApp}:${rec.recordType}`));
        await records.saveInTx(tx, rec.hostApp, rec.recordType, rec.recordKey, {
          row: rec.row,
          children: rec.children,
          appId,
          origin: 'package',
          actor,
          summary: `Rolled back ${appId} to v${manifest.version} (snapshot #${targetSnapRev})`,
        });
      }
      // Consume the restored pre_upgrade snapshot (and any newer ones) and record targetBundle as the active package_base
      await tx.query(
        `DELETE FROM public.platform_app_revisions
         WHERE app_id = $1 AND kind = 'pre_upgrade' AND revision >= $2`,
        [appId, targetSnapRev],
      );
      const maxRevRes = await tx.query(
        `SELECT coalesce(max(revision), 0)::int AS max_rev FROM public.platform_app_revisions WHERE app_id = $1`,
        [appId],
      );
      const nextSnapRev = Number(maxRevRes.rows[0]?.max_rev ?? 0) + 1;
      await tx.query(
        `INSERT INTO public.platform_app_revisions (app_id, revision, version, kind, bundle, actor, summary)
         VALUES ($1, $2, $3, 'package_base', $4::jsonb, $5, $6)`,
        [
          appId,
          nextSnapRev,
          manifest.version,
          JSON.stringify(targetBundle),
          actor,
          `Rolled back baseline to v${manifest.version}`,
        ],
      );
      await audit.log(
        {
          actor,
          action: 'app.rollback',
          targetKind: 'app',
          targetId: appId,
          summary: `Rolled back ${appId} from v${raw.version} to v${manifest.version}`,
          detail: { fromVersion: raw.version, toVersion: manifest.version, restoredSnapshot: targetSnapRev },
        },
        tx,
      );
      return { revision: Number(rows[0]!.revision) };
    });

    // Cleanly remove package-only configuration records introduced by the rolled-back upgrade (never touching dynamic data tables!)
    for (const rid of extraPkgRecordIds) {
      const parsedRid = parseRecordId(rid);
      if (specMap.get(`${parsedRid.app}:${parsedRid.type}`)?.dynamicTable) {
        await db.transaction(async (tx) => {
          await graph.removeEdge(tx, 'app', appId, 'record', rid);
        });
        continue;
      }
      const otherApps = await db.query(
        `SELECT 1 FROM public.platform_edges
         WHERE from_kind = 'app' AND from_id <> $1 AND to_kind = 'record' AND to_id = $2 LIMIT 1`,
        [appId, rid],
      );
      if (otherApps.rows.length > 0) {
        await db.transaction(async (tx) => {
          await graph.removeEdge(tx, 'app', appId, 'record', rid);
        });
        continue;
      }
      const blockers = await graph.findExternalBlockers(new Set([`record:${rid}`]), {
        ignoreAppIds: new Set(['workspace', appId]),
      });
      if (blockers.length === 0) {
        await records.delete(rid, { forceInternal: true, actor }).catch(() => {});
      }
    }

    await syncTriggers();
    eventBus.publish(
      'platform.app_changed',
      { appId, action: 'rollback', version: manifest.version, revision: restored.revision },
      { app: 'platform' },
    );

    return {
      ok: true,
      appId,
      previousVersion: raw.version,
      version: manifest.version,
      revision: restored.revision,
      restoredSnapshot: targetSnapRev,
    };
  }

  async function tryResolveOptionalGitHubToken(): Promise<string | null> {
    try {
      const fromVault =
        (await options.vault?.getPlaintext('github:publish_token')) ??
        (await options.vault?.getPlaintext('github_publish_token')) ??
        null;
      if (fromVault?.trim()) return fromVault.trim();
    } catch {
      // ignore
    }
    return null;
  }

  async function listRegistry(filter?: { query?: string }) {
    const locale = await getLanguage();
    const baseUrl = await resolveRegistryBaseUrl();
    const proxyUrl = await getProxyUrl();
    const ghToken = await tryResolveOptionalGitHubToken();
    const catalog = await fetchRegistryCatalog({
      registryBaseUrl: baseUrl,
      proxyUrl,
      githubToken: ghToken,
    });

    const catalogCtx = await loadPlatformCatalogContext(db, locale);
    const catalogNameById = new Map<string, string>();
    for (const item of catalog.index.items) {
      catalogNameById.set(
        item.id,
        resolveLocalizedText(item.name as LocalizedText, locale, item.id, item.defaultLocale),
      );
    }

    const needle = filter?.query?.trim().toLowerCase();
    const items = catalog.index.items
      .map((item) => {
        const name = catalogNameById.get(item.id) ?? item.id;
        const description = resolveLocalizedText(item.description as LocalizedText, locale, '', item.defaultLocale);
        const inst = catalogCtx.rawById.get(item.id);
        let status: 'not_installed' | 'installed' | 'update_available' = 'not_installed';
        if (inst) {
          try {
            status = compareSemver(item.version, inst.version) > 0 ? 'update_available' : 'installed';
          } catch {
            status = 'installed';
          }
        }
        const totalBytes = item.totalBytes ?? item.files.reduce((sum, f) => sum + (f.bytes || 0), 0);
        const dependenciesDetailed = item.dependencies.map((depId) => ({
          id: depId,
          name: catalogCtx.appNameById.get(depId) ?? catalogNameById.get(depId) ?? depId,
          installed: catalogCtx.rawById.has(depId),
        }));
        let rawGroups = item.recordGroups;
        if (!rawGroups || rawGroups.length === 0) {
          const inferred = new Map<string, { hostApp: string; recordType: string; count: number; titles: string[] }>();
          for (const f of item.files) {
            const m = /^records\/([^/]+)\/([^/]+)\/([^/]+)\.json$/.exec(f.path);
            if (!m) continue;
            const [, hApp, rType, rSlug] = m;
            const gKey = `${hApp}:${rType}`;
            let grp = inferred.get(gKey!);
            if (!grp) {
              grp = { hostApp: hApp!, recordType: rType!, count: 0, titles: [] };
              inferred.set(gKey!, grp);
            }
            grp.count += 1;
            grp.titles.push(rSlug!);
          }
          rawGroups = [...inferred.values()].sort((a, b) => b.count - a.count);
        }
        const recordGroups = rawGroups.map((g) => {
          const hasDyn =
            Boolean((g as { createsDynamicTable?: boolean }).createsDynamicTable) ||
            Boolean(catalogCtx.recordSpecByKey.get(`${g.hostApp}:${g.recordType}`)?.spec.dynamicTable);
          return {
            hostApp: g.hostApp,
            recordType: g.recordType,
            typeLabel: catalogCtx.getRecordTypeLabel(g.hostApp, g.recordType),
            count: g.count,
            titles: g.titles,
            ...(hasDyn ? { createsDynamicTable: true } : {}),
          };
        });

        return {
          id: item.id,
          preinstalled: Boolean(item.preinstalled),
          name,
          description,
          version: item.version,
          installedVersion: inst?.version ?? null,
          status,
          maintainers: item.maintainers ?? [],
          minPlatformVersion: item.minPlatformVersion ?? null,
          library: item.library,
          dependencies: item.dependencies,
          dependenciesDetailed,
          tablesCount: item.tablesCount,
          skillsCount: item.skillsCount,
          actionsCount: item.actionsCount,
          publicActionsCount: item.publicActionsCount ?? 0,
          recordsCount: item.recordsCount,
          filesCount: item.files.length,
          totalBytes,
          recordGroups,
        };
      })
      .filter((it) => {
        if (!needle) return true;
        const recTitles = it.recordGroups.flatMap((g) => [g.typeLabel, ...g.titles]).join(' ');
        return `${it.id} ${it.name} ${it.description} ${it.maintainers.join(' ')} ${recTitles}`
          .toLowerCase()
          .includes(needle);
      });

    return {
      baseUrl: catalog.baseUrl,
      repo: catalog.index.repo,
      generatedAt: catalog.index.generatedAt,
      updatesCount: items.filter((i) => i.status === 'update_available').length,
      items,
    };
  }

  async function resolveGitHubPublishToken(explicitToken?: string): Promise<string> {
    if (explicitToken?.trim()) return explicitToken.trim();
    const fromVault =
      (await options.vault?.getPlaintext('github:publish_token')) ??
      (await options.vault?.getPlaintext('github_publish_token')) ??
      null;
    if (fromVault?.trim()) return fromVault.trim();

    // Ask declarative auth providers (platform.auth_inspector) for an already-connected GitHub token
    try {
      const extResults = await evaluateBlockExtensionsInternal('platform.auth_inspector', {
        op: 'resolve_oauth_token',
        siteKey: 'github',
      });
      for (const item of extResults) {
        const tok =
          item.blocks && typeof item.blocks === 'object' && typeof (item.blocks as { token?: unknown }).token === 'string'
            ? (item.blocks as { token: string }).token.trim()
            : '';
        if (tok) return tok;
      }
    } catch {
      // ignore when no auth provider extension is installed
    }

    throw new AppError(
      'GITHUB_TOKEN_REQUIRED',
      'Publishing to the GitHub application marketplace requires your GitHub Personal Access Token (with public_repo / pull_requests permission). Save it in Secrets Vault under key "github:publish_token" and retry.',
    );
  }

  async function publishPackageToGitHub(input: {
    appId: string;
    version?: string;
    changelog?: string;
    includeWorkspaceDeps?: boolean;
    excludeRecordIds?: string[];
    auditSummary: string;
    githubToken?: string;
    upstreamRepo?: string;
    upstreamBranch?: string;
    githubApiBaseUrl?: string;
  }) {
    const raw = await loadRawApp(input.appId);
    if (!raw) throw new AppError('APP_NOT_FOUND', `App not found: ${input.appId}`);
    if (raw.protected) {
      throw new AppError(
        'BUILTIN_PUBLISH_FORBIDDEN',
        `Protected platform container "${raw.id}" cannot be published to the marketplace.`,
      );
    }

    const inspected = await inspectPackage({
      appId: input.appId,
      version: input.version,
      includeWorkspaceDeps: input.includeWorkspaceDeps,
      excludeRecordIds: input.excludeRecordIds,
    });
    const compileErrors = inspected.compileDiagnostics.filter((d) => d.severity === 'error');
    if (compileErrors.length > 0) {
      throw new AppError(
        'PACKAGE_COMPILE_FAILED',
        compileErrors.map((d) => `${d.file}: ${d.message}`).join('\n'),
      );
    }
    const riskErrors = inspected.riskFindings.filter((f) => f.severity === 'error');
    if (riskErrors.length > 0) {
      throw new AppError(
        'PACKAGE_SECURITY_BLOCKED',
        riskErrors.map((f) => `[${f.code}] ${f.location}: ${f.message}`).join('\n'),
      );
    }
    if (inspected.unattachedWorkspaceRecords.length > 0) {
      throw new AppError(
        'MISSING_BUNDLED_RECORD',
        `Package references unattached workspace records: ${inspected.unattachedWorkspaceRecords.map((r) => r.recordId).join(', ')}.`,
      );
    }

    const token = await resolveGitHubPublishToken(input.githubToken);
    const manifest = parseManifest(inspected.bundle.files);
    const specMap = await loadHostRecordTypeMap();
    const proxyUrl = await getProxyUrl();

    const published = await publishAppPullRequestToGitHub({
      githubToken: token,
      bundle: inspected.bundle,
      manifest,
      changelog: input.changelog,
      auditSummary: input.auditSummary,
      inventory: inspected.inventory,
      resolveRecordTypeSpec: (h, t) => specMap.get(`${h}:${t}`),
      upstreamRepo: input.upstreamRepo,
      upstreamBranch: input.upstreamBranch,
      githubApiBaseUrl: input.githubApiBaseUrl,
      proxyUrl,
    });

    await audit.log({
      actor: `github:${published.authorLogin}`,
      action: 'app.publish_pr',
      targetKind: 'app',
      targetId: inspected.appId,
      summary: `Opened GitHub PR #${published.prNumber} for ${inspected.appId}@${manifest.version}`,
      detail: published,
    });

    return {
      ok: true,
      appId: inspected.appId,
      version: manifest.version,
      ...published,
    };
  }

  /**
   * Idempotent first-boot pre-install seeding & higher-SemVer alignment for `preinstalled: true` applications in `registry/apps/*`.
   * - Topologically orders packages across virtual imports, event subscriptions, and bundled record dependencies with zero hardcoded app IDs.
   * - Installs every pre-installed package as an ordinary peer app (`origin: 'store'`, `protected: false`) so users can uninstall or re-install any of them.
   * - Tracks seeded app IDs in `app_settings` (`preinstalled_seeded_apps`) so manually uninstalled pre-installed apps are NEVER force-reinstalled on reboot.
   */
  async function bootstrapPreinstalledRegistry(customRegistryDir?: string): Promise<{
    installed: string[];
    upgraded: string[];
  }> {
    const appsRoot = join(resolve(customRegistryDir ?? resolvedRegistryDir), 'apps');
    let dirEntries;
    try {
      dirEntries = await readdir(appsRoot, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { installed: [], upgraded: [] };
      }
      throw err;
    }

    const allRecordSpecs = new Map<string, AppRecordType>();
    const preinstalledRaw = new Map<string, { bundle: AppPackageBundle; manifest: AppManifest }>();

    for (const entry of dirEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const appDir = join(appsRoot, entry.name);
      const mst = await stat(join(appDir, 'manifest.json')).catch(() => undefined);
      if (!mst?.isFile()) continue;

      const bundle = await readBundleFromDir(appDir);
      const manifest = parseManifest(bundle.files);
      for (const rt of manifest.recordTypes ?? []) {
        allRecordSpecs.set(`${manifest.id}:${rt.type}`, rt);
      }
      if (manifest.preinstalled) {
        preinstalledRaw.set(manifest.id, { bundle, manifest });
      }
    }

    if (preinstalledRaw.size === 0) return { installed: [], upgraded: [] };

    const bundles = new Map<string, { bundle: AppPackageBundle; manifest: AppManifest; deps: Set<string> }>();
    for (const [id, { bundle, manifest }] of preinstalledRaw.entries()) {
      const deps = new Set<string>();
      for (const [fPath, fContent] of Object.entries(bundle.files)) {
        if (fPath.endsWith('.ts')) {
          const s = scanTypeScriptSource(fContent, fPath, { allowSystemDriver: Boolean(manifest.systemDriver) });
          for (const a of s.appDeps) if (a !== id) deps.add(a);
        } else if (fPath.endsWith('.html')) {
          const s = scanHtmlDependencies(fContent, { ownerAppId: id });
          for (const a of s.appDeps) if (a !== id) deps.add(a);
        }
      }
      for (const ev of manifest.triggers?.events ?? []) {
        for (const d of extractSubscriptionDependencies(ev.filter as Parameters<typeof extractSubscriptionDependencies>[0])) {
          if (d.toKind === 'app' && d.toId !== id) deps.add(d.toId);
        }
      }
      for (const rec of bundle.records) {
        if (rec.hostApp !== id) deps.add(rec.hostApp);
        const rDeps = extractRecordDependencies(rec, allRecordSpecs.get(`${rec.hostApp}:${rec.recordType}`));
        for (const a of rDeps.appDeps) if (a !== id) deps.add(a);
      }
      bundles.set(id, { bundle, manifest, deps });
    }

    // Kahn's topological sort across preinstalled bundles
    const inDeg = new Map<string, number>();
    const dependents = new Map<string, Set<string>>();
    for (const id of bundles.keys()) {
      inDeg.set(id, 0);
      dependents.set(id, new Set());
    }
    for (const [id, info] of bundles.entries()) {
      for (const dep of info.deps) {
        if (!bundles.has(dep)) continue;
        dependents.get(dep)!.add(id);
        inDeg.set(id, (inDeg.get(id) ?? 0) + 1);
      }
    }
    const queue = [...inDeg.entries()].filter(([, d]) => d === 0).map(([id]) => id).sort();
    const orderedIds: string[] = [];
    while (queue.length > 0) {
      const id = queue.shift()!;
      orderedIds.push(id);
      for (const nxt of [...(dependents.get(id) ?? [])].sort()) {
        const nd = (inDeg.get(nxt) ?? 1) - 1;
        inDeg.set(nxt, nd);
        if (nd === 0) {
          queue.push(nxt);
          queue.sort();
        }
      }
    }
    for (const id of bundles.keys()) {
      if (!orderedIds.includes(id)) orderedIds.push(id);
    }

    const seededRes = await db.query(
      `SELECT value FROM public.app_settings WHERE key = 'preinstalled_seeded_apps'`,
    );
    const rawSeeded = seededRes.rows[0]?.value;
    const parsedSeeded =
      typeof rawSeeded === 'string'
        ? (() => {
            try {
              return JSON.parse(rawSeeded) as unknown;
            } catch {
              return [];
            }
          })()
        : rawSeeded;
    const seededSet = new Set<string>(
      Array.isArray(parsedSeeded) ? parsedSeeded.filter((x): x is string => typeof x === 'string') : [],
    );

    const installed: string[] = [];
    const upgraded: string[] = [];
    let seededChanged = false;

    for (const id of orderedIds) {
      const { bundle, manifest } = bundles.get(id)!;
      const existing = await loadRawApp(id);
      if (!existing) {
        if (seededSet.has(id)) {
          // Previously seeded and later uninstalled by the user — respect user choice!
          continue;
        }
        await commitPackageInstall({
          bundle,
          allowSystemDriver: true,
          origin: 'store',
          protected: false,
          actor: 'bootstrap',
          summary: `Pre-installed application ${id}@${manifest.version}`,
        });
        seededSet.add(id);
        seededChanged = true;
        installed.push(id);
      } else {
        if (!seededSet.has(id)) {
          seededSet.add(id);
          seededChanged = true;
        }
        if (
          (existing.origin === 'store' || existing.origin === 'builtin') &&
          compareSemver(manifest.version, existing.version) > 0
        ) {
          const plan = await planPackageInstall({ bundle, allowSystemDriver: true });
          if (plan.canFastCommit) {
            await commitPackageInstall({
              bundle,
              allowSystemDriver: true,
              origin: 'store',
              protected: false,
              actor: 'bootstrap',
              summary: `Auto-upgraded pre-installed application ${id} from v${existing.version} to v${manifest.version}`,
            });
            upgraded.push(id);
          }
        }
      }
    }

    if (seededChanged) {
      await db.query(
        `INSERT INTO public.app_settings (key, value, updated_at)
         VALUES ('preinstalled_seeded_apps', $1::jsonb, clock_timestamp())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [JSON.stringify([...seededSet].sort())],
      );
    }

    return { installed, upgraded };
  }

  function getStagedPackage(stagedPackageId: string) {
    prunePackageCaches();
    const s = stagedZips.get(stagedPackageId);
    return s ? { filename: s.filename, bundle: { files: s.bundle.files } } : undefined;
  }

  return {
    inspectPackage,
    exportPackageZip,
    consumeExportedZip,
    stagePackageZip,
    planPackageInstall,
    commitPackageInstall,
    listAppRevisions,
    rollbackPackage,
    listRegistry,
    publishPackageToGitHub,
    bootstrapPreinstalledRegistry,
    syncDynamicRecordTableInTx,
    sortRecordsTopologically,
    getStagedPackage,
  };
}
