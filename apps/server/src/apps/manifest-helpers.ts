import ts from 'typescript';
import { z } from 'zod';
import {
  appIdSchema,
  appManifestSchema,
  appPathSchema,
  semverSchema,
  type AppManifest,
  type BuiltinSidebarGroupId,
  type JsonValue,
  type LocalizedText,
} from './contracts.ts';
import { resolveLocalizedText as resolveI18nText } from './i18n.ts';
import type { StoredApp } from './runtime.ts';

export class AppError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message?: string, details?: unknown) {
    super(message ?? code);
    this.code = code;
    this.details = details;
  }
}

export const appsListInput = z
  .object({
    query: z.string().trim().max(120).optional().describe('Optional case-insensitive filter matching app id, name, description, skill, or table name.'),
    offset: z.number().int().min(0).default(0).describe('Pagination offset (0-based, default 0).'),
    limit: z.number().int().min(1).max(200).default(200).describe('Maximum apps to return (1-200, default 200).'),
  })
  .strict();

export const appCreateInput = z
  .object({
    id: appIdSchema.optional().describe('App ID (lowercase snake_case/kebab). Required only when creating a zero-file container app without files.'),
    name: z.string().trim().min(1).max(100).optional().describe('Human-readable app display name. Required when files is omitted.'),
    description: z.string().trim().max(1000).optional().describe('Concise app purpose summary.'),
    version: semverSchema.optional().describe('Semantic version (default 1.0.0).'),
    origin: z.enum(['builtin', 'local', 'store']).default('local').describe('App origin: "local" (default) or "store". "builtin" is reserved for internal platform bootstrap only.'),
    protected: z.boolean().default(false).describe('Internal bootstrap only — prevents uninstall. Normal apps must keep false.'),
    autoInstalled: z.boolean().default(false).describe('Whether this app was automatically installed as a dependency (default false).'),
    files: z.record(appPathSchema, z.string()).optional().describe('Map of relative file paths to full UTF-8 contents. Must include manifest.json for code/skill/UI apps.'),
    mode: z.enum(['preview', 'save']).default('save').describe('Use "preview" to validate without persisting, or "save" (default) to create and sync tables/triggers.'),
  })
  .strict()
  .refine(
    (v) => Boolean(v.files && Object.keys(v.files).length > 0) || Boolean(v.id && v.name),
    'Provide either files (including manifest.json) or basic metadata (id + name).',
  );

export const appFilesListInput = z
  .object({ appId: appIdSchema.describe('Target app ID whose files and current revision should be listed.') })
  .strict();

export const appFileReadInput = z
  .object({
    appId: appIdSchema.describe('Target app ID.'),
    path: appPathSchema.describe('Relative file path inside the app (e.g. manifest.json, index.ts, skills/guide.md).'),
    startLine: z.number().int().min(1).default(1).describe('1-based starting line number (default 1).'),
    maxLines: z.number().int().min(1).max(2000).default(400).describe('Maximum lines to return per call (1-2000, default 400).'),
  })
  .strict();

export const appFileWriteInput = z
  .object({
    appId: appIdSchema.describe('Target app ID.'),
    path: appPathSchema.optional().describe('Single-file mode: relative file path to create or replace (use with content).'),
    content: z.string().max(1024 * 1024).optional().describe('Single-file mode: complete UTF-8 file content (use with path).'),
    files: z.record(appPathSchema, z.string().max(1024 * 1024)).optional().describe('Atomic multi-file mode: map of relative paths to complete UTF-8 contents.'),
    expectedRevision: z.number().int().positive().describe('Current app revision for optimistic concurrency (read from app_files_list or app_file_read).'),
    mode: z.enum(['preview', 'save']).default('save').describe('Use "preview" to run validation without writing, or "save" (default) to commit atomically.'),
  })
  .strict()
  .refine(
    (v) =>
      (v.path !== undefined && v.content !== undefined) ||
      (v.files !== undefined && Object.keys(v.files).length > 0),
    'Provide either single-file (path + content) or multi-file atomic update (files).',
  );

export const appFileDeleteInput = z
  .object({
    appId: appIdSchema.describe('Target app ID.'),
    path: appPathSchema.describe('Relative file path to remove from the app.'),
    expectedRevision: z.number().int().positive().describe('Current app revision for optimistic concurrency.'),
  })
  .strict();

export const appCheckInput = z
  .object({ appId: appIdSchema.describe('Target app ID to validate statically (manifest, TS compilation, virtual imports, exports, skills, and i18n JSON).') })
  .strict();


export const SIDEBAR_GROUP_META: Record<BuiltinSidebarGroupId, { label: Record<string, string>; order: number }> = {
  workbench: { label: { 'zh-CN': '工作台', en: 'Workbench' }, order: 100 },
  topics: { label: { 'zh-CN': '专题', en: 'Topics' }, order: 200 },
  content: { label: { 'zh-CN': '内容', en: 'Content' }, order: 300 },
  data: { label: { 'zh-CN': '数据', en: 'Data' }, order: 400 },
  apps: { label: { 'zh-CN': '应用', en: 'Apps' }, order: 500 },
};

export function resolveLocalizedText(
  val: LocalizedText | undefined,
  locale: string,
  fallback = '',
  defaultLocale?: string,
): string {
  return resolveI18nText(val, locale, { defaultLocale, fallback });
}

export function resolveDefaultText(val: LocalizedText | undefined, defaultLocale?: string, fallback = ''): string {
  return resolveI18nText(val, defaultLocale || 'en', { defaultLocale: defaultLocale || 'en', fallback });
}

export const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
export const BANNED_SKILL_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /@omniweaver\/modules\b/, reason: 'Legacy import "@omniweaver/modules" removed; use "@omniweaver/apps/*".' },
  { pattern: /\bModuleContext\b/, reason: 'Legacy type "ModuleContext" removed; use "AppContext" from "@omniweaver/sdk".' },
  { pattern: /\bop_summarize\b|\bop_translate\b/, reason: 'Removed operator names "op_summarize/op_translate"; use "op_enrich".' },
  { pattern: /三层架构/, reason: 'Obsolete "three-layer architecture" terminology; OmniWeaver uses a single App layer.' },
  { pattern: /entry:\s*['"]connect['"]/, reason: 'Invalid modal entry "connect"; use "ui/connect.html".' },
];

export function collectExportedNamesFromTs(source: string, fileName: string): Set<string> {
  const exported = new Set<string>();
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExported = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    if (isExported) {
      if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
        exported.add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) exported.add(decl.name.text);
        }
      }
    }
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        exported.add(el.name.text);
      }
    }
  }
  return exported;
}

export function parseManifest(files: Record<string, string>): AppManifest {
  const raw = files['manifest.json'];
  if (typeof raw !== 'string') {
    throw new AppError('MANIFEST_MISSING', '包含代码或技能的应用必须提供 manifest.json。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new AppError(
      'MANIFEST_INVALID',
      `manifest.json 解析失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const checked = appManifestSchema.safeParse(parsed);
  if (!checked.success) {
    throw new AppError(
      'MANIFEST_INVALID',
      checked.error.issues.map((i) => `${i.path.join('.') || 'manifest'}: ${i.message}`).join('; '),
    );
  }
  const manifest = checked.data;

  if (manifest.library) {
    if (
      (manifest.tables?.length ?? 0) > 0 ||
      (manifest.recordTypes?.length ?? 0) > 0 ||
      (manifest.extensionPoints?.length ?? 0) > 0 ||
      Boolean(manifest.contributes) ||
      Boolean(manifest.triggers) ||
      (manifest.actions?.length ?? 0) > 0
    ) {
      throw new AppError(
        'LIBRARY_MUST_BE_STATELESS',
        `应用 "${manifest.id}" 标记了 library: true（纯无状态工具库），不能声明 tables、recordTypes、contributes、extensionPoints、triggers 或 actions。`,
      );
    }
  }

  const declaredTableNames = new Set((manifest.tables ?? []).map((t) => t.table));
  for (const rt of manifest.recordTypes ?? []) {
    if (!declaredTableNames.has(rt.table)) {
      throw new AppError(
        'RECORD_TABLE_NOT_DECLARED',
        `应用 "${manifest.id}" 的配置类型 "${rt.type}" 指向表 "${rt.table}"，但该表未在本应用 manifest.tables 中声明。`,
      );
    }
    for (const child of rt.childTables ?? []) {
      if (!declaredTableNames.has(child.table)) {
        throw new AppError(
          'RECORD_TABLE_NOT_DECLARED',
          `配置类型 "${rt.type}" 的从属子表 "${child.table}" 未在本应用 manifest.tables 中声明。`,
        );
      }
    }
  }

  for (const sb of manifest.contributes?.sidebar ?? []) {
    if (sb.entry && typeof files[sb.entry] !== 'string') {
      throw new AppError('APP_FILE_MISSING', `侧边栏贡献项 ${sb.id} 指向的文件不存在: ${sb.entry}`);
    }
    if (sb.action && !manifest.actions?.some((a) => a.name === sb.action)) {
      throw new AppError('ACTION_NOT_FOUND', `侧边栏动态贡献项 ${sb.id} 指向的本应用 Action 不存在: ${sb.action}`);
    }
  }
  for (const st of manifest.contributes?.settings ?? []) {
    if (st.entry && typeof files[st.entry] !== 'string') {
      throw new AppError('APP_FILE_MISSING', `设置贡献项 ${st.id} 指向的文件不存在: ${st.entry}`);
    }
    if (st.action && !manifest.actions?.some((a) => a.name === st.action)) {
      throw new AppError('ACTION_NOT_FOUND', `设置声明式贡献项 ${st.id} 指向的本应用 Action 不存在: ${st.action}`);
    }
  }
  for (const ext of manifest.contributes?.extensions ?? []) {
    if (ext.entry && typeof files[ext.entry] !== 'string') {
      throw new AppError('APP_FILE_MISSING', `扩展贡献项 ${ext.id} 指向的文件不存在: ${ext.entry}`);
    }
    if (ext.action && !manifest.actions?.some((a) => a.name === ext.action)) {
      throw new AppError('ACTION_NOT_FOUND', `扩展贡献项 ${ext.id} 指向的本应用 Action 不存在: ${ext.action}`);
    }
  }
  for (const skill of manifest.skills ?? []) {
    if (typeof files[skill.file] !== 'string') {
      throw new AppError('APP_FILE_MISSING', `Skill ${skill.id} 指向的文件不存在: ${skill.file}`);
    }
  }
  for (const daemon of manifest.triggers?.daemons ?? []) {
    const entry = daemon.entry ?? manifest.entry ?? 'index.ts';
    if (typeof files[entry] !== 'string') {
      throw new AppError('APP_FILE_MISSING', `Daemon ${daemon.id} 指向的入口文件不存在: ${entry}`);
    }
  }
  return manifest;
}

export type RawAppRow = {
  id: string;
  name: string;
  description: string;
  version: string;
  origin: 'builtin' | 'local' | 'store';
  protected: boolean;
  autoInstalled: boolean;
  revision: number;
  files: Record<string, string>;
  installedAt: string;
  updatedAt: string;
};

export function rowToRawApp(row: Record<string, unknown>): RawAppRow {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    version: String(row.version ?? '1.0.0'),
    origin: String(row.origin ?? 'local') as RawAppRow['origin'],
    protected: Boolean(row.protected),
    autoInstalled: Boolean(row.auto_installed),
    revision: Number(row.revision ?? 1),
    files: (row.files ?? {}) as Record<string, string>,
    installedAt: new Date(row.installed_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

export function resolveAppManifest(raw: RawAppRow): AppManifest {
  if (typeof raw.files['manifest.json'] === 'string') {
    return parseManifest(raw.files);
  }
  return {
    id: raw.id,
    name: raw.name,
    version: raw.version,
    description: raw.description,
    preinstalled: false,
    library: false,
    systemDriver: false,
  };
}

export function rawToStoredApp(raw: RawAppRow): StoredApp {
  const manifest = resolveAppManifest(raw);
  return {
    ...raw,
    version: manifest.version,
    manifest,
  };
}

export type AppPrimaryEntry = {
  kind: 'sidebar' | 'page' | 'settings';
  label: string;
  route: string;
  params: Record<string, JsonValue>;
  publicUrl?: string;
};

export type AppRecordGroupSummary = {
  hostApp: string;
  recordType: string;
  typeLabel: string;
  count: number;
  createsDynamicTable?: boolean;
};

export type AppDetailTable = {
  table: string;
  comment: string;
  source: 'owned' | 'dataset';
  datasetTitle?: string;
  columns: Array<{ name: string; type: string; nullable: boolean; comment: string }>;
};

export type AppDetailSkill = {
  skillId: string;
  title: string;
  whenToUse: string;
  file: string;
};

export type AppDetailRecord = {
  id: string;
  hostApp: string;
  recordType: string;
  recordKey?: string;
  typeLabel?: string;
  title: string;
  tableName: string;
  dynamicTable?: string;
  inspectTarget?: { route: string; params: Record<string, JsonValue> } | null;
};

export type AppDetail = {
  app: Omit<RawAppRow, 'files'> & { preinstalled?: boolean };
  preinstalled?: boolean;
  library: boolean;
  publicActionsCount?: number;
  primaryEntry?: AppPrimaryEntry | null;
  recordGroups?: AppRecordGroupSummary[];
  tables: AppDetailTable[];
  skills: AppDetailSkill[];
  records: AppDetailRecord[];
  dependencies: Array<{ id: string; name: string }>;
  canRollback?: boolean;
  rollbackTarget?: { revision: number; version: string; createdAt: string } | null;
};
