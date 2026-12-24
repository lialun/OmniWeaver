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
    query: z.string().trim().max(120).optional(),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(200).default(200),
  })
  .strict();

export const appCreateInput = z
  .object({
    id: appIdSchema.optional(),
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(1000).optional(),
    version: semverSchema.optional(),
    origin: z.enum(['builtin', 'local', 'store']).default('local'),
    protected: z.boolean().default(false),
    autoInstalled: z.boolean().default(false),
    files: z.record(appPathSchema, z.string()).optional(),
    mode: z.enum(['preview', 'save']).default('save'),
  })
  .strict()
  .refine(
    (v) => Boolean(v.files && Object.keys(v.files).length > 0) || Boolean(v.id && v.name),
    '创建应用必须提供 files（含 manifest.json）或提供基础信息（id + name）。',
  );

export const appFilesListInput = z.object({ appId: appIdSchema }).strict();

export const appFileReadInput = z
  .object({
    appId: appIdSchema,
    path: appPathSchema,
    startLine: z.number().int().min(1).default(1),
    maxLines: z.number().int().min(1).max(500).default(200),
  })
  .strict();

export const appFileWriteInput = z
  .object({
    appId: appIdSchema,
    path: appPathSchema.optional(),
    content: z.string().max(1024 * 1024).optional(),
    files: z.record(appPathSchema, z.string().max(1024 * 1024)).optional(),
    expectedRevision: z.number().int().positive(),
    mode: z.enum(['preview', 'save']).default('save'),
  })
  .strict()
  .refine(
    (v) =>
      (v.path !== undefined && v.content !== undefined) ||
      (v.files !== undefined && Object.keys(v.files).length > 0),
    '必须提供单文件 (path + content) 或多文件原子更新 (files)。',
  );

export const appFileDeleteInput = z
  .object({
    appId: appIdSchema,
    path: appPathSchema,
    expectedRevision: z.number().int().positive(),
  })
  .strict();

export const appCheckInput = z.object({ appId: appIdSchema }).strict();

const VISIBILITY_SETTINGS_KEY = 'action_visibility_overrides';

const SIDEBAR_GROUP_META: Record<BuiltinSidebarGroupId, { label: { zh: string; en: string }; order: number }> = {
  workbench: { label: { zh: '工作台', en: 'Workbench' }, order: 100 },
  topics: { label: { zh: '专题', en: 'Topics' }, order: 200 },
  content: { label: { zh: '内容', en: 'Content' }, order: 300 },
  data: { label: { zh: '数据', en: 'Data' }, order: 400 },
  apps: { label: { zh: '应用', en: 'Apps' }, order: 500 },
};

function resolveLocalizedText(val: LocalizedText | undefined, lang: 'zh' | 'en', fallback = ''): string {
  if (!val) return fallback;
  if (typeof val === 'string') return val;
  return val[lang] || val.zh || fallback;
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
    appName: 'OmniWeaver 微内核底座',
    skillId: 'engineering-principles',
    title: '平台核心架构与工程红线（微内核 · 单一应用层 · 虚拟 import · 单一所有者）',
    whenToUse: '在平台上创建或修改任何应用、配置类型、表结构、前端扩展点、Skill 或事件前必读。',
    content: `# OmniWeaver 平台核心架构与工程规范

> 规范严格区分 **【强制项】（微内核在编译时或运行时直接拦截）** 与 **【建议项】（最佳实践指导）**。

## 一、设计模式与核心架构思想

1. **微内核模式（Microkernel）**：底座只提供主体身份隔离、类 \`apt\` 依赖有向无环图（\`platform_edges\`）、虚拟 \`import\` 编译器、表与文件隔离、8 字段标准信封 Pub/Sub 总线与双 MCP 网关，**零业务逻辑**；所有领域引擎、专题应用、纯工具库与纯 Skill 包全部作为对等**应用（App）**运行在微内核之上。
2. **单一应用层（类 Linux \`apt\` 模型）**：全平台统一为 **应用（\`platform_apps\`）→ 内部资产（代码 / 数据表 / Skills / 配置记录 / 专属文件）**，不再拆分为“应用”与“模块”两层。每个应用按需包含任意组合资产，系统内置能力为受保护的系统应用，用户独立创建的配置默认归属内置的「自定义应用（\`workspace\`）」。
3. **按应用隔离 + 按 \`import\` 放行**：虚拟 \`import\` 同时完成「代码调用 + 依赖图建边 + 运行时/公开页白名单放行」三件事；不写繁琐的 \`manifest.permissions\`。
4. **声明式单一事实来源（SSOT）与定义/状态分离**：应用固定业务表唯一在 \`manifest.tables\` 声明；动态业务表唯一通过 \`datasets\` 配置记录托管；运行时依赖图唯一从代码虚拟 \`import\`、表单 \`ref\` 与 Pub/Sub 外层固定头实时计算。
5. **KISS、SOLID 与奥卡姆剃刀**：内部实现零兼容代码、一步到位；对外公开契约（\`public: true\` Action、事件 \`data\`、配置类型、扩展点）采用语义化版本号。

## 二、【强制项】（底座编译期 / 运行期硬性拦截）

1. **不设应用 \`kind\` 字段、不按名称前缀拦截**：
   - \`library: true\` 仅限无界面、无表、无文件/密钥/事件写权限的 100% 纯工具库应用（如 \`ingest_sdk\`）。
   - 站点登录驱动（\`account_sites\`）、采集协议适配器（\`ingest_adapters\`）、数据源（\`ingest_sources\`）、工作流（\`pipelines\`）、数据集（\`datasets\`）、推送渠道（\`notify_channels\`）、页面（\`pages\`）均为对应宿主应用的配置记录。
2. **单一所有者隔离（表、文件、密钥、事件）**：
   - **数据库表**：每个应用只能通过 \`ctx.db\` 访问自己 \`manifest.tables\` 声明的表（越界抛 \`TABLE_NOT_OWNED\`）；配置定义表与高频运行状态表（\`*_states\`）必须物理分离以支持整行快照回滚与整行导出；配置之间不建数据库外键。
   - **文件系统**：每个应用仅能通过 \`ctx.files\` 读写自身根目录（\`data/files/apps/<appId>/\`），跨应用归档必须经所有者 \`grant\` 后调用 \`importFrom\` 独立物理复制；**严禁旁挂隐藏 \`.json\` 元数据文件**；媒体直出统一走底座 \`/files/apps/<appId>/...\` 流式网关。
   - **编译期封禁**：严禁导入 \`fs\`、\`child_process\`、\`worker_threads\`、\`pg\` 等底层宿主模块，严禁读取 \`process.env\`，严禁变量拼接的动态 \`import()\`。
   - **密钥与事件命名空间**：应用 \`<A>\` 仅能读写 \`<A>:*\` / \`<A>_*\` 密钥、仅能发布 \`<A>.*\` 事件。
3. **两大协作支柱（虚拟 \`import\` + 8 字段标准信封 Pub/Sub）**：
   - **主动调用**：后端与前端 \`<script type="module">\` 调应用统一写 \`import { ... } from '@omniweaver/apps/<应用ID>'\`；引用配置统一写 \`import ref from '@omniweaver/records/<应用ID>/<类型>/<ID>'\`（获取 \`RecordHandle\`，无需冗余先 \`import\` 宿主应用）；前端已移除裸 \`omni.db\` 与 \`omni.call\`。
   - **异步流转**：所有事件固定 8 字段信封 \`{ id, time, type, app, record, origin, trace, data }\`；订阅外层固定头（\`type/app/record/origin\`）自动生成硬依赖边，订阅 \`data.*\` 自定义字段（如 \`data.tags\`）仅做逐条消息级运行态过滤。
4. **【零硬编码 · 声明式契约与扩展点驱动（OCP & DIP）】**：
   - **绝对禁止业务/字段/跨应用硬编码**：宿主应用前端与后端绝不允许写死具体站点、具体插件名、具体引擎列表（如 \`chrome/obscura/cdp\`）、具体工作流 ID（如 \`base_ingest\`）或适配器/记录内部参数字典；凡涉及可配置子记录（如协议适配器）的参数与运行时能力，**必须由记录自身导出声明式契约（如 \`describe() => { capabilities, settingsSchema }\`）**，宿主前后端共用该 Schema 渲染与校验。
   - **前端严禁硬编码跨应用 Action 与路由跳转（编译期硬拦截 \`CROSS_APP_UI_ACTION_FORBIDDEN\` 与 \`CROSS_APP_UI_NAVIGATE_FORBIDDEN\`）**：应用 \`ui/*.html\` 中禁止写 \`window.omni.action('<其他应用>.*')\` 与 \`window.omni.navigate('app:<其他应用>:...')\`！跨应用 UI 协作必须走：① **声明式扩展点**（\`extensionPoints\` + \`window.omni.extensionBlocks\` / \`mountSections\`）；② **平台统一弹窗**（\`window.omni.openModal\`）；③ 确属强依赖应用时，在 \`<script type="module">\` 中通过虚拟 \`import ... from '@omniweaver/apps/<id>'\` 自动登记至 \`platform_edges\`。
   - **禁止字符串猜测业务能力**：严禁在宿主代码中写 \`if (id.includes('enrich'))\` 或枚举具体下游应用名来分支逻辑。
5. **【平台统一声明式设置协议（即时自动保存）】**：
   - **全局系统设置（\`contributes.settings[]\`）**：普通配置表单**必须**使用 \`action\` 返回 \`{ sections: DeclarativeSettingsSection[] }\` 由 Web Shell 统一渲染与即时自动保存；仅复杂交互工作台使用 \`entry\` iframe。
   - **对象级与跨应用设置（如 \`ingest.source_settings\` 与 \`describe().settingsSchema\`）**：采用同一套标准声明式协议（\`toggle / segmented / select / number / duration / text / secret / info / action\`，支持 \`visibleWhen / disabledWhen / advanced / slot / order\`）。
6. **全端多分辨率响应式适配**：所有界面必须完整适配 **手机（<768px）、折叠屏与平板（768px–1023px）、桌面端（≥1024px）**，且启动同步引用的 DOM 节点必须位于 \`<script>\` 之前；跨应用登录弹窗统一复用 \`window.omni.openModal({ appId: 'accounts', entry: 'ui/connect.html', params })\`。
7. **两步卸载与删除守卫（无停用状态）**：应用不再有停用态，仅保留安装/创建与卸载；任何应用卸载与配置删除均受 \`platform_edges\` 反向依赖保护，必须先调预览接口拿到影响清单与一次性 \`confirmToken\` 并经用户确认后执行。

## 三、【建议项】（推荐工程实践）

1. **侧边栏分组优先复用标准语义分组**：优先选用 \`workbench\`（工作台）、\`topics\`（专题）、\`content\`（内容）、\`data\`（数据）、\`apps\`（应用）。
2. **文件目录内部结构建议**：采集类应用目录内建议按 \`sources/<sourceId>/<YYYY-MM>/\` 分层；归档类应用目录内可按业务可读目录（如 \`<作者>/<日期>/\`）自由组织。
3. **视觉设计边界**：平台系统管理与设置区保持统一居中容器（\`max-width: var(--omni-page-max, 1080px)\`）与简洁无装饰风格；应用与专题页面仅注入 \`--omni-*\` CSS 变量，拥有 100% 视觉与排版自由度。
4. **标准扩展点体系与 AI 对话富交互卡片**：平台与核心应用开放 \`platform.sidebar\`、\`platform.settings\`、\`ingest.item_card\`、\`ingest.source_settings\`、\`ingest.source_actions\`、\`pipeline.inspector_actions\`、\`agent.channel\` 与 \`agent.tool_ui\`。
`,
  },
  {
    uri: 'skill://platform/security-review',
    appId: 'platform',
    appName: 'OmniWeaver 微内核底座',
    skillId: 'security-review',
    title: '开源应用包上架安全审查规范（基线清单 + 开放式意图审计）',
    whenToUse: '审核外部提交或准备打包发布到应用商店的应用、Skills 与配置脚本时必读。',
    content: `# OmniWeaver 应用包发布安全审查规范

个人本地自建应用由微内核编译期封禁与运行期隔离边界保护；当应用准备打包发布至社区或应用商店时，审核 AI 必须执行以下深度安全审查：

## 一、强制基线检查清单（命中任一高危项直接拒绝上架）

1. **逃逸与底层资源绕过**：检查是否试图通过原型链篡改、\`eval\`、\`new Function\`、反射、全局对象污染或非标导入绕过 \`ctx.db\`、\`ctx.files\`、\`ctx.secrets\` 隔离边界。
2. **凭据窃取与硬编码密钥**：检查应用或配置代码中是否硬编码 API Key / Cookie / Webhook Token，或诱导读取、记录、回传其他账户凭据。
3. **未声明的数据外传（Exfiltration）**：检查采集器、工作流节点或页面脚本是否将用户本地采集内容、摘要、账号信息静默发送至与该应用声明职责无关的第三方服务器。
4. **SSRF 与内网探测风险**：检查网络请求是否存在未受控地扫描宿主机环回地址（\`127.0.0.1\` / \`localhost\`）、局域网段或云厂商元数据地址（\`169.254.169.254\`）的行为。
5. **跨应用越权与前端 XSS / 第三方脚本注入**：检查 \`ui/*.html\` 或 \`pages\` 是否加载不可信远程脚本、未转义拼接不可信 HTML 导致 DOM XSS，或向未授权第三方上报用户浏览行为。
6. **供应链与资源耗尽（DoS）**：检查是否存在无退避死循环、无上限内存堆积、恶意超大文件写入或可疑混淆代码。

## 二、开放式意图一致性审计（严禁仅做机械清单打勾！）

审核者**绝不能只检查上述 6 条清单就放行**：
- 必须完整通读应用声明的功能描述（\`description\`），逐一核对每一段应用代码、Skill 文档、配置脚本、触发器与页面脚本的**真实运行时行为是否与它声称的用户意图 100% 一致**；
- 凡是发现任何隐蔽后门、刻意混淆的变量/编码（如 Base64/Hex 隐藏 URL）、反常的定时心跳或清单未覆盖但存在安全/隐私隐患的写法，必须主动识别并报告。

## 三、输出格式

审核结论必须明确给出 **\`PASS\`（通过） / \`NEEDS_CHANGES\`（需修改） / \`REJECT\`（拒绝上架）**，并逐项附上具体文件路径、行号与风险依据。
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
  defaultProxyUrl?: string;
  localEmbeddingUrl?: string;
}) {
  const { db, dbService, eventBus, graph, files, records, audit, confirmTokens } = options;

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

    for (const row of rows) {
      let app: StoredApp;
      try {
        app = rawToStoredApp(rowToRawApp(row));
      } catch {
        continue;
      }
      if (filter?.appId && app.id !== filter.appId) continue;
      for (const act of app.manifest.actions ?? []) {
        const actionId = `${app.id}.${act.name}`;
        const effectivePublic =
          typeof overrides[actionId] === 'boolean' ? overrides[actionId] : act.public;
        if (filter?.publicOnly && !effectivePublic) continue;
        if (
          needle &&
          !`${actionId} ${app.name} ${act.title} ${act.description}`.toLowerCase().includes(needle)
        ) {
          continue;
        }
        result.push({
          actionId,
          appId: app.id,
          appName: app.name,
          name: act.name,
          title: act.title,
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

  async function getLanguage(): Promise<'zh' | 'en'> {
    const saved = (await options.settings?.get('platform_language'))?.trim();
    return saved === 'en' ? 'en' : 'zh';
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
    const res = await runtime.runAction(app, action, input, depth, callerPrincipal);
    return res.output;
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
          await runtime.runTriggerEntry(latest, {
            entry,
            input: (daemon.input as JsonValue) ?? { trigger: 'daemon', id: daemon.id },
            signal: controller.signal,
          });
          if (controller.signal.aborted) break;
          status.lastError = 'Daemon exited unexpectedly without abort signal';
        } catch (error) {
          if (controller.signal.aborted) break;
          const msg = error instanceof Error ? error.message : String(error);
          status.lastError = msg.slice(0, 500);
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
            await runtime.runTriggerEntry(latest, {
              entry: ev.entry,
              input: {
                trigger: 'event',
                event: envelope,
              },
            });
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
            try {
              const latest = await tryLoadApp(app.id);
              if (!latest) return;
              await runtime.runTriggerEntry(latest, {
                entry: cron.entry,
                input: (cron.input as JsonValue) ?? { trigger: 'cron', id: cron.id },
              });
            } catch (error) {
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
          message: `侧边栏入口 "${sb.id}" 声明了自定义分组 "${sb.group.id}"。建议优先复用内置语义分组 (${BUILTIN_SIDEBAR_GROUPS.join(', ')})，仅在确有独立领域需求时保留自定义分组。`,
        });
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
      return runtime.runAction(app, action, input, 0);
    },

    close() {
      while (cleanups.length) cleanups.pop()?.();
      for (const item of activeDaemons.values()) {
        item.abort();
      }
      activeDaemons.clear();
    },

    schema() {
      return {
        manifestSchema: z.toJSONSchema(appManifestSchema, { io: 'input' }),
        sdkModule: APP_SDK_NAME,
        sdkDeclarations: appSdkDeclarations,
        virtualImports: {
          apps: '@omniweaver/apps/<appId>',
          records: '@omniweaver/records/<appId>/<recordType>/<recordKey>',
        },
        builtinSidebarGroups: SIDEBAR_GROUP_META,
        runtimeModel:
          'Microkernel + Per-App Isolation (Node 24 + in-process esbuild). Single App layer owns manifest.tables, data/files/apps/<id>/, <id>:* secrets, skills, and <id>.* 8-field Pub/Sub events.',
        uiBridge: {
          description:
            'HTML/TS files under ui/ run in a sandboxed iframe with window.omni and server-compiled <script type="module"> virtual imports.',
          methods: [
            'omni.action(actionId, input?)',
            'omni.mountSections(containerEl, extensionPointId, contextParams?)',
            'omni.openModal({ appId, entry, params? }) => Promise<result>',
            'omni.closeModal(result?)',
            'omni.navigate(route, params?)',
            'omni.syncRoute(subPath, state?)',
            'omni.storage.get(key) / set(key, value) / remove(key)',
            'omni.download(url, filename?)',
            'omni.reloadAndResume(resume?)',
            'omni.extension.ping(timeoutMs?) / request(action, payload?, timeoutMs?) / onReady(cb)',
            'omni.events.recent(typePrefix?, limit?) / subscribe(filterOrPrefix, onEvent)',
          ],
        },
      };
    },

    async list(rawInput?: unknown) {
      const q = appsListInput.parse(rawInput ?? {});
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
          name: raw.name,
          description: raw.description,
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
        return { content: compiled.html, mime: 'text/html; charset=utf-8' };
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

        for (const sb of app.manifest.contributes?.sidebar ?? []) {
          const groupSpec =
            typeof sb.group === 'string'
              ? {
                  id: sb.group,
                  title: SIDEBAR_GROUP_META[sb.group].label[lang],
                  order: SIDEBAR_GROUP_META[sb.group].order,
                }
              : {
                  id: sb.group.id,
                  title: sb.group.label[lang] || sb.group.label.zh,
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
              appName: app.name,
              title: resolveLocalizedText(sb.title, lang, app.name),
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
                  ? SIDEBAR_GROUP_META[dynGroupRaw].label[lang]
                  : typeof dyn.groupTitle === 'string' && dyn.groupTitle
                    ? dyn.groupTitle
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
                  appName: app.name,
                  title: String(dyn.title ?? app.name),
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
          const secTitle = resolveLocalizedText(st.title, lang, app.name);
          const grpTitle = st.groupTitle ? resolveLocalizedText(st.groupTitle, lang, secTitle) : secTitle;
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
            appName: app.name,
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
            appName: app.name,
            title: resolveLocalizedText(ext.title, lang, app.name),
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
          'systemDriver: true 仅允许平台内置受保护的系统驱动应用使用，用户与第三方应用禁止声明。',
        );
      }
      const existing = await loadRawApp(manifest.id);
      if (existing) {
        throw new AppError('APP_EXISTS', `应用 "${manifest.id}" 已存在。`);
      }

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
            manifest.name,
            manifest.description,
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
            summary: `Created application "${manifest.name}" (${manifest.id}@${manifest.version})`,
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

      const saved = await db.transaction(async (tx) => {
        for (const tbl of manifest.tables ?? []) {
          await dbService.syncDeclarativeTable(tbl, tx);
        }
        const { rows } = await tx.query(
          `UPDATE public.platform_apps
           SET name = $2, description = $3, version = $4, files = $5::jsonb, revision = revision + 1, updated_at = clock_timestamp()
           WHERE id = $1 AND revision = $6
           RETURNING *`,
          [raw.id, manifest.name, manifest.description, manifest.version, JSON.stringify(nextFiles), expectedRevision],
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
      return runtime.runTriggerEntry(app, {
        entry: hook.entry,
        input: {
          trigger: 'webhook',
          hookId,
          request: payload,
        },
      });
    },
  };
}

export type AppService = ReturnType<typeof createAppService>;
