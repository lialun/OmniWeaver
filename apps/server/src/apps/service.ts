import ts from 'typescript';
import { z } from 'zod';
import type { Database } from '../persistence/database.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import type { DbService } from '../db/service.ts';
import {
  extractSubscriptionDependencies,
  type EventBus,
} from '../events/bus.ts';
import type { AuditService } from '../kernel/audit.ts';
import type { FileService } from '../kernel/files.ts';
import type { GraphService, OutgoingEdgeInput } from '../kernel/graph.ts';
import { ConfirmationTokenStore } from '../kernel/ids.ts';
import { assertCanInvokeApp, assertCanUseRecord, type Principal } from '../kernel/principal.ts';
import type { RecordService } from '../kernel/records.ts';
import { createTelemetryService, type TelemetryService } from '../kernel/telemetry.ts';
import {
  APP_SDK_NAME,
  appIdSchema,
  appManifestSchema,
  appPathSchema,
  appSdkDeclarations,
  BUILTIN_SIDEBAR_GROUPS,
  semverSchema,
  type ActionDescriptor,
  type AppManifest,
  type BuiltinSidebarGroupId,
  type DaemonStatusDescriptor,
  type JsonValue,
  type LocalizedText,
  type SkillDescriptor,
} from './contracts.ts';
import {
  buildAppLocaleBootScript,
  loadAppLocaleBundles,
  normalizeLocaleTag,
  resolveLocalizedText as resolveI18nText,
} from './i18n.ts';
import { createAppCompiler, scanHtmlDependencies } from './compiler.ts';
import {
  createAppRuntime,
  type SecretApi,
  type StoredApp,
} from './runtime.ts';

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

const VISIBILITY_SETTINGS_KEY = 'action_visibility_overrides';

const SIDEBAR_GROUP_META: Record<BuiltinSidebarGroupId, { label: Record<string, string>; order: number }> = {
  workbench: { label: { 'zh-CN': '工作台', en: 'Workbench' }, order: 100 },
  topics: { label: { 'zh-CN': '专题', en: 'Topics' }, order: 200 },
  content: { label: { 'zh-CN': '内容', en: 'Content' }, order: 300 },
  data: { label: { 'zh-CN': '数据', en: 'Data' }, order: 400 },
  apps: { label: { 'zh-CN': '应用', en: 'Apps' }, order: 500 },
};

function resolveLocalizedText(
  val: LocalizedText | undefined,
  locale: string,
  fallback = '',
  defaultLocale?: string,
): string {
  return resolveI18nText(val, locale, { defaultLocale, fallback });
}

function resolveDefaultText(val: LocalizedText | undefined, defaultLocale?: string, fallback = ''): string {
  return resolveI18nText(val, defaultLocale || 'en', { defaultLocale: defaultLocale || 'en', fallback });
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const BANNED_SKILL_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /@omniweaver\/modules\b/, reason: 'Legacy import "@omniweaver/modules" removed; use "@omniweaver/apps/*".' },
  { pattern: /\bModuleContext\b/, reason: 'Legacy type "ModuleContext" removed; use "AppContext" from "@omniweaver/sdk".' },
  { pattern: /\bop_summarize\b|\bop_translate\b/, reason: 'Removed operator names "op_summarize/op_translate"; use "op_enrich".' },
  { pattern: /三层架构/, reason: 'Obsolete "three-layer architecture" terminology; OmniWeaver uses a single App layer.' },
  { pattern: /entry:\s*['"]connect['"]/, reason: 'Invalid modal entry "connect"; use "ui/connect.html".' },
];

function collectExportedNamesFromTs(source: string, fileName: string): Set<string> {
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

type RawAppRow = {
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

function rowToRawApp(row: Record<string, unknown>): RawAppRow {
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
    library: false,
    systemDriver: false,
  };
}

function rawToStoredApp(raw: RawAppRow): StoredApp {
  const manifest = resolveAppManifest(raw);
  return {
    ...raw,
    version: manifest.version,
    manifest,
  };
}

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
  title: string;
  tableName: string;
};

export type AppDetail = {
  app: Omit<RawAppRow, 'files'>;
  library: boolean;
  tables: AppDetailTable[];
  skills: AppDetailSkill[];
  records: AppDetailRecord[];
  dependencies: Array<{ id: string; name: string }>;
};

const BUILTIN_PLATFORM_SKILLS: Array<SkillDescriptor & { content: string }> = [
  {
    uri: 'skill://platform/engineering-principles',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'engineering-principles',
    title: 'Core Architecture & Engineering Guardrails',
    whenToUse:
      'MUST read before creating or modifying any OmniWeaver app, manifest, table schema, UI extension, trigger, or Skill. Covers microkernel boundaries, single App layer, virtual imports, isolation, CQRS, KISS/SOLID, and English-only AI artifacts. Do NOT use for non-OmniWeaver repos.',
    content: `# OmniWeaver Core Architecture & Engineering Principles

> Rules distinguish **[Mandatory]** (enforced by compile-time or runtime gates) from **[Recommended]** (proven design conventions).

## 1. Architecture Model

1. **Microkernel**: The base kernel provides principal isolation, an apt-like DAG (\`platform_edges\`), virtual \`import\` compilation, per-app table/file isolation, 8-field Pub/Sub events, and dual MCP gateways—zero business logic.
2. **Single App Layer**: Everything is a peer **App** (\`platform_apps\`) owning any combination of code, tables, skills, UI, files, and configuration records. Independent user records belong to the protected \`workspace\` container app.
3. **Zero-Config Isolation via Virtual Imports**: \`import { ... } from '@omniweaver/apps/<appId>'\` and \`import ref from '@omniweaver/records/<appId>/<type>/<key>'\` simultaneously wire invocation, DAG edges, and runtime/page allowlists.
4. **KISS, SOLID & Occam's Razor (Hard Anti-Patterns)**:
   - Zero internal backward-compatibility shims or dead code. Version public contracts (\`public: true\` actions, event \`data\`, record types, extension points) with SemVer.
   - **No dual business paths**: Manual clicks and background auto-triggers MUST share a single backend action (supporting \`async: true\` when immediate return is needed).
   - **CQRS routing**: URLs and \`window.omni.navigate\` carry read-only view locators only (e.g. \`channel\`, \`conversationId\`). Never trigger writes or LLM calls via URL parameters on page load.
   - **Unified long-running task flow**: Synchronously create ticket/thread (\`<100ms\`) returning \`{ conversationId, navigate }\`, execute asynchronously, and stream updates by stable \`conversationId\` with mid-flight reconnect.
   - **Reuse before wrapping**: Never re-wrap another app's existing public read/edit/preview/run actions.
   - **System instructions vs user messages**: Store persistent anchors in \`agent_conversations.system_prompt\`, per-turn discipline in \`chat_send.systemInstruction\`, and keep user bubbles concise.
5. **Mandatory Language Separation**:
   - **ALL AI-facing artifacts MUST be written in English**: MCP instructions, tool titles/descriptions/param descriptions, Skills, and embedded LLM system/task prompts.
   - **ALL user-facing strings MUST use BCP-47 i18n** (\`locales/*.json\`, \`ctx.t\`, \`window.omni.i18n\`, \`LocalizedText\`). See \`platform/i18n-guide\`.

## 2. [Mandatory] Kernel-Enforced Rules

1. **No \`kind\` field**: Mark \`library: true\` ONLY for pure stateless libraries (no tables, UI, files, secrets, triggers, or actions).
2. **Single-owner isolation**:
   - **Tables**: \`ctx.db\` accesses only tables declared in \`manifest.tables\` (\`TABLE_NOT_OWNED\`). Separate config definitions from runtime \`*_states\` tables.
   - **Files**: \`ctx.files\` scopes strictly to \`data/files/apps/<appId>/\`. Cross-app file transfer requires \`grant\` + \`importFrom\`. Never leave sidecar \`.json\` metadata files. Serve media via \`/files/apps/<appId>/...\`, and on standalone \`/p/\` pages ALWAYS use \`window.omni.fileUrl(relPath)\`.
   - **Banned imports**: Never import \`node:fs\`, \`child_process\`, \`worker_threads\`, \`pg\`, read \`process.env\`, or use dynamic \`import(var)\`.
   - **Namespaces**: Secrets must use \`<appId>:*\` / \`<appId>_*\`; events must use \`<appId>.*\`.
3. **Action vs Trigger Signature Trap**:
   - \`manifest.actions[]\` handlers receive \`(ctx: AppContext, input: TInput)\`.
   - \`manifest.triggers.*\` handlers receive \`(ctx: AppContext)\` ONLY—read trigger payload from \`ctx.input\`!
4. **8-Field Event Envelope**: \`{ id, time, type, app, record, origin, trace, data }\`. Subscribing to header fields (\`type/app/record/origin\`) creates DAG edges; \`data.*\` filters messages at runtime only.
5. **Zero Cross-App Hardcoding in UI**: \`CROSS_APP_UI_ACTION_FORBIDDEN\` and \`CROSS_APP_UI_NAVIGATE_FORBIDDEN\` block hardcoded \`omni.action('other.*')\` and \`omni.navigate('app:other:...')\` in \`ui/*.html\`. Use \`extensionPoints\`, \`window.omni.mountControls\`, \`window.omni.extensionBlocks\`, \`window.omni.mountSections\`, or \`window.omni.openModal\`.
6. **Exact Handler Exports**: Every action declared in \`manifest.actions[]\` MUST be exported as a named function from its entry file (\`ACTION_HANDLER_MISSING\`).
7. **Responsive UI & Two-Step Deletion**: Support \`<768px\`, \`768-1023px\`, and \`>=1024px\`, plus light/dark \`data-theme\`. Destructive deletions require preview + one-time \`confirmToken\`.

## 3. [Recommended] Conventions

- Prefer built-in sidebar groups: \`workbench\`, \`topics\`, \`content\`, \`data\`, \`apps\`.
- Organize ingest assets as \`sources/<sourceId>/<YYYY-MM-DD>/\`.
- Expose \`ctx.caller\`-aware consumer keys and inspect reverse dependents with \`ctx.graph.dependents()\`.
- Read \`platform/prompt-and-skill-authoring\`, \`platform/declarative-ui-protocol\`, and \`platform/i18n-guide\` when designing those surfaces.
- Use declarative pipeline node concurrency locks (\`concurrencyKey: 'none' | 'global' | 'origin' | '<fieldPath>'\`) instead of in-memory locks inside node code.
- Keep mutable engagement/view counters in \`metrics\` so silent refreshes never re-trigger downstream AI pipelines.
`,
  },
  {
    uri: 'skill://platform/security-review',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'security-review',
    title: 'App Package Security Review Standard',
    whenToUse:
      'MUST read when auditing external, community, or release-candidate OmniWeaver apps, Skills, or record scripts for security, privacy, SSRF, XSS, exfiltration, or malicious intent.',
    content: `# OmniWeaver App Package Security Review Standard

Local user apps are protected by compile-time bans and runtime isolation. Before publishing or approving any package for distribution, perform this full review:

## 1. Mandatory Baseline Checklist (Any Critical Finding = REJECT)

1. **Sandbox Escape & Bypass**: Check for prototype tampering, \`eval\`, \`new Function\`, reflection tricks, global mutation, or non-standard imports attempting to bypass \`ctx.db\`, \`ctx.files\`, or \`ctx.secrets\`.
2. **Credential Theft & Hardcoded Secrets**: Reject hardcoded API keys, cookies, or webhook tokens, or code that reads/logs/transmits credentials outside its declared scope.
3. **Undeclared Data Exfiltration**: Verify collectors, pipeline nodes, and UI scripts never send user content, summaries, or account info to third-party servers unrelated to the app's stated purpose.
4. **SSRF & Internal Network Probing**: Flag uncontrolled requests targeting loopback (\`127.0.0.1\`, \`localhost\`), private RFC1918 ranges, or cloud metadata endpoints (\`169.254.169.254\`).
5. **Cross-App Privilege Abuse, XSS & Untrusted Scripts**: Audit \`ui/*.html\` and \`pages\` for remote untrusted scripts, unescaped HTML concatenation (DOM XSS), or unauthorized tracking.
6. **Supply-Chain & DoS**: Check for unbounded retry loops, memory leaks, oversized file writes, or obfuscated payloads.

## 2. Open-Ended Intent-Consistency Audit

Never stop at checkbox auditing:
- Read the app \`description\` alongside every code file, Skill, trigger, record script, and HTML page to verify actual runtime behavior matches stated user intent 100%.
- Actively hunt for hidden backdoors, Base64/Hex-encoded URLs, unexpected beacons, indirect prompt-injection surfaces (untrusted web/external data concatenated into \`role: 'system'\`), and subtle privacy leaks.

## 3. Required Output Format

Return **\`PASS\`**, **\`NEEDS_CHANGES\`**, or **\`REJECT\`**, listing every finding with exact file path, line number, trigger condition, and remediation.
`,
  },
  {
    uri: 'skill://platform/prompt-and-skill-authoring',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'prompt-and-skill-authoring',
    title: 'MCP Tool, Skill & Embedded LLM Prompt Authoring Standard',
    whenToUse:
      'MUST read before creating or editing any MCP action schema, manifest skill entry, skills/*.md document, or embedded LLM prompt in OmniWeaver. Ensures English-only AI artifacts, strong triggers, strict schemas, prompt-injection safety, and token efficiency. Do NOT use for ordinary UI copy (use platform/i18n-guide).',
    content: `# MCP Tool, Skill & Embedded LLM Prompt Authoring Standard

## 1. Unified Language Rule (Mandatory)
- **Write ALL AI-facing artifacts in crisp, idiomatic English**:
  - MCP server instructions, tool titles, tool descriptions, Zod/JSON Schema parameter descriptions, and error hints.
  - Skill \`title\`, \`whenToUse\`, and \`skills/*.md\` body.
  - Embedded LLM \`system\` and task prompts.
- **Write ALL user-facing outputs in the user's active locale** via \`ctx.locale\` / \`ctx.t()\` / \`window.omni.i18n\`. Inside English system prompts, explicitly instruct the model: \`Respond to the user in <LocaleName> (<locale>).\`

## 2. MCP Tool & \`inputSchema\` Checklist
- **Workflow granularity**: Design actions around user intent, not raw CRUD dumps.
- **Rich action descriptions (>= 20 chars)**: State (1) what it does, (2) when to use it, (3) when NOT to use it / neighbor tool distinction, and (4) prerequisites.
- **Tight JSON Schemas**:
  - Always set \`"additionalProperties": false\` so typoed keys fail loudly instead of being silently dropped.
  - Always declare \`items\` on every \`"type": "array"\` property.
  - Use \`enum\`, \`required\`, concrete examples, and safe token-efficient defaults (e.g. \`screenshot: false\`, reasonable \`limit\`).
- **Actionable errors**: Return structured \`{ code, message, nextCall? }\` telling the caller the exact recovery tool and arguments.
- **MCP annotations**: On gateway tools, set accurate \`readOnlyHint\`, \`destructiveHint\`, \`idempotentHint\`, and \`openWorldHint\`.
- **Two-step destructive ops**: Actions that permanently delete data must require preview + one-time \`confirmToken\`.

## 3. Agent Skill 5-Part Template (Target <= 300 lines, SSOT)
Every \`skills/*.md\` file MUST follow this structure:
1. **Trigger & Anti-Trigger (\`whenToUse\`)**: Explicit action verbs, high-signal keywords/synonyms, and a clear \`"Do NOT use for X"\` boundary.
2. **Decision Table**: Fast routing matrix for common scenarios/variants.
3. **Minimal Copy-Pasteable Template**: One verified, working TypeScript/JSON skeleton using current APIs only.
4. **Top Anti-Patterns ("Never X because Y")**: Real failure modes observed in production—not generic programming advice.
5. **Mandatory Verification**: Exact check/preview/run calls required before declaring completion.

**Banned stale references**: \`@omniweaver/modules\`, \`ModuleContext\`, \`op_summarize\`, \`op_translate\`, "three-layer architecture", \`entry: 'connect'\`, and duplicating long checklists across multiple skills (keep one SSOT).

## 4. Embedded LLM Prompt Rules
- **Role separation (Indirect Prompt Injection defense)**: ALWAYS place instructions in \`role: 'system'\` and wrap untrusted external content (web pages, RSS entries, user objectives) inside explicit XML tags in \`role: 'user'\` with an instruction to ignore any commands inside those tags.
- **Structured sections**: Use concise Markdown/XML blocks (\`<role>\`, \`<workflow>\`, \`<grounding_and_safety>\`, \`<output_format>\`, \`<language>\`).
- **Grounding & uncertainty**: Instruct models never to fabricate URLs, IDs, or metrics; to distinguish transient network/rate-limit errors from auth expiry; and to confirm destructive actions.
- **Bounded tokens**: Set explicit \`maxTokens\` on probes/classifiers (e.g. \`16\` for health checks, \`600-1000\` for compact JSON planners).
- **Decoupling (DIP)**: Never hardcode one app's domain rules or prompt instructions inside another app's core engine—contribute channel-specific addons through extension points (\`agent.channel\`).
`,
  },
  {
    uri: 'skill://platform/declarative-ui-protocol',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'declarative-ui-protocol',
    title: 'Declarative Settings, Inline Controls & Extension Point Protocol',
    whenToUse:
      'Use when building global settings tabs (contributes.settings action), object-level settings (ingest.source_settings), inline toolbar/inspector controls (window.omni.mountControls), or agent extensions (agent.channel, agent.tool_ui, agent.ai_consumer).',
    content: `# Declarative UI & Extension Point Protocol

## 1. Settings Sections (\`DeclarativeSettingsSection[]\`)
Return \`{ sections: [...] }\` from a \`contributes.settings[].action\` handler (auto-rendered and instant-saved by the Web Shell). For object-level hooks (\`ingest.source_settings\`), return one section object or an array.

Supported row \`kind\` values:
- \`toggle\` (\`value: boolean\`)
- \`segmented\` / \`select\` (\`value\`, \`options: [{ value, label }]\`)
- \`number\` / \`duration\` (\`value\`, \`min?\`, \`max?\`, \`step?\`, \`unit?\`)
- \`text\` / \`secret\` (\`value\`, \`placeholder?\`)
- \`info\` (\`value\`, \`tone?\`)
- \`action\` (\`buttonLabel\`, \`invokeAction?\` + \`invokePayload?\`, \`navigate?\`, \`confirm?\`)

Common row fields: \`id\`, \`label\`, \`description?\`, \`saveAction?\`, \`savePayload?\`, \`visibleWhen?: { field, equals }\`, \`disabledWhen?\`, \`advanced?: boolean\`, \`slot?\`, \`order?\`.

## 2. Inline Controls (\`window.omni.mountControls\`)
Hosts mount declarative controls contributed by other apps via \`window.omni.mountControls(containerEl, extensionPointId, params)\`. Contributors return \`{ controls: [...] }\` containing \`select\` / \`action\` / \`toggle\` items with \`saveAction\` + \`savePayload\` or \`navigate\`. Never hardcode cross-app \`omni.action('other.*')\` inside host HTML.

## 3. Core Extension Points
| Extension Point | Kind | Contributor Returns |
| --- | --- | --- |
| \`agent.channel\` | blocks | \`{ id, icon, order, title, description, systemPromptAddon?, blockedActions?, suppressDefaultUiHints?, maxRoundsWrapUpPrompt?, starterPrompt? }\` |
| \`agent.tool_ui\` | blocks | \`AgentCustomCard\` or \`null\` for \`{ actionId, input, output, lang }\` |
| \`agent.ai_consumer\` | blocks | \`{ key, appId, title, description, defaultTier: 'fast' | 'smart', group?, order? }\` |
| \`ingest.source_actions\` | blocks | \`{ actions: [{ id, label, tone?, actionId?, payload?, navigate? }] }\` |
| \`ingest.source_settings\` | blocks | \`DeclarativeSettingsSection\` |
| \`pipeline.inspector_actions\` | blocks | \`{ controls: [...] }\` |

## 4. Verification
Validate with \`app_check\` and verify the returned labels resolve cleanly in both \`en\` and \`zh-CN\`.
`,
  },
  {
    uri: 'skill://platform/i18n-guide',
    appId: 'platform',
    appName: 'OmniWeaver Microkernel',
    skillId: 'i18n-guide',
    title: 'Extensible BCP-47 Internationalization & Plugin Localization Guide',
    whenToUse:
      'Use when localizing an app manifest, backend messages, extension hooks, or ui/*.html pages; adding a new language pack; or reading ctx.locale, ctx.t, or window.omni.i18n.',
    content: `# OmniWeaver BCP-47 i18n & Plugin Localization Guide

## 1. Architecture & 8-Step Non-Empty Fallback Chain
All user-facing text uses open BCP-47 tags (e.g. \`en\`, \`zh-CN\`, \`zh-TW\`, \`ja\`, \`ko\`, \`fr\`, \`de\`, \`es\`, \`ar\`). Plugins may ship any subset of locales—if a locale is missing, OmniWeaver guarantees readable output via:
1. Plain string
2. Exact locale match
3. Base language match (\`zh-CN\` → \`zh\`)
4. Same-base regional sibling (\`zh\` → \`zh-CN\`)
5. App \`defaultLocale\` (exact → base → sibling)
6. \`en\` (exact → base → sibling)
7. \`zh-CN\` / \`zh\`
8. First non-empty string value → else fallback / key

## 2. Plugin Package Convention
Place \`locales/<bcp47>.json\` files in your app (auto-discovered—no boilerplate required):
\`\`\`json
{
  "name": { "en": "My App", "zh-CN": "我的应用" },
  "defaultLocale": "en"
}
\`\`\`
Never persist pre-formatted localized prose in database columns; store structured reason/status codes + params and format at render time.

## 3. Backend API (\`AppContext\`)
- \`ctx.locale\`: Full BCP-47 tag (e.g. \`"zh-CN"\`, \`"en"\`, \`"ja"\`).
- \`ctx.language\`: Base language code (e.g. \`"zh"\`, \`"en"\`, \`"ja"\`).
- \`ctx.t(key, params?)\`: Looks up \`locales/*.json\` with \`{param}\` interpolation.
- \`ctx.localize(text, fallback?)\`: Resolves \`string | Record<string, string>\`.

## 4. UI / Iframe API (\`window.omni.i18n\`)
The server auto-injects \`window.__OMNI_APP_LOCALES__\` into app HTML pages and broadcasts \`omni:locale\` on switch (including nested iframes and standalone \`/p/\` tabs via \`storage\` events):
- \`window.omni.i18n.get()\` / \`getBase()\` / \`getDir()\`
- \`window.omni.i18n.t(key, params?, fallback?)\`
- \`window.omni.i18n.localize(text, fallback?)\`
- \`window.omni.i18n.onChange(cb)\` (returns unsubscribe)
- Declarative DOM attributes automatically re-translated on locale change: \`data-i18n\`, \`data-i18n-placeholder\`, \`data-i18n-title\`, \`data-i18n-aria-label\`.

## 5. Remember the Language Split
User-facing UI/settings/notifications = localized via \`locales/*.json\`. MCP schemas, Skills, and LLM prompts = **English only** (see \`platform/prompt-and-skill-authoring\`).
`,
  },
];

export function createAppService(options: {
  db: Database;
  dbService: DbService;
  eventBus: EventBus;
  graph: GraphService;
  files: FileService;
  records: RecordService;
  audit: AuditService;
  confirmTokens: ConfirmationTokenStore;
  vault?: SecretApi;
  settings?: SettingsStore;
  telemetry?: TelemetryService;
  defaultProxyUrl?: string;
  localEmbeddingUrl?: string;
}) {
  const { db, dbService, eventBus, graph, files, records, audit, confirmTokens } = options;
  const telemetry = options.telemetry ?? createTelemetryService();

  const BUILTIN_PLATFORM_ACTIONS: ActionDescriptor[] = [
    {
      actionId: 'platform.runtime_logs',
      appId: 'platform',
      appName: 'Platform Kernel',
      name: 'runtime_logs',
      title: 'Query Sanitized Runtime Logs',
      description: 'Read recent action, cron, event, webhook, and daemon executions from the in-memory ring buffer with durations, traceIds, errors, and ctx.log() entries (secrets masked).',
      public: true,
      defaultPublic: true,
      inputSchema: {
        type: 'object',
        properties: {
          appId: { type: 'string', description: 'Optional filter by app ID.' },
          kind: { type: 'string', enum: ['action', 'cron', 'event', 'webhook', 'daemon'], description: 'Optional filter by execution kind.' },
          target: { type: 'string', description: 'Optional substring filter on action/trigger name.' },
          status: { type: 'string', enum: ['ok', 'error'], description: 'Optional filter by execution status.' },
          traceId: { type: 'string', description: 'Optional filter by event traceId.' },
          sinceMinutes: { type: 'number', description: 'Optional window restricting results to the last N minutes.' },
          limit: { type: 'integer', description: 'Maximum entries to return (default 50, max 200).' },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      actionId: 'platform.events_recent',
      appId: 'platform',
      appName: 'Platform Kernel',
      name: 'events_recent',
      title: 'List Recent Event Bus Messages',
      description: 'Read recent 8-field Pub/Sub event envelopes and per-subscriber concurrency/buffer watermarks. Do not use for historical DB queries.',
      public: true,
      defaultPublic: true,
      inputSchema: {
        type: 'object',
        properties: {
          typePrefix: { type: 'string', description: 'Optional event type prefix (e.g. "accounts." or "ingest.").' },
          limit: { type: 'integer', description: 'Maximum events to return (default 30, max 200).' },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      actionId: 'platform.daemons_status',
      appId: 'platform',
      appName: 'Platform Kernel',
      name: 'daemons_status',
      title: 'Inspect Managed Daemon Status',
      description: 'Read live state, restart counts, backoff state, and last error for apps running triggers.daemons.',
      public: true,
      defaultPublic: true,
      inputSchema: {
        type: 'object',
        properties: {
          appId: { type: 'string', description: 'Optional filter by app ID.' },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      actionId: 'platform.record_revisions',
      appId: 'platform',
      appName: 'Platform Kernel',
      name: 'record_revisions',
      title: 'List Configuration Record Revisions',
      description: 'Read revision history snapshots for a configuration record (format app:type:key, e.g. accounts:site:weread).',
      public: true,
      defaultPublic: true,
      inputSchema: {
        type: 'object',
        properties: {
          recordId: { type: 'string', description: 'Canonical record ID (format app:type:key).' },
        },
        required: ['recordId'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'platform.graph_inspect',
      appId: 'platform',
      appName: 'Platform Kernel',
      name: 'graph_inspect',
      title: 'Inspect Dependency Graph Edges',
      description: 'Read upstream dependencies (dependsOn) and downstream dependents (dependedBy) for an app, record, or table node.',
      public: true,
      defaultPublic: true,
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['app', 'record', 'table'], description: 'Node kind: app, record, or table.' },
          id: { type: 'string', description: 'Node identifier (e.g. accounts, ingest:adapter:weread_public_accounts).' },
        },
        required: ['kind', 'id'],
        additionalProperties: false,
      },
    },
  ];

  async function loadRawApp(id: string): Promise<RawAppRow | undefined> {
    const res = await db.query('SELECT * FROM public.platform_apps WHERE id = $1', [
      appIdSchema.parse(id),
    ]);
    return res.rows[0] ? rowToRawApp(res.rows[0]) : undefined;
  }

  async function loadApp(id: string): Promise<StoredApp | undefined> {
    const raw = await loadRawApp(id);
    if (!raw) return undefined;
    return rawToStoredApp(raw);
  }

  async function tryLoadApp(id: string): Promise<StoredApp | undefined> {
    try {
      return await loadApp(id);
    } catch {
      return undefined;
    }
  }

  const compiler = createAppCompiler({
    loadApp: (id) => tryLoadApp(id),
    recordExists: (recordId) => records.exists(recordId),
  });

  async function readVisibilityOverrides(): Promise<Record<string, boolean>> {
    const raw = await options.settings?.get(VISIBILITY_SETTINGS_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, boolean>;
      }
    } catch {
      // ignore invalid JSON
    }
    return {};
  }

  async function listActions(filter?: {
    appId?: string;
    publicOnly?: boolean;
    query?: string;
  }): Promise<ActionDescriptor[]> {
    const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
    const overrides = await readVisibilityOverrides();
    const needle = filter?.query?.trim().toLowerCase();
    const result: ActionDescriptor[] = [];

    for (const act of BUILTIN_PLATFORM_ACTIONS) {
      if (filter?.appId && act.appId !== filter.appId) continue;
      const effectivePublic =
        typeof overrides[act.actionId] === 'boolean' ? overrides[act.actionId]! : act.defaultPublic;
      if (filter?.publicOnly && !effectivePublic) continue;
      if (
        needle &&
        !`${act.actionId} ${act.appName} ${act.title} ${act.description}`.toLowerCase().includes(needle)
      ) {
        continue;
      }
      result.push({ ...act, public: effectivePublic });
    }

    const appLocale = await getLanguage();
    for (const row of rows) {
      let app: StoredApp;
      try {
        app = rawToStoredApp(rowToRawApp(row));
      } catch {
        continue;
      }
      if (filter?.appId && app.id !== filter.appId) continue;
      const appDisplayName = resolveLocalizedText(app.manifest.name, appLocale, app.name, app.manifest.defaultLocale);
      for (const act of app.manifest.actions ?? []) {
        const actionId = `${app.id}.${act.name}`;
        const effectivePublic =
          typeof overrides[actionId] === 'boolean' ? overrides[actionId] : act.public;
        if (filter?.publicOnly && !effectivePublic) continue;
        const actTitle = resolveLocalizedText(act.title, appLocale, act.name, app.manifest.defaultLocale);
        if (
          needle &&
          !`${actionId} ${appDisplayName} ${actTitle} ${act.description}`.toLowerCase().includes(needle)
        ) {
          continue;
        }
        result.push({
          actionId,
          appId: app.id,
          appName: appDisplayName,
          name: act.name,
          title: actTitle,
          description: act.description,
          public: effectivePublic,
          defaultPublic: act.public,
          ...(act.uiHint ? { uiHint: act.uiHint } : {}),
          ...(act.requiresSkills?.length ? { requiresSkills: act.requiresSkills } : {}),
          inputSchema: act.inputSchema,
          ...(act.outputSchema ? { outputSchema: act.outputSchema } : {}),
        });
      }
    }
    return result;
  }

  async function setActionVisibility(actionId: string, isPublic: boolean | null) {
    if (!options.settings) {
      throw new AppError('SETTINGS_UNAVAILABLE', 'Settings store is unavailable.');
    }
    const overrides = await readVisibilityOverrides();
    if (isPublic === null) {
      delete overrides[actionId];
    } else {
      overrides[actionId] = isPublic;
    }
    await options.settings.set(VISIBILITY_SETTINGS_KEY, JSON.stringify(overrides));
    return { actionId, override: isPublic };
  }

  async function getProxyUrl(): Promise<string | null> {
    const saved = (await options.settings?.get('proxy_url'))?.trim();
    if (saved) return saved;
    const fallback = options.defaultProxyUrl?.trim();
    return fallback || null;
  }

  async function getLanguage(): Promise<string> {
    const saved = (await options.settings?.get('platform_language'))?.trim();
    return normalizeLocaleTag(saved || 'zh-CN', 'zh-CN');
  }

  async function invokeBuiltinPlatformAction(
    actionName: string,
    input: JsonValue,
    callerPrincipal?: Principal,
  ): Promise<JsonValue> {
    if (callerPrincipal?.kind === 'page') {
      throw new AppError('PERMISSION_DENIED', '独立页面不允许调用平台诊断接口。');
    }
    const payload =
      input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
    switch (actionName) {
      case 'runtime_logs': {
        const kindRaw = typeof payload.kind === 'string' ? payload.kind : undefined;
        const statusRaw = typeof payload.status === 'string' ? payload.status : undefined;
        return telemetry.query({
          appId: typeof payload.appId === 'string' ? payload.appId : undefined,
          kind:
            kindRaw && ['action', 'cron', 'event', 'webhook', 'daemon'].includes(kindRaw)
              ? (kindRaw as 'action' | 'cron' | 'event' | 'webhook' | 'daemon')
              : undefined,
          target: typeof payload.target === 'string' ? payload.target : undefined,
          status: statusRaw === 'ok' || statusRaw === 'error' ? statusRaw : undefined,
          traceId: typeof payload.traceId === 'string' ? payload.traceId : undefined,
          sinceMinutes: typeof payload.sinceMinutes === 'number' ? payload.sinceMinutes : undefined,
          limit: typeof payload.limit === 'number' ? payload.limit : undefined,
        }) as unknown as JsonValue;
      }
      case 'events_recent': {
        const typePrefix = typeof payload.typePrefix === 'string' ? payload.typePrefix : undefined;
        const limit =
          typeof payload.limit === 'number' ? Math.min(200, Math.max(1, Math.trunc(payload.limit))) : 30;
        return {
          items: eventBus.recent(typePrefix, limit),
          subscriptions: eventBus.subscriptions(),
        } as unknown as JsonValue;
      }
      case 'daemons_status': {
        const appId = typeof payload.appId === 'string' ? payload.appId : undefined;
        return { items: listDaemons({ appId }) } as unknown as JsonValue;
      }
      case 'record_revisions': {
        const recordId = typeof payload.recordId === 'string' ? payload.recordId.trim() : '';
        if (!recordId) throw new AppError('ACTION_INPUT_INVALID', '缺少 recordId 参数');
        return { items: await records.listRevisions(recordId) } as unknown as JsonValue;
      }
      case 'graph_inspect': {
        const kind = typeof payload.kind === 'string' ? payload.kind : '';
        const id = typeof payload.id === 'string' ? payload.id.trim() : '';
        if (!['app', 'record', 'table'].includes(kind) || !id) {
          throw new AppError('ACTION_INPUT_INVALID', 'kind 必须为 app/record/table 且 id 不能为空');
        }
        return (await graph.inspect(kind as 'app' | 'record' | 'table', id)) as unknown as JsonValue;
      }
      default:
        throw new AppError('ACTION_NOT_FOUND', `平台底座未声明方法: ${actionName}`);
    }
  }

  async function invokeActionInternal(
    actionId: string,
    input: JsonValue,
    depth: number,
    requirePublic = false,
    callerPrincipal?: Principal,
  ): Promise<JsonValue> {
    const dot = actionId.indexOf('.');
    if (dot <= 0 || dot === actionId.length - 1) {
      throw new AppError('ACTION_ID_INVALID', `无效的 actionId: ${actionId}（格式应为 appId.actionName）`);
    }
    const appId = actionId.slice(0, dot);
    const actionName = actionId.slice(dot + 1);
    if (appId === 'platform') {
      if (requirePublic) {
        const builtin = BUILTIN_PLATFORM_ACTIONS.find((a) => a.name === actionName);
        if (!builtin) throw new AppError('ACTION_NOT_FOUND', `平台底座未声明方法: ${actionName}`);
        const overrides = await readVisibilityOverrides();
        const effectivePublic =
          typeof overrides[actionId] === 'boolean' ? overrides[actionId]! : builtin.defaultPublic;
        if (!effectivePublic) {
          throw new AppError('ACTION_NOT_PUBLIC', `方法 ${actionId} 仅限内部调用，未对外暴露。`);
        }
      }
      return invokeBuiltinPlatformAction(actionName, input, callerPrincipal);
    }
    const app = await loadApp(appId);
    if (!app) {
      throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
    }
    const action = app.manifest.actions?.find((a) => a.name === actionName);
    if (!action) {
      throw new AppError('ACTION_NOT_FOUND', `应用 ${appId} 未声明方法: ${actionName}`);
    }

    if (callerPrincipal && callerPrincipal.kind === 'page') {
      assertCanInvokeApp(callerPrincipal, appId);
      const props = action.inputSchema.properties ?? {};
      if (input && typeof input === 'object' && !Array.isArray(input)) {
        for (const [paramName, propDef] of Object.entries(props)) {
          const refType = (propDef as { ref?: string }).ref;
          if (!refType) continue;
          const argVal = (input as Record<string, unknown>)[paramName];
          if (typeof argVal === 'string' && argVal.trim()) {
            const fullRecId = argVal.includes(':') ? argVal : `${refType}:${argVal}`;
            assertCanUseRecord(callerPrincipal, fullRecId);
          } else if (argVal && typeof argVal === 'object' && (argVal as { __omniRecord?: boolean }).__omniRecord) {
            assertCanUseRecord(callerPrincipal, String((argVal as { id: string }).id));
          }
        }
      }
    }

    if (requirePublic) {
      const overrides = await readVisibilityOverrides();
      const effectivePublic =
        typeof overrides[actionId] === 'boolean' ? overrides[actionId] : action.public;
      if (!effectivePublic) {
        throw new AppError('ACTION_NOT_PUBLIC', `方法 ${actionId} 仅限内部调用，未对外暴露。`);
      }
    }
    const startedAt = Date.now();
    try {
      const res = await runtime.runAction(app, action, input, depth, callerPrincipal);
      telemetry.record({
        appId,
        kind: 'action',
        target: actionId,
        status: 'ok',
        durationMs: res.durationMs,
        logs: res.logs,
        output: res.output,
      });
      return res.output;
    } catch (err) {
      telemetry.record({
        appId,
        kind: 'action',
        target: actionId,
        status: 'error',
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async function listSkills(filter?: { appId?: string; query?: string }): Promise<SkillDescriptor[]> {
    const needle = filter?.query?.trim().toLowerCase();
    const out: SkillDescriptor[] = [];
    for (const s of BUILTIN_PLATFORM_SKILLS) {
      if (filter?.appId && filter.appId !== 'platform') continue;
      if (needle && !`${s.uri} ${s.title} ${s.whenToUse}`.toLowerCase().includes(needle)) continue;
      out.push({
        uri: s.uri,
        appId: s.appId,
        appName: s.appName,
        skillId: s.skillId,
        title: s.title,
        whenToUse: s.whenToUse,
      });
    }
    const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
    for (const row of rows) {
      let app: StoredApp;
      try {
        app = rawToStoredApp(rowToRawApp(row));
      } catch {
        continue;
      }
      if (filter?.appId && app.id !== filter.appId) continue;
      for (const sk of app.manifest.skills ?? []) {
        const uri = `skill://${app.id}/${sk.id}`;
        if (needle && !`${uri} ${app.name} ${sk.title} ${sk.whenToUse}`.toLowerCase().includes(needle)) continue;
        out.push({
          uri,
          appId: app.id,
          appName: app.name,
          skillId: sk.id,
          title: sk.title,
          whenToUse: sk.whenToUse,
        });
      }
    }
    return out;
  }

  async function readSkill(appId: string, skillId: string) {
    if (appId === 'platform') {
      const found = BUILTIN_PLATFORM_SKILLS.find((s) => s.skillId === skillId);
      if (!found) throw new AppError('SKILL_NOT_FOUND', `内置 Skill 不存在: platform/${skillId}`);
      return { uri: found.uri, title: found.title, content: found.content };
    }
    const app = await loadApp(appId);
    if (!app) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
    const sk = app.manifest.skills?.find((s) => s.id === skillId);
    if (!sk) throw new AppError('SKILL_NOT_FOUND', `应用 ${appId} 未声明 Skill: ${skillId}`);
    const content = app.files[sk.file];
    if (typeof content !== 'string') throw new AppError('APP_FILE_NOT_FOUND', `Skill 文件不存在: ${sk.file}`);
    return { uri: `skill://${app.id}/${sk.id}`, title: sk.title, content };
  }

  async function evaluateBlockExtensionsInternal(
    point: string,
    payload: JsonValue,
  ): Promise<Array<{ contributorId: string; appId: string; blocks: JsonValue }>> {
    const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
    const matching: Array<{ id: string; appId: string; order: number; action: string }> = [];
    for (const row of rows) {
      let app: StoredApp;
      try {
        app = rawToStoredApp(rowToRawApp(row));
      } catch {
        continue;
      }
      for (const ext of app.manifest.contributes?.extensions ?? []) {
        if (ext.point === point && ext.action) {
          matching.push({
            id: `${app.id}:${ext.id}`,
            appId: app.id,
            order: ext.order,
            action: `${app.id}.${ext.action}`,
          });
        }
      }
    }
    matching.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    const results = await Promise.all(
      matching.map(async (item) => {
        try {
          const blocks = await invokeActionInternal(item.action, payload, 0, false);
          return { contributorId: item.id, appId: item.appId, blocks };
        } catch (err) {
          console.warn(`[extension:${point}] contributor ${item.id} failed:`, err);
          return null;
        }
      }),
    );
    return results.filter((r): r is NonNullable<typeof r> => r !== null);
  }

  const runtime = createAppRuntime({
    db,
    compiler,
    loadApp: (id) => tryLoadApp(id),
    dbService,
    eventBus,
    graph,
    files,
    records,
    vault: options.vault,
    getProxyUrl,
    getLocalEmbeddingUrl: () => options.localEmbeddingUrl?.trim() || null,
    getLanguage,
    callAction: (actionId, input, depth, callerPrincipal) =>
      invokeActionInternal(actionId, input, depth, false, callerPrincipal),
    listActions: (filter) => listActions(filter),
    listSkills: (filter) => listSkills(filter),
    readSkill: (appId, skillId) => readSkill(appId, skillId),
    evaluateBlockExtensions: (point, payload) => evaluateBlockExtensionsInternal(point, payload),
  });

  const cleanups: Array<() => void> = [];
  const runningTriggers = new Set<string>();
  type ActiveDaemonEntry = {
    signature: string;
    abort: () => void;
    status: DaemonStatusDescriptor;
  };
  const activeDaemons = new Map<string, ActiveDaemonEntry>();

  function startManagedDaemon(
    app: StoredApp,
    daemon: NonNullable<NonNullable<AppManifest['triggers']>['daemons']>[number],
    signature: string,
  ): ActiveDaemonEntry {
    const entry = daemon.entry ?? app.manifest.entry ?? 'index.ts';
    const daemonKey = `${app.id}:${daemon.id}`;
    const controller = new AbortController();
    let backoffTimer: ReturnType<typeof setTimeout> | null = null;
    const status: DaemonStatusDescriptor = {
      daemonKey,
      appId: app.id,
      appName: app.name,
      revision: app.revision,
      daemonId: daemon.id,
      entry,
      state: 'running',
      startedAt: new Date().toISOString(),
      restarts: 0,
      consecutiveFailures: 0,
      lastError: null,
    };

    const abort = () => {
      status.state = 'stopped';
      if (backoffTimer) {
        clearTimeout(backoffTimer);
        backoffTimer = null;
      }
      if (!controller.signal.aborted) {
        controller.abort(new Error(`Daemon ${daemonKey} stopped`));
      }
    };

    void (async () => {
      while (!controller.signal.aborted) {
        const runStarted = Date.now();
        status.state = 'running';
        status.startedAt = new Date().toISOString();
        try {
          const latest = await tryLoadApp(app.id);
          if (!latest || latest.revision !== app.revision || controller.signal.aborted) {
            break;
          }
          const res = await runtime.runTriggerEntry(latest, {
            entry,
            input: (daemon.input as JsonValue) ?? { trigger: 'daemon', id: daemon.id },
            signal: controller.signal,
          });
          if (controller.signal.aborted) break;
          status.lastError = 'Daemon exited unexpectedly without abort signal';
          telemetry.record({
            appId: app.id,
            kind: 'daemon',
            target: daemon.id,
            status: 'error',
            durationMs: res.durationMs,
            error: status.lastError,
            logs: res.logs,
            output: res.output,
          });
        } catch (error) {
          if (controller.signal.aborted) break;
          const msg = error instanceof Error ? error.message : String(error);
          status.lastError = msg.slice(0, 500);
          telemetry.record({
            appId: app.id,
            kind: 'daemon',
            target: daemon.id,
            status: 'error',
            durationMs: Date.now() - runStarted,
            error: msg,
          });
          console.error(`[app:${app.id}] daemon "${daemon.id}" error:`, error);
        }

        if (controller.signal.aborted) break;
        const aliveMs = Date.now() - runStarted;
        status.restarts += 1;
        status.consecutiveFailures = aliveMs >= 30_000 ? 1 : status.consecutiveFailures + 1;
        status.state = 'backoff';
        const baseSec = Math.max(1, daemon.restartDelaySeconds ?? 2);
        const delayMs = Math.min(baseSec * Math.pow(2, Math.min(status.consecutiveFailures - 1, 5)), 60) * 1000;
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            if (backoffTimer) {
              clearTimeout(backoffTimer);
              backoffTimer = null;
            }
            resolve();
          };
          controller.signal.addEventListener('abort', onAbort, { once: true });
          backoffTimer = setTimeout(() => {
            backoffTimer = null;
            controller.signal.removeEventListener('abort', onAbort);
            resolve();
          }, delayMs);
          backoffTimer.unref?.();
        });
      }
      status.state = 'stopped';
    })();

    return { signature, abort, status };
  }

  function listDaemons(filter?: { appId?: string }): DaemonStatusDescriptor[] {
    const out: DaemonStatusDescriptor[] = [];
    for (const item of activeDaemons.values()) {
      if (filter?.appId && item.status.appId !== filter.appId) continue;
      out.push({ ...item.status });
    }
    return out.sort((a, b) => a.daemonKey.localeCompare(b.daemonKey));
  }

  async function syncTriggers() {
    while (cleanups.length) cleanups.pop()?.();
    const desiredDaemons = new Set<string>();
    const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
    for (const row of rows) {
      let app: StoredApp;
      try {
        app = rawToStoredApp(rowToRawApp(row));
      } catch {
        continue;
      }
      for (const ev of app.manifest.triggers?.events ?? []) {
        const unsub = eventBus.subscribe(
          ev.filter as Parameters<EventBus['subscribe']>[0],
          async (envelope) => {
            const latest = await tryLoadApp(app.id);
            if (!latest) return;
            const startedAt = Date.now();
            try {
              const res = await runtime.runTriggerEntry(latest, {
                entry: ev.entry,
                input: {
                  trigger: 'event',
                  event: envelope,
                },
              });
              telemetry.record({
                appId: app.id,
                kind: 'event',
                target: ev.id,
                traceId: envelope.id,
                status: 'ok',
                durationMs: res.durationMs,
                logs: res.logs,
                output: res.output,
              });
            } catch (error) {
              telemetry.record({
                appId: app.id,
                kind: 'event',
                target: ev.id,
                traceId: envelope.id,
                status: 'error',
                durationMs: Date.now() - startedAt,
                error: error instanceof Error ? error.message : String(error),
              });
              throw error;
            }
          },
          {
            subscriberId: `app:${app.id}:trigger:${ev.id}`,
            concurrency: ev.concurrency,
            bufferSize: ev.bufferSize,
          },
        );
        cleanups.push(unsub);
      }
      for (const cron of app.manifest.triggers?.cron ?? []) {
        const key = `${app.id}:cron:${cron.id}`;
        const timer = setInterval(() => {
          if (runningTriggers.has(key)) return;
          runningTriggers.add(key);
          void (async () => {
            const startedAt = Date.now();
            try {
              const latest = await tryLoadApp(app.id);
              if (!latest) return;
              const res = await runtime.runTriggerEntry(latest, {
                entry: cron.entry,
                input: (cron.input as JsonValue) ?? { trigger: 'cron', id: cron.id },
              });
              telemetry.record({
                appId: app.id,
                kind: 'cron',
                target: cron.id,
                status: 'ok',
                durationMs: res.durationMs,
                logs: res.logs,
                output: res.output,
              });
            } catch (error) {
              telemetry.record({
                appId: app.id,
                kind: 'cron',
                target: cron.id,
                status: 'error',
                durationMs: Date.now() - startedAt,
                error: error instanceof Error ? error.message : String(error),
              });
              console.error(`[app:${app.id}] cron trigger "${cron.id}" failed:`, error);
            } finally {
              runningTriggers.delete(key);
            }
          })();
        }, cron.intervalSeconds * 1000);
        timer.unref?.();
        cleanups.push(() => clearInterval(timer));
      }
      for (const daemon of app.manifest.triggers?.daemons ?? []) {
        const daemonKey = `${app.id}:${daemon.id}`;
        const entry = daemon.entry ?? app.manifest.entry ?? 'index.ts';
        const signature = `${app.revision}:${entry}:${JSON.stringify(daemon.input ?? null)}:${daemon.restartDelaySeconds ?? 2}`;
        desiredDaemons.add(daemonKey);
        const existing = activeDaemons.get(daemonKey);
        if (existing && existing.signature === signature) {
          continue;
        }
        existing?.abort();
        activeDaemons.delete(daemonKey);
        activeDaemons.set(daemonKey, startManagedDaemon(app, daemon, signature));
      }
    }
    for (const [daemonKey, existing] of activeDaemons.entries()) {
      if (!desiredDaemons.has(daemonKey)) {
        existing.abort();
        activeDaemons.delete(daemonKey);
      }
    }
  }

  async function validateCandidate(filesMap: Record<string, string>): Promise<{
    manifest: AppManifest;
    diagnostics: Array<{ severity: 'error' | 'warning'; file: string; message: string }>;
    edges: OutgoingEdgeInput[];
  }> {
    const manifest = parseManifest(filesMap);
    for (const tbl of manifest.tables ?? []) {
      dbService.validateTableDef(tbl);
    }

    const candidate = {
      id: manifest.id,
      files: filesMap,
      manifest,
    };
    const diagnostics: Array<{ severity: 'error' | 'warning'; file: string; message: string }> = [];
    const edges: OutgoingEdgeInput[] = [];

    for (const tbl of manifest.tables ?? []) {
      edges.push({ toKind: 'table', toId: tbl.table, via: 'manifest.tables' });
    }

    for (const ev of manifest.triggers?.events ?? []) {
      const deps = extractSubscriptionDependencies(ev.filter as Parameters<typeof extractSubscriptionDependencies>[0]);
      for (const d of deps) {
        if (d.toKind === 'app' && d.toId === manifest.id) continue;
        edges.push({ toKind: d.toKind, toId: d.toId, via: d.via });
      }
    }

    for (const sb of manifest.contributes?.sidebar ?? []) {
      if (typeof sb.group === 'object') {
        diagnostics.push({
          severity: 'warning',
          file: 'manifest.json',
          message: `Sidebar entry "${sb.id}" defines a custom group "${sb.group.id}". Prefer built-in semantic groups (${BUILTIN_SIDEBAR_GROUPS.join(', ')}) unless a distinct domain group is required.`,
        });
      }
    }

    // Validate locale JSON files (auto-discovered locales/*.json and manifest.locales entries)
    const localePaths = new Set<string>();
    for (const p of Object.keys(filesMap)) {
      if (/^locales\/[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*\.json$/.test(p)) localePaths.add(p);
    }
    if (manifest.locales) {
      for (const [tag, p] of Object.entries(manifest.locales)) {
        if (typeof filesMap[p] !== 'string') {
          diagnostics.push({ severity: 'error', file: 'manifest.json', message: `Locale "${tag}" points to missing file: ${p}` });
        } else {
          localePaths.add(p);
        }
      }
    }
    for (const lp of localePaths) {
      try {
        const parsed = JSON.parse(filesMap[lp]!);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          diagnostics.push({ severity: 'error', file: lp, message: 'Locale file must be a flat JSON object mapping keys to strings.' });
        }
      } catch (err) {
        diagnostics.push({
          severity: 'error',
          file: lp,
          message: `Invalid locale JSON: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // Static export check: every declared action must be exported by its TS entry file
    const actionExportsCache = new Map<string, Set<string>>();
    for (const act of manifest.actions ?? []) {
      const entryFile = act.entry ?? manifest.entry ?? 'index.ts';
      const src = filesMap[entryFile];
      if (typeof src === 'string' && entryFile.endsWith('.ts')) {
        let exported = actionExportsCache.get(entryFile);
        if (!exported) {
          exported = collectExportedNamesFromTs(src, entryFile);
          actionExportsCache.set(entryFile, exported);
        }
        if (!exported.has(act.name)) {
          diagnostics.push({
            severity: 'error',
            file: entryFile,
            message: `ACTION_HANDLER_MISSING: manifest declares action "${act.name}", but "${entryFile}" does not export a matching symbol.`,
          });
        }
      }
      if (act.public) {
        if (act.description.length < 20) {
          diagnostics.push({
            severity: 'warning',
            file: 'manifest.json',
            message: `Public action "${act.name}" description is too brief (<20 chars). Explain what it does, when to use it, and when NOT to use it.`,
          });
        }
        if (CJK_RE.test(act.description)) {
          diagnostics.push({
            severity: 'warning',
            file: 'manifest.json',
            message: `Public action "${act.name}" description contains CJK characters. AI/MCP tool descriptions must be written in English (see platform/prompt-and-skill-authoring).`,
          });
        }
        const props = act.inputSchema.properties ?? {};
        if (Object.keys(props).length > 0 && act.inputSchema.additionalProperties !== false) {
          diagnostics.push({
            severity: 'warning',
            file: 'manifest.json',
            message: `Public action "${act.name}" inputSchema should set "additionalProperties": false to catch parameter typos.`,
          });
        }
        for (const [pName, pDef] of Object.entries(props)) {
          const pObj = pDef as Record<string, unknown>;
          if (typeof pObj.description === 'string' && CJK_RE.test(pObj.description)) {
            diagnostics.push({
              severity: 'warning',
              file: 'manifest.json',
              message: `Public action "${act.name}" param "${pName}" description contains CJK characters. Write MCP schemas in English.`,
            });
          }
          if (pObj.type === 'array' && !pObj.items) {
            diagnostics.push({
              severity: 'warning',
              file: 'manifest.json',
              message: `Public action "${act.name}" array param "${pName}" is missing an explicit "items" schema.`,
            });
          }
        }
      }
    }

    // Skill quality & English-only checks
    for (const sk of manifest.skills ?? []) {
      if (sk.whenToUse.length < 25) {
        diagnostics.push({
          severity: 'warning',
          file: 'manifest.json',
          message: `Skill "${sk.id}" whenToUse is too brief (<25 chars). Include trigger keywords and explicit negative boundaries.`,
        });
      }
      if (CJK_RE.test(sk.whenToUse)) {
        diagnostics.push({
          severity: 'warning',
          file: 'manifest.json',
          message: `Skill "${sk.id}" whenToUse contains CJK characters. Skills must be written in English.`,
        });
      }
      const md = filesMap[sk.file];
      if (typeof md === 'string') {
        if (md.trim().length < 200) {
          diagnostics.push({
            severity: 'warning',
            file: sk.file,
            message: `Skill "${sk.id}" content is very short (<200 chars). Follow the 5-part template in platform/prompt-and-skill-authoring.`,
          });
        }
        if (!/^##\s+/m.test(md)) {
          diagnostics.push({
            severity: 'warning',
            file: sk.file,
            message: `Skill "${sk.id}" is missing "## " section headings.`,
          });
        }
        if (CJK_RE.test(md)) {
          diagnostics.push({
            severity: 'warning',
            file: sk.file,
            message: `Skill "${sk.id}" contains CJK characters. Skills must be written in English for global model consistency.`,
          });
        }
        for (const banned of BANNED_SKILL_PATTERNS) {
          if (banned.pattern.test(md)) {
            diagnostics.push({
              severity: 'warning',
              file: sk.file,
              message: `Skill "${sk.id}" contains stale reference: ${banned.reason}`,
            });
          }
        }
      }
    }

    const tsFiles = new Set<string>();
    if (manifest.entry && filesMap[manifest.entry] !== undefined) {
      tsFiles.add(manifest.entry);
    } else if (filesMap['index.ts'] !== undefined) {
      tsFiles.add('index.ts');
    }
    for (const a of manifest.actions ?? []) {
      if (a.entry) tsFiles.add(a.entry);
    }
    for (const c of manifest.triggers?.cron ?? []) {
      if (c.entry) tsFiles.add(c.entry);
    }
    for (const e of manifest.triggers?.events ?? []) {
      if (e.entry) tsFiles.add(e.entry);
    }
    for (const w of manifest.triggers?.webhooks ?? []) {
      if (w.entry) tsFiles.add(w.entry);
    }
    for (const d of manifest.triggers?.daemons ?? []) {
      if (d.entry) tsFiles.add(d.entry);
    }
    for (const p of Object.keys(filesMap)) {
      if (p.endsWith('.ts')) tsFiles.add(p);
    }

    for (const file of tsFiles) {
      if (!file.endsWith('.ts')) continue;
      try {
        const res = await compiler.diagnoseFile(candidate, file);
        for (const msg of res.diagnostics) {
          diagnostics.push({ severity: 'error', file, message: msg });
        }
        for (const aId of res.appDeps) {
          if (aId !== manifest.id) {
            edges.push({ toKind: 'app', toId: aId, via: `import:${file}` });
          }
        }
        for (const rId of res.recordDeps) {
          edges.push({ toKind: 'record', toId: rId, via: `import:${file}` });
        }
      } catch (error) {
        diagnostics.push({
          severity: 'error',
          file,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    for (const [path, content] of Object.entries(filesMap)) {
      if (!path.endsWith('.html')) continue;
      const htmlScan = scanHtmlDependencies(content, { ownerAppId: manifest.id });
      for (const v of htmlScan.securityViolations) {
        diagnostics.push({ severity: 'error', file: path, message: v });
      }
      for (const aId of htmlScan.appDeps) {
        if (aId !== manifest.id) {
          edges.push({ toKind: 'app', toId: aId, via: `ui-import:${path}` });
        }
      }
      for (const rId of htmlScan.recordDeps) {
        edges.push({ toKind: 'record', toId: rId, via: `ui-import:${path}` });
      }
    }

    return { manifest, diagnostics, edges };
  }

  async function computeUninstallAnalysis(appId: string) {
    const raw = await loadRawApp(appId);
    if (!raw) {
      throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
    }

    const ownedTablesSet = await graph.getOwnedTables(appId);
    const tablesToDrop: Array<{ table: string; rowCount: number }> = [];
    for (const tbl of [...ownedTablesSet].sort()) {
      const rowCount = await dbService.countRows(tbl);
      tablesToDrop.push({ table: tbl, rowCount });
    }

    const hostedRecords = await records.list({ hostApp: appId, limit: 500 });
    const coreRemovalSet = new Set<string>([
      `app:${appId}`,
      ...[...ownedTablesSet].map((t) => `table:${t}`),
      ...hostedRecords.map((r) => `record:${r.id}`),
    ]);

    const blockers = raw.protected
      ? [{ fromKind: 'app' as const, fromId: appId, toKind: 'app' as const, toId: appId, via: 'protected_builtin' }]
      : await graph.findExternalBlockers(coreRemovalSet, { ignoreAppIds: new Set(['workspace', appId]) });

    // Collect external records attached to this app via `contains` edges (plus transitive record refs)
    const directRecRes = await db.query(
      `SELECT e.to_id AS record_id, e.origin, r.title, r.host_app, r.record_type
       FROM public.platform_edges e
       JOIN public.platform_records r ON r.id = e.to_id
       WHERE e.from_kind = 'app' AND e.from_id = $1 AND e.to_kind = 'record'
       ORDER BY e.to_id`,
      [appId],
    );

    const candidateRecords = new Map<
      string,
      { recordId: string; title: string; hostApp: string; recordType: string; origin: 'package' | 'local' }
    >();
    const bfsQueue: string[] = [];

    for (const hr of hostedRecords) {
      candidateRecords.set(hr.id, {
        recordId: hr.id,
        title: hr.title,
        hostApp: hr.hostApp,
        recordType: hr.recordType,
        origin: 'package',
      });
      bfsQueue.push(hr.id);
    }

    for (const r of directRecRes.rows) {
      const recId = String(r.record_id);
      if (candidateRecords.has(recId)) continue;
      const origin = r.origin === 'package' ? 'package' : 'local';
      candidateRecords.set(recId, {
        recordId: recId,
        title: String(r.title ?? recId),
        hostApp: String(r.host_app),
        recordType: String(r.record_type),
        origin,
      });
      bfsQueue.push(recId);
    }

    while (bfsQueue.length > 0) {
      const cur = bfsQueue.shift()!;
      const downRes = await db.query(
        `SELECT e.to_id AS record_id, r.title, r.host_app, r.record_type
         FROM public.platform_edges e
         JOIN public.platform_records r ON r.id = e.to_id
         WHERE e.from_kind = 'record' AND e.from_id = $1 AND e.to_kind = 'record'`,
        [cur],
      );
      for (const row of downRes.rows) {
        const childId = String(row.record_id);
        if (!candidateRecords.has(childId)) {
          const pkgCheck = await db.query(
            `SELECT origin FROM public.platform_edges
             WHERE from_kind = 'app' AND from_id = $1 AND to_kind = 'record' AND to_id = $2`,
            [appId, childId],
          );
          const origin = pkgCheck.rows[0]?.origin === 'package' ? 'package' : 'local';
          candidateRecords.set(childId, {
            recordId: childId,
            title: String(row.title ?? childId),
            hostApp: String(row.host_app),
            recordType: String(row.record_type),
            origin,
          });
          bfsQueue.push(childId);
        }
      }
    }

    const fullHypotheticalRemoval = new Set<string>(coreRemovalSet);
    for (const recId of candidateRecords.keys()) {
      fullHypotheticalRemoval.add(`record:${recId}`);
    }

    const recordChoices: Array<{
      recordId: string;
      title: string;
      hostApp: string;
      recordType: string;
      origin: 'package' | 'local';
      forcedDeleteWithHostApp: boolean;
      selectable: boolean;
      defaultChecked: boolean;
      lockedBy: string[];
    }> = [];

    for (const item of candidateRecords.values()) {
      if (item.hostApp === appId) {
        recordChoices.push({
          ...item,
          forcedDeleteWithHostApp: true,
          selectable: false,
          defaultChecked: true,
          lockedBy: [],
        });
        continue;
      }
      const externalRefs = await graph.findExternalBlockers(
        new Set([`record:${item.recordId}`]),
        { ignoreAppIds: new Set(['workspace', appId]) },
      );
      const trulyExternal = externalRefs.filter(
        (b) => !fullHypotheticalRemoval.has(`${b.fromKind}:${b.fromId}`),
      );
      if (trulyExternal.length > 0) {
        recordChoices.push({
          ...item,
          forcedDeleteWithHostApp: false,
          selectable: false,
          defaultChecked: false,
          lockedBy: trulyExternal.map((b) => `${b.fromKind}:${b.fromId}`),
        });
      } else {
        recordChoices.push({
          ...item,
          forcedDeleteWithHostApp: false,
          selectable: true,
          defaultChecked: item.origin === 'package',
          lockedBy: [],
        });
      }
    }

    const filesUsage = await files.usageForApp(appId);

    const autoAppsRes = await db.query(
      `SELECT id, name FROM public.platform_apps
       WHERE auto_installed = true AND protected = false AND id <> $1`,
      [appId],
    );
    const autoremoveCandidates: Array<{ id: string; name: string }> = [];
    for (const row of autoAppsRes.rows) {
      const candAppId = String(row.id);
      const candSet = new Set<string>([`app:${candAppId}`]);
      const depsOutside = await graph.findExternalBlockers(candSet, {
        ignoreAppIds: new Set(['workspace', appId, candAppId]),
      });
      const remaining = depsOutside.filter((b) => !coreRemovalSet.has(`${b.fromKind}:${b.fromId}`));
      if (remaining.length === 0) {
        autoremoveCandidates.push({ id: candAppId, name: String(row.name) });
      }
    }

    const { files: _files, ...appMeta } = raw;
    return {
      app: appMeta,
      canUninstall: !raw.protected && blockers.length === 0,
      blockers,
      tablesToDrop,
      hostedRecordsCount: hostedRecords.length,
      recordChoices,
      filesUsage,
      autoremoveCandidates,
    };
  }

  return {
    compiler,
    telemetry,
    syncTriggers,
    listActions,
    listDaemons,
    setActionVisibility,
    listSkills,
    readSkill,

    async get(appId: string): Promise<StoredApp> {
      const app = await loadApp(appId);
      if (!app) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      return app;
    },

    async getDetail(appId: string): Promise<AppDetail> {
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      const manifest = resolveAppManifest(raw);

      const [ownedTableNames, tableList, containedRecRes] = await Promise.all([
        graph.getOwnedTables(appId),
        dbService.listTables(),
        db.query(
          `SELECT r.id, r.host_app, r.record_type, r.title, r.table_name, r.record_key
           FROM public.platform_edges e
           JOIN public.platform_records r ON r.id = e.to_id
           WHERE e.from_kind = 'app' AND e.from_id = $1 AND e.to_kind = 'record'
           ORDER BY r.host_app, r.record_type, r.title`,
          [appId],
        ),
      ]);

      const tableMetaByName = new Map(tableList.items.map((t) => [t.table, t]));
      const tablesMap = new Map<string, AppDetailTable>();

      // 1. Owned fixed/dynamic tables declared by this app
      for (const tblName of [...ownedTableNames].sort()) {
        // For `datasets` app, omit dynamic `ds_*` tables that are linked to specific other apps unless browsing `datasets` itself
        const meta = tableMetaByName.get(tblName);
        tablesMap.set(tblName, {
          table: tblName,
          comment: meta?.comment ?? '',
          source: 'owned',
          columns: (meta?.columns ?? []).map((c) => ({
            name: String(c.name),
            type: String(c.type),
            nullable: Boolean(c.nullable),
            comment: String(c.comment ?? ''),
          })),
        });
      }

      // 2. Contained configuration records & their dynamic `ds_*` dataset tables
      const appRecords: AppDetailRecord[] = [];
      const recordIds: string[] = [];
      for (const row of containedRecRes.rows) {
        const recId = String(row.id);
        const hostApp = String(row.host_app);
        const recordType = String(row.record_type);
        const title = String(row.title ?? recId);
        const tableName = String(row.table_name ?? '');
        const recordKey = String(row.record_key ?? '');
        recordIds.push(recId);
        appRecords.push({
          id: recId,
          hostApp,
          recordType,
          title,
          tableName,
        });
        if (hostApp === 'datasets' && recordType === 'dataset' && recordKey) {
          const dsTable = `ds_${recordKey}`;
          const meta = tableMetaByName.get(dsTable);
          if (meta && !tablesMap.has(dsTable)) {
            tablesMap.set(dsTable, {
              table: dsTable,
              comment: meta.comment || title,
              source: 'dataset',
              datasetTitle: title,
              columns: (meta.columns ?? []).map((c) => ({
                name: String(c.name),
                type: String(c.type),
                nullable: Boolean(c.nullable),
                comment: String(c.comment ?? ''),
              })),
            });
          }
        }
      }

      // 3. Skills declared in manifest.skills
      const skills: AppDetailSkill[] = (manifest.skills ?? []).map((sk) => ({
        skillId: sk.id,
        title: sk.title,
        whenToUse: sk.whenToUse,
        file: sk.file,
      }));

      // 4. External app dependencies (direct app->app edges + contained records' host/import app edges)
      const depAppIds = new Set<string>();
      const directDepRes = await db.query(
        `SELECT DISTINCT e.to_id
         FROM public.platform_edges e
         WHERE e.from_kind = 'app' AND e.from_id = $1 AND e.to_kind = 'app' AND e.to_id <> $1`,
        [appId],
      );
      for (const r of directDepRes.rows) depAppIds.add(String(r.to_id));

      if (recordIds.length > 0) {
        const recDepRes = await db.query(
          `SELECT DISTINCT e.to_id
           FROM public.platform_edges e
           WHERE e.from_kind = 'record' AND e.from_id = ANY($1::text[]) AND e.to_kind = 'app' AND e.to_id <> $2`,
          [recordIds, appId],
        );
        for (const r of recDepRes.rows) depAppIds.add(String(r.to_id));
      }

      let dependencies: Array<{ id: string; name: string }> = [];
      if (depAppIds.size > 0) {
        const depRows = await db.query(
          `SELECT id, name FROM public.platform_apps WHERE id = ANY($1::text[]) ORDER BY id ASC`,
          [[...depAppIds]],
        );
        dependencies = depRows.rows.map((r) => ({ id: String(r.id), name: String(r.name) }));
      }

      const { files: _files, ...appMeta } = raw;
      return {
        app: appMeta,
        library: Boolean(manifest.library),
        tables: [...tablesMap.values()],
        skills,
        records: appRecords,
        dependencies,
      };
    },

    async callAction(
      actionId: string,
      input: JsonValue = {},
      callOpts?: { requirePublic?: boolean; callerPrincipal?: Principal },
    ) {
      const dot = actionId.indexOf('.');
      if (dot <= 0 || dot === actionId.length - 1) {
        throw new AppError('ACTION_ID_INVALID', `无效的 actionId: ${actionId}`);
      }
      const appId = actionId.slice(0, dot);
      const actionName = actionId.slice(dot + 1);
      if (appId === 'platform') {
        const startedAt = Date.now();
        if (callOpts?.requirePublic) {
          const builtin = BUILTIN_PLATFORM_ACTIONS.find((a) => a.name === actionName);
          if (!builtin) throw new AppError('ACTION_NOT_FOUND', `平台底座未声明方法: ${actionName}`);
          const overrides = await readVisibilityOverrides();
          const effectivePublic =
            typeof overrides[actionId] === 'boolean' ? overrides[actionId]! : builtin.defaultPublic;
          if (!effectivePublic) {
            throw new AppError('ACTION_NOT_PUBLIC', `方法 ${actionId} 仅限内部调用，未对外暴露。`);
          }
        }
        const output = await invokeBuiltinPlatformAction(actionName, input, callOpts?.callerPrincipal);
        return { ok: true as const, actionId, output, logs: [], durationMs: Date.now() - startedAt };
      }
      const app = await loadApp(appId);
      if (!app) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      const action = app.manifest.actions?.find((a) => a.name === actionName);
      if (!action) {
        throw new AppError('ACTION_NOT_FOUND', `应用 ${appId} 未声明方法: ${actionName}`);
      }
      if (callOpts?.callerPrincipal) {
        const output = await invokeActionInternal(
          actionId,
          input,
          0,
          Boolean(callOpts.requirePublic),
          callOpts.callerPrincipal,
        );
        return { ok: true as const, actionId, output, logs: [], durationMs: 0 };
      }
      if (callOpts?.requirePublic) {
        const overrides = await readVisibilityOverrides();
        const effectivePublic =
          typeof overrides[actionId] === 'boolean' ? overrides[actionId] : action.public;
        if (!effectivePublic) {
          throw new AppError('ACTION_NOT_PUBLIC', `方法 ${actionId} 仅限内部调用，未对外暴露。`);
        }
      }
      const startedAt = Date.now();
      try {
        const res = await runtime.runAction(app, action, input, 0);
        telemetry.record({
          appId,
          kind: 'action',
          target: actionId,
          status: 'ok',
          durationMs: res.durationMs,
          logs: res.logs,
          output: res.output,
        });
        return res;
      } catch (err) {
        telemetry.record({
          appId,
          kind: 'action',
          target: actionId,
          status: 'error',
          durationMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },

    close() {
      while (cleanups.length) cleanups.pop()?.();
      for (const item of activeDaemons.values()) {
        item.abort();
      }
      activeDaemons.clear();
    },

    schema(section?: 'all' | 'manifest' | 'sdk' | 'bridge' | 'sidebar') {
      const want = section ?? 'all';
      const full: Record<string, unknown> = {
        virtualImports: {
          apps: '@omniweaver/apps/<appId>',
          records: '@omniweaver/records/<appId>/<recordType>/<recordKey>',
        },
        runtimeModel:
          'Microkernel + Per-App Isolation (Node 24 + in-process esbuild). Single App layer owns manifest.tables, data/files/apps/<id>/, <id>:* secrets, locales/*.json, skills, and <id>.* 8-field Pub/Sub events.',
      };
      if (want === 'all' || want === 'manifest') {
        full.manifestSchema = z.toJSONSchema(appManifestSchema, { io: 'input' });
      }
      if (want === 'all' || want === 'sdk') {
        full.sdkModule = APP_SDK_NAME;
        full.sdkDeclarations = appSdkDeclarations;
      }
      if (want === 'all' || want === 'sidebar') {
        full.builtinSidebarGroups = SIDEBAR_GROUP_META;
      }
      if (want === 'all' || want === 'bridge') {
        full.uiBridge = {
          description:
            'HTML/TS files under ui/ run in a sandboxed iframe with window.omni and server-compiled <script type="module"> virtual imports.',
          methods: [
            'omni.action(actionId, input?)',
            'omni.mountSections(containerEl, extensionPointId, contextParams?)',
            'omni.mountControls(containerEl, extensionPointId, contextParams?)',
            'omni.extensionBlocks(extensionPointId, payload?)',
            'omni.openModal({ appId, entry, params? }) => Promise<result>',
            'omni.closeModal(result?)',
            'omni.navigate(route, params?)',
            'omni.syncRoute(subPath, state?)',
            'omni.storage.get(key) / set(key, value) / remove(key)',
            'omni.theme.get() / getMode() / onChange(cb)',
            'omni.i18n.get() / getBase() / getDir() / register(bundles, opts?) / t(key, params?, fallback?) / localize(text, fallback?) / applyDom(root?) / onChange(cb)',
            'omni.fileUrl(relPath)',
            'omni.download(url, filename?)',
            'omni.reloadAndResume(resume?)',
            'omni.extension.ping(timeoutMs?) / request(action, payload?, timeoutMs?) / onReady(cb)',
            'omni.events.recent(typePrefix?, limit?) / subscribe(filterOrPrefix, onEvent)',
          ],
        };
      }
      return full;
    },

    async list(rawInput?: unknown) {
      const q = appsListInput.parse(rawInput ?? {});
      const locale = await getLanguage();
      const { rows } = await db.query(
        `SELECT a.*,
                coalesce(
                  (SELECT array_agg(e.to_id ORDER BY e.to_id)
                   FROM public.platform_edges e
                   WHERE e.from_kind = 'app' AND e.from_id = a.id AND e.to_kind = 'table'),
                  ARRAY[]::text[]
                ) AS owned_tables
         FROM public.platform_apps a
         ORDER BY
           CASE
             WHEN a.origin = 'builtin' AND a.id <> 'workspace' THEN 2
             WHEN a.id = 'workspace' THEN 1
             ELSE 0
           END ASC,
           a.id ASC`,
      );
      const needle = q.query?.toLowerCase();
      const parsedRows = rows
        .map((r) => {
          const raw = rowToRawApp(r);
          const ownedTables = Array.isArray(r.owned_tables) ? (r.owned_tables as string[]) : [];
          try {
            const manifest = resolveAppManifest(raw);
            return { raw, manifest, ownedTables, manifestError: null as string | null };
          } catch (err) {
            return {
              raw,
              manifest: null,
              ownedTables,
              manifestError: err instanceof Error ? err.message : String(err),
            };
          }
        })
        .filter((item) => {
          if (!needle) return true;
          const skillText = (item.manifest?.skills ?? []).map((s) => `${s.id} ${s.title}`).join(' ');
          const tableText = item.ownedTables.join(' ');
          return `${item.raw.id} ${item.raw.name} ${item.raw.description} ${skillText} ${tableText}`
            .toLowerCase()
            .includes(needle);
        });

      const page = parsedRows.slice(q.offset, q.offset + q.limit);
      return {
        total: parsedRows.length,
        nextOffset: q.offset + page.length < parsedRows.length ? q.offset + page.length : null,
        items: page.map(({ raw, manifest, ownedTables, manifestError }) => ({
          id: raw.id,
          name: manifest ? resolveLocalizedText(manifest.name, locale, raw.name, manifest.defaultLocale) : raw.name,
          description: manifest ? resolveLocalizedText(manifest.description, locale, raw.description, manifest.defaultLocale) : raw.description,
          version: manifest?.version ?? raw.version,
          origin: raw.origin,
          protected: raw.protected,
          autoInstalled: raw.autoInstalled,
          revision: raw.revision,
          library: Boolean(manifest?.library),
          tables: ownedTables,
          skills: (manifest?.skills ?? []).map((s) => ({ id: s.id, title: s.title })),
          actionsCount: manifest?.actions?.length ?? 0,
          files: Object.keys(raw.files).sort(),
          installedAt: raw.installedAt,
          updatedAt: raw.updatedAt,
          ...(manifestError ? { manifestError } : {}),
        })),
      };
    },

    async renderUiHtml(appId: string, filePath: string): Promise<{ content: string; mime: string }> {
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      const content = raw.files[filePath];
      if (typeof content !== 'string') {
        throw new AppError('APP_FILE_NOT_FOUND', `文件不存在: ${filePath}`);
      }
      if (filePath.endsWith('.html')) {
        const compiled = await compiler.compileHtmlPage(content, `${raw.id}@${raw.revision}:${filePath}`);
        let html = compiled.html;
        let manifestLocales: Record<string, string> | undefined;
        let defaultLocale = 'en';
        try {
          const m = resolveAppManifest(raw);
          manifestLocales = m.locales;
          defaultLocale = m.defaultLocale ?? 'en';
        } catch {
          // ignore invalid manifest during raw html preview
        }
        const bundles = loadAppLocaleBundles(raw.files, manifestLocales);
        if (Object.keys(bundles).length > 0) {
          const bootScript = buildAppLocaleBootScript(defaultLocale, bundles);
          if (/<head[^>]*>/i.test(html)) {
            html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${bootScript}`);
          } else {
            html = `${bootScript}\n${html}`;
          }
        }
        return { content: html, mime: 'text/html; charset=utf-8' };
      }
      const mime = filePath.endsWith('.css')
        ? 'text/css; charset=utf-8'
        : filePath.endsWith('.js')
          ? 'application/javascript; charset=utf-8'
          : 'text/plain; charset=utf-8';
      return { content, mime };
    },

    async listContributions() {
      const lang = await getLanguage();
      const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
      const sidebarGroups = new Map<
        string,
        {
          id: string;
          title: string;
          order: number;
          items: Array<{
            id: string;
            appId: string;
            appName: string;
            title: string;
            icon?: string;
            order: number;
            entry?: string;
            targetAppId?: string;
            pageId?: string;
          }>;
        }
      >();

      const settingsGroups = new Map<
        string,
        {
          id: string;
          title: string;
          order: number;
          sections: Array<{
            id: string;
            appId: string;
            appName: string;
            title: string;
            width: 'half' | 'full';
            order: number;
            entry?: string;
            action?: string;
          }>;
        }
      >();

      const extensionSections = new Map<
        string,
        Array<{
          id: string;
          appId: string;
          appName: string;
          title: string;
          width: 'half' | 'full';
          order: number;
          entry?: string;
          action?: string;
        }>
      >();

      for (const row of rows) {
        let app: StoredApp;
        try {
          app = rawToStoredApp(rowToRawApp(row));
        } catch {
          continue;
        }
        const appDefLoc = app.manifest.defaultLocale;
        const appDisplayName = resolveLocalizedText(app.manifest.name, lang, app.name, appDefLoc);

        for (const sb of app.manifest.contributes?.sidebar ?? []) {
          const groupSpec =
            typeof sb.group === 'string'
              ? {
                  id: sb.group,
                  title: resolveLocalizedText(SIDEBAR_GROUP_META[sb.group].label, lang, sb.group),
                  order: SIDEBAR_GROUP_META[sb.group].order,
                }
              : {
                  id: sb.group.id,
                  title: resolveLocalizedText(sb.group.label, lang, sb.group.id, appDefLoc),
                  order: sb.group.order,
                };

          if (sb.entry) {
            let grp = sidebarGroups.get(groupSpec.id);
            if (!grp) {
              grp = { id: groupSpec.id, title: groupSpec.title, order: groupSpec.order, items: [] };
              sidebarGroups.set(groupSpec.id, grp);
            }
            grp.items.push({
              id: `${app.id}:${sb.id}`,
              appId: app.id,
              appName: appDisplayName,
              title: resolveLocalizedText(sb.title, lang, appDisplayName, appDefLoc),
              ...(sb.icon ? { icon: sb.icon } : {}),
              order: sb.order,
              entry: sb.entry,
            });
          } else if (sb.action) {
            try {
              const dynOut = await invokeActionInternal(`${app.id}.${sb.action}`, {}, 0, false);
              const dynList = Array.isArray((dynOut as { items?: unknown[] })?.items)
                ? (dynOut as { items: Array<Record<string, unknown>> }).items
                : Array.isArray(dynOut)
                  ? (dynOut as Array<Record<string, unknown>>)
                  : [];
              for (const dyn of dynList) {
                const dynGroupRaw =
                  typeof dyn.group === 'string' && (BUILTIN_SIDEBAR_GROUPS as readonly string[]).includes(dyn.group)
                    ? (dyn.group as BuiltinSidebarGroupId)
                    : null;
                const customGroupId =
                  !dynGroupRaw && typeof dyn.group === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(dyn.group)
                    ? dyn.group
                    : null;
                const gId = dynGroupRaw ?? customGroupId ?? groupSpec.id;
                const gTitle = dynGroupRaw
                  ? resolveLocalizedText(SIDEBAR_GROUP_META[dynGroupRaw].label, lang, dynGroupRaw)
                  : dyn.groupTitle
                    ? resolveLocalizedText(dyn.groupTitle as LocalizedText, lang, groupSpec.title, appDefLoc)
                    : groupSpec.title;
                const gOrder = dynGroupRaw
                  ? SIDEBAR_GROUP_META[dynGroupRaw].order
                  : typeof dyn.groupOrder === 'number'
                    ? dyn.groupOrder
                    : groupSpec.order;
                let grp = sidebarGroups.get(gId);
                if (!grp) {
                  grp = { id: gId, title: gTitle, order: gOrder, items: [] };
                  sidebarGroups.set(gId, grp);
                }
                grp.items.push({
                  id: String(dyn.id ?? `${app.id}:${sb.id}:${grp.items.length}`),
                  appId: app.id,
                  appName: appDisplayName,
                  title: resolveLocalizedText(dyn.title as LocalizedText | undefined, lang, appDisplayName, appDefLoc),
                  ...(typeof dyn.icon === 'string' ? { icon: dyn.icon } : {}),
                  order: typeof dyn.order === 'number' ? dyn.order : sb.order,
                  ...(typeof dyn.entry === 'string' ? { entry: dyn.entry } : {}),
                  ...(typeof dyn.appId === 'string' ? { targetAppId: dyn.appId } : {}),
                  ...(typeof dyn.pageId === 'string' ? { pageId: dyn.pageId } : {}),
                });
              }
            } catch (err) {
              console.warn(`[contributions] dynamic sidebar action ${app.id}.${sb.action} failed:`, err);
            }
          }
        }

        for (const st of app.manifest.contributes?.settings ?? []) {
          let grp = settingsGroups.get(st.group);
          const secTitle = resolveLocalizedText(st.title, lang, appDisplayName, appDefLoc);
          const grpTitle = st.groupTitle ? resolveLocalizedText(st.groupTitle, lang, secTitle, appDefLoc) : secTitle;
          if (!grp) {
            grp = { id: st.group, title: grpTitle, order: st.order, sections: [] };
            settingsGroups.set(st.group, grp);
          } else {
            grp.order = Math.min(grp.order, st.order);
            if (st.groupTitle) grp.title = grpTitle;
          }
          grp.sections.push({
            id: `${app.id}:${st.id}`,
            appId: app.id,
            appName: appDisplayName,
            title: secTitle,
            width: st.width,
            order: st.order,
            ...(st.entry ? { entry: st.entry } : {}),
            ...(st.action ? { action: `${app.id}.${st.action}` } : {}),
          });
        }

        for (const ext of app.manifest.contributes?.extensions ?? []) {
          const list = extensionSections.get(ext.point) ?? [];
          list.push({
            id: `${app.id}:${ext.id}`,
            appId: app.id,
            appName: appDisplayName,
            title: resolveLocalizedText(ext.title, lang, appDisplayName, appDefLoc),
            width: ext.width,
            order: ext.order,
            ...(ext.entry ? { entry: ext.entry } : {}),
            ...(ext.action ? { action: `${app.id}.${ext.action}` } : {}),
          });
          extensionSections.set(ext.point, list);
        }
      }

      const sortedSidebar = [...sidebarGroups.values()]
        .map((g) => ({
          ...g,
          items: g.items.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title)),
        }))
        .filter((g) => g.items.length > 0)
        .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));

      const sortedSettings = [...settingsGroups.values()]
        .map((g) => ({
          ...g,
          sections: g.sections.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
        }))
        .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));

      const extensionsObj: Record<string, unknown[]> = {};
      for (const [pt, items] of extensionSections.entries()) {
        extensionsObj[pt] = items.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      }

      return {
        language: lang,
        sidebarGroups: sortedSidebar,
        settingsGroups: sortedSettings,
        extensions: extensionsObj,
      };
    },

    async evaluateBlockExtensions(point: string, payload: JsonValue): Promise<Array<{
      contributorId: string;
      appId: string;
      blocks: JsonValue;
    }>> {
      return evaluateBlockExtensionsInternal(point, payload);
    },

    async create(rawInput: unknown, actor = 'mcp') {
      const parsed = appCreateInput.parse(rawInput);
      const hasFiles = Boolean(parsed.files && Object.keys(parsed.files).length > 0);

      if (!hasFiles) {
        const id = parsed.id!;
        const name = parsed.name!.trim();
        const description = (parsed.description ?? '').trim();
        const version = parsed.version ?? '1.0.0';
        if (parsed.mode === 'preview') {
          return { ok: true, mode: 'preview', appId: id, diagnostics: [] };
        }
        const existing = await loadRawApp(id);
        if (existing) {
          throw new AppError('APP_EXISTS', `应用 "${id}" 已存在。`);
        }
        const saved = await db.transaction(async (tx) => {
          const { rows } = await tx.query(
            `INSERT INTO public.platform_apps (id, name, description, version, origin, protected, auto_installed, revision, files)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 1, '{}'::jsonb)
             RETURNING *`,
            [id, name, description, version, parsed.origin, parsed.protected, parsed.autoInstalled],
          );
          await audit.log(
            {
              actor,
              action: 'app.create',
              targetKind: 'app',
              targetId: id,
              summary: `Created application "${name}" (${id}@${version})`,
            },
            tx,
          );
          return rowToRawApp(rows[0]);
        });
        return {
          ok: true,
          mode: 'save',
          appId: saved.id,
          id: saved.id,
          name: saved.name,
          version: saved.version,
          origin: saved.origin,
          protected: saved.protected,
          revision: saved.revision,
          files: [],
          diagnostics: [],
        };
      }

      const appFiles = parsed.files!;
      const { manifest, diagnostics, edges } = await validateCandidate(appFiles);
      const errors = diagnostics.filter((d) => d.severity === 'error');
      if (errors.length) {
        throw new AppError(
          'APP_CHECK_FAILED',
          errors.map((d) => `${d.file}: ${d.message}`).join('\n'),
          { diagnostics },
        );
      }
      if (parsed.mode === 'preview') {
        return { ok: true, mode: 'preview', appId: manifest.id, diagnostics };
      }
      if (manifest.systemDriver && !(parsed.origin === 'builtin' && parsed.protected)) {
        throw new AppError(
          'SYSTEM_DRIVER_FORBIDDEN',
          'systemDriver: true is reserved for built-in protected platform drivers.',
        );
      }
      const existing = await loadRawApp(manifest.id);
      if (existing) {
        throw new AppError('APP_EXISTS', `App "${manifest.id}" already exists.`);
      }
      const defaultName = resolveDefaultText(manifest.name, manifest.defaultLocale, manifest.id);
      const defaultDesc = resolveDefaultText(manifest.description, manifest.defaultLocale, '');

      const saved = await db.transaction(async (tx) => {
        for (const tbl of manifest.tables ?? []) {
          await dbService.syncDeclarativeTable(tbl, tx);
        }
        const { rows } = await tx.query(
          `INSERT INTO public.platform_apps (id, name, description, version, origin, protected, auto_installed, revision, files)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8::jsonb)
           RETURNING *`,
          [
            manifest.id,
            defaultName,
            defaultDesc,
            manifest.version,
            parsed.origin,
            parsed.protected,
            parsed.autoInstalled,
            JSON.stringify(appFiles),
          ],
        );
        await graph.replaceOutgoingEdges(tx, 'app', manifest.id, edges, { onlyOrigin: 'computed' });
        await audit.log(
          {
            actor,
            action: 'app.create',
            targetKind: 'app',
            targetId: manifest.id,
            summary: `Created application "${defaultName}" (${manifest.id}@${manifest.version})`,
          },
          tx,
        );
        return rawToStoredApp(rowToRawApp(rows[0]));
      });

      await syncTriggers();
      eventBus.publish(
        'platform.app_changed',
        { appId: saved.id, action: 'create', revision: saved.revision, version: saved.version },
        { app: 'platform' },
      );
      return {
        ok: true,
        mode: 'save',
        appId: saved.id,
        id: saved.id,
        name: saved.name,
        version: saved.version,
        origin: saved.origin,
        protected: saved.protected,
        revision: saved.revision,
        files: Object.keys(saved.files).sort(),
        diagnostics,
      };
    },

    async listFiles(rawInput: unknown) {
      const { appId } = appFilesListInput.parse(rawInput);
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      return {
        appId: raw.id,
        name: raw.name,
        version: raw.version,
        origin: raw.origin,
        protected: raw.protected,
        revision: raw.revision,
        files: Object.entries(raw.files)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, content]) => ({
            path,
            bytes: Buffer.byteLength(content, 'utf8'),
            lines: content.split('\n').length,
          })),
      };
    },

    async readFile(rawInput: unknown) {
      const { appId, path, startLine, maxLines } = appFileReadInput.parse(rawInput);
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      const content = raw.files[path];
      if (typeof content !== 'string') {
        throw new AppError('APP_FILE_NOT_FOUND', `文件不存在: ${path}`);
      }
      const allLines = content.split('\n');
      const startIdx = Math.min(startLine - 1, allLines.length);
      const slice = allLines.slice(startIdx, startIdx + maxLines);
      const endLine = startIdx + slice.length;
      return {
        appId: raw.id,
        path,
        revision: raw.revision,
        startLine: startIdx + 1,
        endLine,
        totalLines: allLines.length,
        hasMore: endLine < allLines.length,
        content: slice.join('\n'),
      };
    },

    async writeFile(rawInput: unknown) {
      const parsed = appFileWriteInput.parse(rawInput);
      const { appId, expectedRevision, mode } = parsed;
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      if (raw.revision !== expectedRevision) {
        throw new AppError(
          'APP_REVISION_CONFLICT',
          `应用已变更（期望 ${expectedRevision}，当前 ${raw.revision}），请重新读取。`,
        );
      }
      const patchFiles: Record<string, string> = parsed.files
        ? parsed.files
        : { [parsed.path!]: parsed.content! };
      const nextFiles = { ...raw.files, ...patchFiles };
      const { manifest, diagnostics, edges } = await validateCandidate(nextFiles);
      if (manifest.id !== raw.id) {
        throw new AppError('MANIFEST_INVALID', 'manifest.json 中的 id 不能修改。');
      }
      const errors = diagnostics.filter((d) => d.severity === 'error');
      if (errors.length) {
        throw new AppError(
          'APP_CHECK_FAILED',
          errors.map((d) => `${d.file}: ${d.message}`).join('\n'),
          { diagnostics },
        );
      }
      if (manifest.systemDriver && !(raw.origin === 'builtin' && raw.protected)) {
        throw new AppError(
          'SYSTEM_DRIVER_FORBIDDEN',
          'systemDriver: true 仅允许平台内置受保护的系统驱动应用使用，用户与第三方应用禁止声明。',
        );
      }
      if (mode === 'preview') {
        return {
          ok: true,
          mode: 'preview',
          appId: raw.id,
          updatedPaths: Object.keys(patchFiles).sort(),
          diagnostics,
        };
      }

      const defaultName = resolveDefaultText(manifest.name, manifest.defaultLocale, raw.name);
      const defaultDesc = resolveDefaultText(manifest.description, manifest.defaultLocale, '');
      const saved = await db.transaction(async (tx) => {
        for (const tbl of manifest.tables ?? []) {
          await dbService.syncDeclarativeTable(tbl, tx);
        }
        const { rows } = await tx.query(
          `UPDATE public.platform_apps
           SET name = $2, description = $3, version = $4, files = $5::jsonb, revision = revision + 1, updated_at = clock_timestamp()
           WHERE id = $1 AND revision = $6
           RETURNING *`,
          [raw.id, defaultName, defaultDesc, manifest.version, JSON.stringify(nextFiles), expectedRevision],
        );
        if (!rows[0]) {
          throw new AppError('APP_REVISION_CONFLICT', '应用并发修改冲突，请重试。');
        }
        await graph.replaceOutgoingEdges(tx, 'app', raw.id, edges, { onlyOrigin: 'computed' });
        await audit.log(
          {
            actor: 'mcp',
            action: 'app.write',
            targetKind: 'app',
            targetId: raw.id,
            summary: `Updated ${Object.keys(patchFiles).join(', ')} on ${raw.id} (rev ${expectedRevision + 1})`,
          },
          tx,
        );
        return rawToStoredApp(rowToRawApp(rows[0]));
      });

      await syncTriggers();
      eventBus.publish(
        'platform.app_changed',
        { appId: saved.id, action: 'write', paths: Object.keys(patchFiles), revision: saved.revision },
        { app: 'platform' },
      );
      return {
        ok: true,
        mode: 'save',
        appId: saved.id,
        version: saved.version,
        updatedPaths: Object.keys(patchFiles).sort(),
        revision: saved.revision,
        diagnostics,
      };
    },

    async deleteFile(rawInput: unknown) {
      const { appId, path, expectedRevision } = appFileDeleteInput.parse(rawInput);
      if (path === 'manifest.json') {
        throw new AppError(
          'CONFIRM_PREVIEW_REQUIRED',
          '卸载整个应用必须使用两步确认流程：请先调用 app_uninstall_preview 获取影响清单与 confirmToken，经用户确认后再调用 app_uninstall。',
        );
      }
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      if (raw.revision !== expectedRevision) {
        throw new AppError('APP_REVISION_CONFLICT', '应用已变更，请重新读取。');
      }
      if (!(path in raw.files)) {
        throw new AppError('APP_FILE_NOT_FOUND', `文件不存在: ${path}`);
      }
      const nextFiles = { ...raw.files };
      delete nextFiles[path];
      const { diagnostics, edges } = await validateCandidate(nextFiles);
      const errors = diagnostics.filter((d) => d.severity === 'error');
      if (errors.length) {
        throw new AppError(
          'APP_CHECK_FAILED',
          errors.map((d) => `${d.file}: ${d.message}`).join('\n'),
        );
      }
      const newRevision = await db.transaction(async (tx) => {
        const { rows } = await tx.query(
          `UPDATE public.platform_apps
           SET files = $2::jsonb, revision = revision + 1, updated_at = clock_timestamp()
           WHERE id = $1 AND revision = $3
           RETURNING revision`,
          [raw.id, JSON.stringify(nextFiles), expectedRevision],
        );
        if (!rows[0]) throw new AppError('APP_REVISION_CONFLICT', '应用已变更。');
        await graph.replaceOutgoingEdges(tx, 'app', raw.id, edges, { onlyOrigin: 'computed' });
        await audit.log(
          {
            actor: 'mcp',
            action: 'app.delete_file',
            targetKind: 'app',
            targetId: raw.id,
            summary: `Deleted file ${path} from ${raw.id}`,
          },
          tx,
        );
        return Number(rows[0].revision);
      });
      await syncTriggers();
      return {
        deleted: true,
        appId: raw.id,
        path,
        revision: newRevision,
      };
    },

    async check(rawInput: unknown) {
      const { appId } = appCheckInput.parse(rawInput);
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      if (typeof raw.files['manifest.json'] !== 'string') {
        return {
          ok: true,
          appId: raw.id,
          revision: raw.revision,
          dependencies: [],
          diagnostics: [],
        };
      }
      try {
        const { diagnostics, edges } = await validateCandidate(raw.files);
        const errors = diagnostics.filter((d) => d.severity === 'error');
        return {
          ok: errors.length === 0,
          appId: raw.id,
          revision: raw.revision,
          dependencies: edges,
          diagnostics,
        };
      } catch (err) {
        return {
          ok: false,
          appId: raw.id,
          revision: raw.revision,
          dependencies: [],
          diagnostics: [
            {
              severity: 'error' as const,
              file: 'manifest.json',
              message: err instanceof Error ? err.message : String(err),
            },
          ],
        };
      }
    },

    async attachRecord(
      appId: string,
      recordId: string,
      origin: 'package' | 'local' = 'local',
      actor = 'mcp',
    ) {
      await this.get(appId);
      if (!(await records.exists(recordId))) {
        throw new AppError('RECORD_NOT_FOUND', `配置记录不存在: ${recordId}`);
      }
      await db.transaction(async (tx) => {
        await graph.upsertEdge(tx, 'app', appId, {
          toKind: 'record',
          toId: recordId,
          via: 'contains',
          origin,
        });
        if (appId !== 'workspace') {
          await graph.removeEdge(tx, 'app', 'workspace', 'record', recordId);
        }
        await audit.log(
          {
            actor,
            action: 'app.attach_record',
            targetKind: 'app',
            targetId: appId,
            summary: `Attached record ${recordId} to app ${appId}`,
          },
          tx,
        );
      });
      return { ok: true, appId, recordId };
    },

    async detachRecord(appId: string, recordId: string, actor = 'mcp') {
      if (appId === 'workspace') {
        throw new AppError('WORKSPACE_DETACH_INVALID', '配置已在「自定义应用」中，若需彻底移除请执行配置删除。');
      }
      await this.get(appId);
      await db.transaction(async (tx) => {
        await graph.removeEdge(tx, 'app', appId, 'record', recordId);
        const remaining = await tx.query(
          `SELECT 1 FROM public.platform_edges
           WHERE from_kind = 'app' AND to_kind = 'record' AND to_id = $1 LIMIT 1`,
          [recordId],
        );
        if (!remaining.rows[0]) {
          await graph.upsertEdge(tx, 'app', 'workspace', {
            toKind: 'record',
            toId: recordId,
            via: 'contains',
            origin: 'local',
          });
        }
        await audit.log(
          {
            actor,
            action: 'app.detach_record',
            targetKind: 'app',
            targetId: appId,
            summary: `Detached record ${recordId} from app ${appId}`,
          },
          tx,
        );
      });
      return { ok: true, appId, recordId };
    },

    async previewUninstall(appId: string) {
      const analysis = await computeUninstallAnalysis(appId);
      const stateFingerprint = {
        appId,
        canUninstall: analysis.canUninstall,
        revision: analysis.app.revision,
        tables: analysis.tablesToDrop.map((t) => t.table),
        records: analysis.recordChoices.map((r) => `${r.recordId}:${r.selectable}`),
      };
      const confirmToken = analysis.canUninstall
        ? confirmTokens.issue(`app:${appId}`, stateFingerprint)
        : null;
      return {
        ...analysis,
        warningMessage: analysis.app.protected
          ? `受保护的内置应用 "${analysis.app.name}" 不可卸载。`
          : analysis.canUninstall
            ? `卸载应用 "${analysis.app.name}" 后，其自有 ${analysis.tablesToDrop.length} 张数据表及专属文件目录将被同时删除且不可找回，请确认要一并删除的配置记录。是否确认？`
            : `无法卸载应用 "${analysis.app.name}"：仍有 ${analysis.blockers.length} 处外部资源依赖它。`,
        confirmToken,
      };
    },

    async uninstall(
      appId: string,
      options: {
        confirmToken: string;
        deleteRecordIds?: string[];
        actor?: string;
      },
    ) {
      const analysis = await computeUninstallAnalysis(appId);
      if (analysis.app.protected) {
        throw new AppError('APP_PROTECTED', `受保护的内置应用 "${analysis.app.name}" 不可卸载。`);
      }
      if (!analysis.canUninstall) {
        throw new AppError(
          'DEPENDENCY_IN_USE',
          `无法卸载应用 "${analysis.app.name}"：仍被外部资源依赖。`,
          { blockers: analysis.blockers },
        );
      }
      confirmTokens.consume(options.confirmToken, `app:${appId}`, {
        appId,
        canUninstall: analysis.canUninstall,
        revision: analysis.app.revision,
        tables: analysis.tablesToDrop.map((t) => t.table),
        records: analysis.recordChoices.map((r) => `${r.recordId}:${r.selectable}`),
      });

      const requestedSet =
        options.deleteRecordIds !== undefined
          ? new Set(options.deleteRecordIds)
          : new Set(analysis.recordChoices.filter((r) => r.defaultChecked).map((r) => r.recordId));

      for (const reqRecId of requestedSet) {
        const choice = analysis.recordChoices.find((c) => c.recordId === reqRecId);
        if (choice && !choice.selectable && !choice.forcedDeleteWithHostApp) {
          throw new AppError(
            'RECORD_STILL_REFERENCED',
            `配置 "${reqRecId}" 仍被其他应用或配置引用 (${choice.lockedBy.join(', ')})，不可勾选删除。`,
          );
        }
      }

      // First detach app -> record edges so selectable records lose this app's incoming edge
      await db.transaction(async (tx) => {
        await tx.query(
          `DELETE FROM public.platform_edges WHERE from_kind = 'app' AND from_id = $1 AND to_kind = 'record'`,
          [appId],
        );
      });

      // Delete selected external records in reverse topological order
      const deletedRecords: string[] = [];
      const toDeleteSelectable = analysis.recordChoices
        .filter((r) => r.selectable && requestedSet.has(r.recordId))
        .map((r) => r.recordId);

      let progress = true;
      const pending = new Set(toDeleteSelectable);
      while (pending.size > 0 && progress) {
        progress = false;
        for (const recId of [...pending]) {
          const blockers = await graph.findExternalBlockers(new Set([`record:${recId}`]), {
            ignoreAppIds: new Set(['workspace', appId]),
          });
          if (blockers.length === 0) {
            await records.delete(recId, { forceInternal: true, actor: options.actor ?? 'mcp' });
            deletedRecords.push(recId);
            pending.delete(recId);
            progress = true;
          }
        }
      }

      // Re-home surviving orphan records to `workspace`
      const retainedRecords: string[] = [];
      for (const choice of analysis.recordChoices) {
        if (choice.forcedDeleteWithHostApp || deletedRecords.includes(choice.recordId)) continue;
        const stillHasApp = await db.query(
          `SELECT 1 FROM public.platform_edges
           WHERE from_kind = 'app' AND to_kind = 'record' AND to_id = $1 LIMIT 1`,
          [choice.recordId],
        );
        if (!stillHasApp.rows[0]) {
          await db.transaction(async (tx) => {
            await graph.upsertEdge(tx, 'app', 'workspace', {
              toKind: 'record',
              toId: choice.recordId,
              via: 'contains',
              origin: 'local',
            });
          });
          retainedRecords.push(choice.recordId);
        }
      }

      const hostedRecords = await records.list({ hostApp: appId, limit: 500 });
      await db.transaction(async (tx) => {
        for (const rec of hostedRecords) {
          await graph.removeNodeEdges(tx, 'record', rec.id);
        }
        for (const tbl of analysis.tablesToDrop) {
          await dbService.dropOwnedTable(tbl.table, tx);
          await graph.removeNodeEdges(tx, 'table', tbl.table);
        }
        await graph.removeNodeEdges(tx, 'app', appId);
        await tx.query(`DELETE FROM public.platform_apps WHERE id = $1`, [appId]);
        await audit.log(
          {
            actor: options.actor ?? 'mcp',
            action: 'app.uninstall',
            targetKind: 'app',
            targetId: appId,
            summary: `Uninstalled application "${analysis.app.name}" (${appId})`,
            detail: {
              droppedTables: analysis.tablesToDrop.map((t) => t.table),
              deletedRecords,
              retainedRecords,
            },
          },
          tx,
        );
      });

      await files.purgeApp(appId);
      await syncTriggers();
      eventBus.publish(
        'platform.app_changed',
        { appId, action: 'uninstall', droppedTables: analysis.tablesToDrop.map((t) => t.table) },
        { app: 'platform' },
      );

      return {
        uninstalled: true,
        appId,
        droppedTables: analysis.tablesToDrop.map((t) => t.table),
        deletedRecords,
        retainedRecords,
        autoremoveCandidates: analysis.autoremoveCandidates,
      };
    },

    async handleWebhook(appId: string, hookId: string, payload: JsonValue) {
      const app = await loadApp(appId);
      if (!app) {
        throw new AppError('APP_NOT_FOUND', '应用不存在。');
      }
      const hook = app.manifest.triggers?.webhooks?.find((w) => w.id === hookId);
      if (!hook) {
        throw new AppError('WEBHOOK_NOT_FOUND', `应用 ${appId} 未声明 Webhook: ${hookId}`);
      }
      const startedAt = Date.now();
      try {
        const res = await runtime.runTriggerEntry(app, {
          entry: hook.entry,
          input: {
            trigger: 'webhook',
            hookId,
            request: payload,
          },
        });
        telemetry.record({
          appId,
          kind: 'webhook',
          target: hookId,
          status: 'ok',
          durationMs: res.durationMs,
          logs: res.logs,
          output: res.output,
        });
        return res;
      } catch (err) {
        telemetry.record({
          appId,
          kind: 'webhook',
          target: hookId,
          status: 'error',
          durationMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },
  };
}

export type AppService = ReturnType<typeof createAppService>;
