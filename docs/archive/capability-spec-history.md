> Historical design. Not the current implementation contract.

# 能力规范：Skills、MCP、Roles 与扩展包

> **状态**：实施契约；MCP、动态认证、repairId、对话读取和 skills bootstrap 已实现，真实第三方客户端/站点验收见开发说明。  
> **最后更新**：2026-10-29  
> **用途**：规定 OmniWeaver 中 Skills、MCP 工具、Roles、扩展包的格式、开发流程和验收标准。  
> **相关文档**：[AI 能力层设计](./ai-capability-layer.md)、[架构理论解释](./architecture-theory.md)
> **阅读顺序**：架构文档确定职责和流程；本文确定接口类型、状态、错误和验收约束。本文示例都是目标契约，不能据此声称现有 API 已实现。

---

## 0. 原则

1. **能复用标准就复用标准。** Skills 用 Agent Skills 开放格式；仓库指令用 AGENTS.md；MCP 用官方协议。
2. **不发明新的 manifest 体系。** 目录 + `SKILL.md` + `package.json` 足够。
3. **内容克制，机制完整。** 不追求大量 Skills/Roles；追求校验、分发、权限和测试可靠。
4. **Skill 是指导，不是安全边界。** 安全由 MCP Token 认证、工具内部校验和写操作验证保证。
5. **分清三种事实来源。** 业务代码负责执行约束；工具定义负责 MCP 协议契约；Skills/Roles 负责操作指导。工具 schema 和文档可以生成，业务约束和指导内容不能假装自动生成。
6. **MCP-first。** 所有 Web UI 可执行的业务操作都必须能通过 MCP 完成；Web UI 是第一方客户端，不是唯一入口。纯界面交互和必须由人完成的扫码除外。

---

## 1. 采用的外部标准

### 1.1 Agent Skills

Skills 使用 Agent Skills 开放标准（agentskills.io）。

最小结构：

```text
skills/<skill-id>/
  SKILL.md
  references/   # 可选
  scripts/      # 可选
  assets/       # 可选
```

`SKILL.md` 最小 frontmatter：

```yaml
---
name: omniweaver-add-source
description: 为 OmniWeaver 新增或修改数据源，先研究接口，再预览和保存。
---
```

规则：

- `name`：最多 64 字符，小写字母、数字、连字符；必须匹配目录名。
- `description`：最多 1024 字符；说明“做什么”和“什么时候用”。
- 可选 `license`、`compatibility`；不写 `version`、`hash`、`updatedAt`。
- Agent Skills 上游建议主 `SKILL.md` 控制在约 500 行 / 5000 tokens，但这不是硬限制。
- OmniWeaver 不设统一行数上限；要求主线清晰、可扫描，详细资料放 `references/`，可执行代码放 `scripts/`，模板放 `assets/`。
- 评估标准是任务可读性和上下文成本，不是行数。
- 按需披露：启动只加载 name/description，任务匹配时再读取正文。

### 1.2 AGENTS.md

仓库级开发指令使用 AGENTS.md：

```text
AGENTS.md
apps/server/AGENTS.md
packages/collector-sdk/AGENTS.md
```

只放：

- 构建/测试命令
- 目录结构
- 不可破坏的约束
- 安全/质量要求
- 去哪里读详细设计

不把完整 API 文档复制进 AGENTS.md。  
详细内容放 `docs/`，由 Skill 按需读取。

### 1.3 MCP

MCP 是协议，不是 HTTP API 的别名。HTTP 只是 Streamable HTTP 传输：

```text
MCP Client
  ⇄ MCP 协议（JSON-RPC）
  ⇄ Streamable HTTP 或 stdio
  ⇄ OmniWeaver MCP Server
  ⇄ 共享业务 service
```

MCP 工具调用共享 service，不通过 HTTP 调自己的 REST 路由。现有 REST API 是 Web UI/运维接口，不是 MCP 实现。

MCP 使用官方 2026-07-28 规范。

TypeScript SDK 使用 v2 拆分包：

```text
@modelcontextprotocol/server
@modelcontextprotocol/client
@modelcontextprotocol/node
```

不要使用 `@modelcontextprotocol/sdk@1.x`；v1 只实现到 MCP 2025-11-25。

规范要求：

- tool name 使用 snake_case
- 一个工具只做一件事
- 必须提供 `description`、`inputSchema`、`outputSchema`
- 使用 `annotations`：`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`
- 错误码稳定、可恢复
- 不返回密钥、Cookie、完整敏感响应
- 采集、预览、来源更新同步；修复通过 repairId 异步查询；登录使用独立的内存会话，不引入通用 operation/job

`annotations` 的含义：

- `readOnlyHint`：调用是否不产生副作用。`false` 不代表一定写平台数据，可能只是访问网络/执行代码。
- `destructiveHint`：是否可能删除或不可逆修改数据。
- `idempotentHint`：相同参数重复调用不会产生额外的修改效果，不要求响应内容完全相同。创建来源、运行和发起修复没有通用幂等保证，必须标为 false。
- `openWorldHint`：是否与开放世界/第三方系统交互，而不是只读平台内部数据。

这些是提示，不是权限；Token 默认全权限，真正约束来自工具内部校验。

参考：

- MCP Tools：<https://modelcontextprotocol.io/specification/2026-07-28/server/tools>
- MCP Caching：<https://modelcontextprotocol.io/specification/draft/server/utilities/caching>
- MCP Prompts：<https://modelcontextprotocol.io/specification/2026-07-28/server/prompts>

---

## 2. Skills 规范

> 本节的旧 Role 相关实现细节正在按无 Role 方案迁移；当前目标为 `skills/operator` 与 `skills/developer` 两类 Skill。共享来源语义和研究资料由 `omniweaver-overview/references/` 唯一维护，任务 Skill 引用它们。

### 2.0 Skill 放在哪里

Agent Skills 标准只规定 **Skill 目录内部的结构**，不规定必须放在哪个根目录。

```text
skill-name/
  SKILL.md
  references/
  scripts/
  assets/
```

至于客户端从哪里发现 Skill，由各客户端决定：

- OpenCode 支持项目 `.opencode/skills`、`.agents/skills`、`.claude/skills`，也支持配置 `skills: [...]` 数组，可指向多个目录并按 ID 合并。
- Codex、Claude Code、Cursor 等客户端的扫描路径是固定的，不能指向任意目录。
- 位置本身不是标准的一部分；能力契约是 `SKILL.md` 内容、MCP 工具和 Role。

仓库内分两个集合，同一个 Skill ID 只能存在一份文件：

```text
skills/operator/              # 运行时 Agent：MCP skills_list / context_bootstrap
  omniweaver-overview/
  omniweaver-auth/
  omniweaver-add-source/      # 开发与运行时共用
  omniweaver-repair-source/   # 开发与运行时共用
skills/developer/             # 仅框架开发 Agent
  omniweaver-development/
  omniweaver-auth-platform/
```

规则：

- 开发 Agent 看到两个集合的并集，因为改框架时需要知道平台对 Agent 的承诺。
- 内部/外部 Agent 只由 MCP Server 读取 `skills/operator`。
- 共用技能只有一份文件；不允许同一 ID 出现在两个集合（`npm run check` 会失败）。
- 差异用 Role 的 skills 列表表达，不复制目录。

### 2.0.1 项目内让多个 Agent 自动发现

各客户端的发现路径固定且互不兼容，跨平台仓库不能靠提交软链解决：Windows 默认不解析软链（检出成普通文件），GitHub ZIP 下载同样会丢失链接。因此仓库只保存真实目录，入口按需生成：

| Agent | 发现路径 | 接入方式 |
|---|---|---|
| OpenCode | `.claude/skills/`、`.agents/skills/` | `npm run skills:sync` 生成 |
| Claude Code | `.claude/skills/` | `npm run skills:sync` 生成 |
| Codex | `.agents/skills/` | `npm run skills:sync` 生成 |
| Cursor / 其他 | `.agents/skills/` 等 | `npm run skills:sync` 生成，或直接用 MCP `context_bootstrap` |

仓库里不放任何客户端的专用配置（例如 `opencode.json` 的 `skills` 数组）：一旦只对某个客户端做配置，其他客户端就会被悄悄落下。
所有客户端统一走 `scripts/skills-sync.mjs` 生成的入口：

```sh
npm install          # prepare 自动执行
npm run skills:sync  # 或手动补一次
```

注意：

- 脚本把两个集合的并集镜像成 `.claude/skills/`、`.agents/skills/`：POSIX 用软链，Windows 用 junction（不需要开发者模式或管理员权限），链接不可用时退化为复制。
- 这些入口在 `.gitignore` 里，不提交；新克隆的机器跑一次即可。
- 会话开始前没生成入口时，`AGENTS.md` 会让 Agent 自己执行这条命令（Claude Code 在无 `CLAUDE.md` 时会回退读取 `AGENTS.md`）。
- 平台 operator Skills 不通过客户端自动发现，由 MCP Server 读取 `skills/operator`。

### 2.1 两类 Skills

```text
developer skills
  → 本地开发 Agent
  → 修改平台源码、框架、MCP、测试

operator skills
  → 内部/外部 Agent（也进入开发 Agent 的上下文）
  → 通过 MCP 操作平台
```

暴露方向是单向的：

- 外部 Agent 只拿 `skills/operator`，不拿“如何修改 OmniWeaver 源码”的 Skill。
- 开发 Agent 同时加载两个集合，因为改框架要遵守平台对 Agent 的承诺。
- 两个集合共用的技能只有一份文件（`omniweaver-add-source`、`omniweaver-repair-source` 放在 `skills/operator`）。

生成的入口示意（内容仍在两个真实目录，入口不进 git）：

```text
.claude/skills/                  # npm run skills:sync 生成
.agents/skills/                  # npm run skills:sync 生成
  omniweaver-overview/       -> skills/operator/omniweaver-overview
  omniweaver-auth/           -> skills/operator/omniweaver-auth
  omniweaver-add-source/     -> skills/operator/omniweaver-add-source
  omniweaver-repair-source/  -> skills/operator/omniweaver-repair-source
  omniweaver-development/    -> skills/developer/omniweaver-development
  omniweaver-auth-platform/  -> skills/developer/omniweaver-auth-platform
```

`contract`、`error-codes`、`platform-overview` 等公共内容由 Skill 的 `references/` 承载，不复制到第二个技能目录。

### 2.2 作者规则

- 用用户会说的词描述触发场景。
- 先写流程，再写边界，最后写示例。
- 不复制完整 SDK 文档；引用 `references/collector.md` 或 `platform_contract`。
- 不在 Skill 中硬编码 Token、Cookie、内部路径。
- 不在 Skill 中写未经验证的接口。
- 一个 Skill 只解决一类任务。
- 主线开始变长、反复出现细节时，把细节拆到 references；不以 500 行为硬门槛。
- 新增/修改 Skill 必须更新索引或校验测试。

### 2.3 校验

启动/构建时自动扫描：

- 目录与 `name` 一致
- `name` 符合规范
- `description` 非空
- 无 symlink 越界
- 文件大小在上限内
- Role 引用的 Skill 存在

不维护手工 `manifest.json`。

---

## 3. Roles 规范

Role 是**任务上下文**，不是安全边界，也不决定 MCP 工具列表。

### 3.1 最小 frontmatter

```yaml
---
name: source-maintainer
description: 维护数据源，研究接口、预览、保存和运行来源。
skills:
  - omniweaver-overview
  - omniweaver-add-source
  - omniweaver-repair-source
---
```

正文：

- 职责
- 适用任务
- 禁止事项
- 需要用户确认的操作
- 输出格式
- 常见失败处理

不写：

- MCP 工具白名单
- 复杂 inputs/outputs schema
- ownership_resolution
- 版本兼容字段

### 3.2 Role 选择

MCP 连接后工具列表固定，Role 在任务开始时选择：

```text
用户输入任务
→ 模型调用 roles_list
→ 模型选择 Role
→ context_bootstrap(role)
→ 获得 system prompt / skills / 指令
```

Role 选错只影响行为质量，不影响权限。

---

## 4. MCP 工具规范

### 4.1 命名

使用 snake_case，服务前缀可选：

```text
sources_list
sources_get
sources_preview
sources_run
sources_repair
platform_overview
context_bootstrap
browser_navigate
```

MCP 工具名统一使用 snake_case；文档、Skill、测试和客户端配置必须使用同一名称。

### 4.2 工具定义

每个工具必须包含：

```text
name
title
description
inputSchema
outputSchema
annotations
errors
examples
```

`description` 至少说明：

- 做什么
- 何时使用
- 何时不要使用
- 返回值
- 常见错误

### 4.3 读写

- `read`：不修改来源、采集结果、配置、凭据等平台业务数据。
- `write`：创建、修改、删除平台业务数据。
- 正式资产写入属于 write，即使底层存在文件系统。
- 审计日志、缓存、临时会话不影响 effect 分类。
- 预览、浏览器研究、连接测试可以属于 read，但必须标注外部副作用。
- 预览/研究截图和下载使用有过期时间的临时资产；正式采集/保存才写正式资产。
- 工具的 `read` / `write` 只描述是否修改平台业务数据；Token 默认全权限，不做 scope。
- 危险工具使用 `destructiveHint: true`；Token 全权限，是否追加人类确认由客户端决定。
- 采集、预览、来源更新同步；修复通过 repairId 异步查询；登录使用独立的内存会话，不引入通用 operation/job。

### 4.4 错误

统一错误结构：

```json
{
  "code": "SOURCE_NOT_FOUND",
  "message": "Source not found",
  "details": {}
}
```

错误消息必须：

- 说明发生了什么
- 说明期望什么
- 给出一个修复方向
- 不包含密钥、Cookie、堆栈

### 4.5 平台字段与 MCP 字段的映射

不要让平台内部字段变成 MCP 协议不认识的字段。

| 平台内部 | MCP 协议 |
|---|---|
| `effect` | 文档分类，不直接放进 tool definition |
| `errors` | 业务错误映射为 `isError: true` 的 tool execution error |
| `examples` | 写进 `description` 或 Skill，不作为协议字段 |
| `readOnlyHint` | `annotations.readOnlyHint` |
| `destructiveHint` | `annotations.destructiveHint` |
| `openWorldHint` | `annotations.openWorldHint` |
| `idempotentHint` | `annotations.idempotentHint` |
| 成功结果 | `structuredContent` 符合 `outputSchema` |
| 无效/撤销 Token | HTTP 认证层 401，工具 handler 不执行 |
| JSON-RPC 请求结构错误 | JSON-RPC protocol error |
| 工具参数缺失/格式错误/越界 | tool execution error，`isError: true`，错误码 `INVALID_ARGUMENT` |

### 4.6 完整工具样例

#### 工具定义

```json
{
  "name": "sources_get",
  "title": "Get source",
  "description": "Read a source by id. Returns config but never secret values.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "id": {
        "type": "string",
        "format": "uuid"
      },
      "includeCode": {
        "type": "boolean",
        "default": false
      }
    },
    "required": [
      "id"
    ],
    "additionalProperties": false
  },
  "outputSchema": {
    "type": "object",
    "properties": {
      "id": {
        "type": "string",
        "format": "uuid"
      },
      "name": {
        "type": "string"
      },
      "url": {
        "type": "string"
      },
      "type": {
        "type": "string",
        "enum": [
          "rss",
          "web",
          "api",
          "custom"
        ]
      },
      "config": {
        "type": "object"
      },
      "useProxy": {
        "type": "boolean"
      },
      "enabled": {
        "type": "boolean"
      },
      "intervalSeconds": {
        "type": "integer"
      },
      "repairing": {
        "type": "boolean"
      },
      "code": {
        "type": "string"
      },
      "codeHash": {
        "type": "string"
      },
      "loginStatus": {
        "type": "boolean"
      },
      "loginCheckedAt": {
        "type": [
          "string",
          "null"
        ]
      },
      "loginError": {
        "type": [
          "string",
          "null"
        ]
      },
      "createdAt": {
        "type": "string",
        "format": "date-time"
      },
      "updatedAt": {
        "type": "string",
        "format": "date-time"
      },
      "nextRunAt": {
        "type": "string",
        "format": "date-time"
      }
    },
    "required": [
      "id",
      "name",
      "url",
      "type",
      "config",
      "useProxy",
      "enabled",
      "intervalSeconds",
      "repairing",
      "codeHash",
      "loginStatus",
      "loginCheckedAt",
      "loginError",
      "createdAt",
      "updatedAt",
      "nextRunAt"
    ]
  },
  "annotations": {
    "readOnlyHint": true,
    "openWorldHint": false
  }
}
```

#### 成功结果：完整 CallToolResult

成功结果由协议适配层补齐 `resultType` 和 `content`：

```json
{
  "resultType": "complete",
  "content": [
    {
      "type": "text",
      "text": "{\"id\":\"d760826e-3617-4c98-a62a-3c0c38e387e2\",\"name\":\"示例来源\",\"url\":\"https://example.com/feed\",\"type\":\"rss\",\"config\":{},\"useProxy\":false,\"enabled\":false,\"intervalSeconds\":600,\"codeHash\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"loginStatus\":false,\"loginCheckedAt\":null,\"loginError\":null,\"createdAt\":\"2026-10-28T14:00:00.000Z\",\"updatedAt\":\"2026-10-28T14:00:00.000Z\",\"nextRunAt\":\"2026-10-28T14:10:00.000Z\",\"repairing\":false}"
    }
  ],
  "structuredContent": {
    "id": "d760826e-3617-4c98-a62a-3c0c38e387e2",
    "name": "示例来源",
    "url": "https://example.com/feed",
    "type": "rss",
    "config": {},
    "useProxy": false,
    "enabled": false,
    "intervalSeconds": 600,
    "codeHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "loginStatus": false,
    "loginCheckedAt": null,
    "loginError": null,
    "createdAt": "2026-10-28T14:00:00.000Z",
    "updatedAt": "2026-10-28T14:00:00.000Z",
    "nextRunAt": "2026-10-28T14:10:00.000Z",
    "repairing": false
  }
}
```

`structuredContent` 必须符合 `outputSchema`。content.text 提供同一结果的完整 JSON，供只把文本交给模型的客户端使用。

#### 业务失败：tool execution error

```json
{
  "resultType": "complete",
  "isError": true,
  "content": [
    {
      "type": "text",
      "text": "{\"code\":\"SOURCE_NOT_FOUND\",\"message\":\"Source does not exist; list sources and choose an existing id\"}"
    }
  ]
}
```

#### 参数错误

JSON-RPC 请求结构错误使用协议错误；工具参数缺失、格式错误、越界属于 tool execution error：

```json
{
  "resultType": "complete",
  "isError": true,
  "content": [
    {
      "type": "text",
      "text": "{\"code\":\"INVALID_ARGUMENT\",\"message\":\"id must be a UUID\",\"details\":{\"field\":\"id\"}}"
    }
  ]
}
```

#### 资源正在处理

```json
{
  "resultType": "complete",
  "isError": true,
  "content": [
    {
      "type": "text",
      "text": "{\"code\":\"SOURCE_BUSY\",\"message\":\"Source is currently being repaired; query its state before retrying\"}"
    }
  ]
}
```

### 4.7 统一登录工具契约

站点登录代码存数据库，在 QuickJS 执行；协议/SDK、绑定政策和事件模型详见[动态认证规范](./dynamic-auth-spec.md)。本文只定义 Web/MCP 的公开视图。新增登录 method、输入字段、动作、算法模块和站点不修改本节协议。标准 OAuth 使用宿主协议实现；站点密码加密/签名使用通用隔离计算或受控页面执行。

#### 公共类型与发现

```ts
type IsoDateTime = string; // ISO 8601 UTC，实际校验 RFC 3339
type Verification = 'verified' | 'unverified';
interface PublicError {
  code: string;
  message: string;
  details?: Record<string, string | number | boolean | null>;
}
interface AuthMethodView {
  id: string; // 动态标识，不是 qr/cookie/token 的平台 enum
  label: string;
  description?: string;
  verification: 'required' | 'optional';
  available: boolean;
  unavailableReason?: string;
  requiredCapabilities: string[]; // 全局共享与本方法需求合并后的发现结果
}
interface AuthGroupView {
  key: string;
  label: string;
  driverKey: string;
  driverHash: string;
  methods: AuthMethodView[];
  defaultMethod: string | null;
  error?: PublicError;
  sourceIds: string[];
  sourceNames: string[];
  secretNames: string[];
  configured: boolean;
  lastCompletedMethod: string | null; // 宿主记录最近完成的方法
  configuredSourceCount: number;
  verification: 'not_configured' | 'unverified' | 'verified' | 'invalid';
  lastCheckedAt: IsoDateTime | null;
  lastError: string | null;
}
```

`auth_groups({}) → {items:AuthGroupView[]}` 按 key 排序；`auth_status({key}) → AuthGroupView` 只读现状，不检查网络。methods 按全局 requiredCapabilities 与各 method.requiredCapabilities 分别检查，结合 binding 授权生成 available；不能因为 OAuth 方法缺 capability 而禁用同驱动 Cookie 导入。defaultMethod 必须存在且可用，不能靠数组顺序猜。

认证组的身份来自 auth_bindings，来源 config.auth.group 引用它。组无成员仍可查询配置，但 start 返回 AUTH_GROUP_EMPTY；缺驱动/版本/能力时返回 error 和不可用原因，不能伪造可登录。configured 按 lastCompletedMethod 对应的 method.outputs 检查所有成员必需映射，不要求 QR/Cookie/Token 等替代方法的不同输出同时存在；未完成过导入时为 false。verification 由可靠检查记录派生，普通采集成功不自动设 verified。

#### 通用交互视图

```ts
// InteractionDraft / DisplayBlock / InputField 定义在 dynamic-auth-spec.md §4。
// 实现中通过 collector-sdk/auth 公共类型导入，不在 HTTP/MCP 维护副本。
interface InteractionView extends InteractionDraft {
  id: string;
  expiresAt: IsoDateTime;
}
interface LoginBase {
  sessionId: string;
  authGroup: string;
  driverKey: string;
  driverHash: string;
  method: string;
  createdAt: IsoDateTime;
  expiresAt: IsoDateTime;
  fallbackUrl: string;
  pollAfterMs: number;
}
interface LoginResult {
  credentialsSaved: true;
  verification: Verification;
  affectedSourceIds: string[];
  savedAt: IsoDateTime;
  expiresAt?: IsoDateTime; // 本次凭据明确到期时提供，未知不猜测
}
type LoginSessionView = LoginBase & (
  | { status: 'waiting_user'; interaction: InteractionView; error?: PublicError }
  | { status: 'validating' }
  | { status: 'succeeded'; result: LoginResult; finishedAt: IsoDateTime }
  | { status: 'failed' | 'expired' | 'cancelled'; error: PublicError; finishedAt: IsoDateTime }
);
```

`succeeded` 表示本次流程和凭据保存完成；只有 verification=verified 才显示“已验证登录”。未验证导入的 method 必须明确声明 optional，并显示“凭据已保存未验证”。未知输入/无效 Token/网络失败不自动降级为 unverified。

卡片不带登录方式 kind；由 text/image/code/link、fields、actions 组合。设备码、OTP、OAuth 并不引入新的顶层 interaction。所有卡片由宿主补 id/expiresAt、校验链接与图片归属；前端不执行 HTML/JS/正则。

#### 四个工具

| 工具 | 输入 | 返回与效果 |
|---|---|---|
| auth_login_start | {key,method?} | LoginSessionView；effect=write，创建可最终提交凭据的登录流程 |
| auth_login_get | {sessionId} | LoginSessionView；effect=read，不推进 driver/协议任务 |
| auth_login_submit | {sessionId,interactionId,actionId,submissionId,values} | LoginSessionView；effect=write，接受动作后通常返回 validating |
| auth_login_cancel | {sessionId} | LoginSessionView；effect=write，幂等，取消未提交工作 |

- start 验证 binding/definition/capability 与组成员，取得 auth 组锁后固定代码快照，发送 begin 事件。默认 method=defaultMethod；不知道 method 时重新发现，不按名字映射。
- driver 在一次事件内可完成、失败或返回 wait。start 可能返回 waiting_user、validating 或即时终态，不假设必须展示一个表单。
- 同组一个活动会话，全服务最多 4 个。已存在返回 AUTH_GROUP_BUSY 并提供 activeSessionId；会话默认 10 分钟，binding 可设置最多 30 分钟。终态内存保留 10 分钟；get 不延长寿命。
- get 读取当前状态，pollAfterMs 进行中默认 2000、终态 0。后端 timer/callback/protocol 事件自行推进；客户端轮询不能增加设备码授权服务器请求次数。
- submit.values 为 Record<string,string|boolean>。字段必须来自对应 action.submitFields，必填规则仅作用于这些字段；类型、长度、总大小校验失败返回 INVALID_ARGUMENT，错误不含值。宿主把 sensitive 字段封装成 AuthRef 后才传给 guest。
- submissionId 为客户端每次动作生成的 UUID；相同 ID/相同值重试返回现状，不再次执行；相同 ID 不同值返回 INPUT_CONFLICT。步骤已被消费时只允许已接受 ID 的重试，其他返回 INTERACTION_STALE。新步骤和新 action 产生新的 submissionId。
- 旧 interactionId、过期 session、未声明 action 均不能执行；不支持字段/显示元素的客户端转 fallbackUrl，不猜测提交。cancel 始终作为平台能力存在，driver 不能通过不显示按钮禁止取消。
- 未提交时 cancel 标记终态并 abort；最终事务已经提交时返回 succeeded，不能改为 cancelled。迟到 callback/timer/guest 结果丢弃。重复 cancel/旧 submit 对终态返回原视图，不重复写。
- session 重启/清理后不存在返回 LOGIN_SESSION_UNAVAILABLE，明确“无法确认本次是否曾提交，请读取 auth_status”；不伪造未保存。

#### 状态与执行结果

| 执行结果或事件 | 会话行为 |
|---|---|
| outcome=wait，返回新 interaction | 校验合法后 waiting_user，分配新的 interactionId |
| outcome=wait，无交互且需后台事件 | validating，等待指定 timer/callback/protocol |
| 等待时 timer 返回 wait 且未更新/清除交互 | 保留同一卡片，仍 waiting_user |
| 接受用户动作 | 消费 interaction、validating，排入同会话串行事件 |
| outcome=complete | 校验证据/凭据引用/授权后原子保存，succeeded |
| outcome=fail / 非法输出 / 超限 | failed，保留旧凭据 |
| cancel / 绝对超时 | cancelled/expired，停止后台工作并 cleanup |
| 任意终态收到 get/cancel/重复 submit | 返回原终态，不能产生额外凭据写入 |

认证失败、OTP 错误可由 driver 返回带安全提示的新交互；不可修复 SDK/类型错误直接失败，不把它们变成“请用户再试”。会话转换和最终提交串行化，不能在网络等待期间不可取消地锁住整个服务。

#### HTTP、MCP 与回调

| 业务操作 | HTTP | MCP |
|---|---|---|
| 认证组发现/状态 | GET /api/auth、GET /api/auth/:key | auth_groups / auth_status |
| 创建/查询/提交/取消 | POST /api/auth/:key/login、GET /api/auth/sessions/:id、POST /api/auth/sessions/:id/submit、DELETE /api/auth/sessions/:id | 四个 login 工具 |
| 真实第三方回调 | GET/POST /api/auth/callback/oauth2/:bindingKey/:profileId 或 /custom/:bindingKey/:channel | 无普通 MCP 等价工具；只由宿主 receiver 校验外部回调 |
| 平台同会话页面 | /login/sessions/:id | fallbackUrl |

普通 API 使用 owner 认证；callback 路径固定，receiverId/sessionId 不出现在 OAuth redirect URI；第三方 callback 使用宿主一次性 state/receiver 关联验证，不能要求远端附带 Bearer，也不能成为匿名凭据写接口。工具接收“我已登录”的文本不是 callback 证据。浏览器回调 POST 接收 application/x-www-form-urlencoded，宿主限制 64 KiB，拒绝未知/重复安全参数。

- MCP 返回 structuredContent=LoginSessionView，text 提供同一结果的安全 JSON；image block 由宿主把批准的图片转标准 MCP image content。设备 user_code 为可复制文本；链接显示为标准文本 URL。
- fallbackUrl 是平台页面而非第三方站点，它继续同一个 session；来自 PUBLIC_BASE_URL，不能取任意 Host。平台页按现有 Web 认证保护，不在 URL 塞长期 Token。
- 对授权 URL 链接，页面显示目标主机并由用户明确打开；未知显示 block/control 时停止自动交互并回退平台页。原始 dynamic 输出必须先通过服务端 schema，非法输出不允许进入此兼容路径。
- 敏感表单优先在平台页面填写；受支持客户端也可 submit，但不能承诺值不进入第三方客户端聊天历史。宿主数据库/审计/对话记录在接收层就剥离秘密，后续仅记录字段名与引用类型。

#### 动态模块与绑定的管理工具

| 工具 | 输入 | 返回 |
|---|---|---|
| login_drivers_list | {limit?,offset?} | 分页 key/name/description/codeHash/updatedAt |
| login_drivers_get | {key} | LoginDriverRecord |
| login_drivers_validate | {definition,code,computations?} | {ok,errors,requiredCapabilities}；只编译/校验不登录 |
| login_drivers_save | {key,name,description,definition,code,computations?} | {key,codeHash,updatedAt}；内部重复校验 |
| login_drivers_delete | {key} | {deleted:true}；仍被 binding 引用则 DRIVER_IN_USE |
| auth_bindings_get | {key} | 脱敏安装配置：driverKey/params/policy/credentialTargets/OAuth profiles/defaultMethod/useProxy |
| auth_bindings_save | {key,label,driverKey,params,policy,credentialTargets,oauthProfiles?,defaultMethod?,useProxy} | {group:AuthGroupView}；组锁内校验并保存 |
| auth_bindings_delete | {key} | {deleted:true}；仍有来源引用/登录/刷新活动时 BINDING_IN_USE |
| auth_application_secrets_set | {key,name,value} | {names}；加密保存 binding 私有应用凭据，值不回显 |
| auth_application_secrets_delete | {key,name} | {names}；删除后依赖它的授权流程不可用，不能回退发送匿名请求 |

auth_bindings_get 额外返回 applicationSecretNames，不返回值；应用凭据 API 为 PUT/DELETE /api/auth-bindings/:key/application-secrets/:name，不能被动态 guest 读取或写入。

对应 HTTP 为 /api/login-drivers（GET）、/:key（GET/PUT/DELETE）、/validate（POST）及 /api/auth-bindings/:key（GET/PUT/DELETE）。来源 config.auth 只保存 {group}。owner 通过这些入口批准安装 policy；dynamic guest 无法调用这些管理工具。computations 缺省 {}，key 为计算模块名称、value 为默认导出 AuthComputation 的 TS 源码；save 同时编译全部模块，不在运行期安装算法库。codeHash 覆盖 definition/code/computations，活动登录使用完整旧快照。给 driver 增加站点和算法只写 DB 代码和绑定数据，不重启/部署内核。

platform_contract 增加 auth 执行契约、计算模块契约与 capability catalog；AI 先读取 apiVersion、SDK 类型、事件/输出/计算 schema、QuickJS 内建环境及限额。requiredCapabilities 分为 driver 全局与方法独立需求，不授予权限；缺能力返回 AUTH_SDK_UNSUPPORTED，不自动开权限。基础 catalog 包含 compute、browser.evaluate 和既有标准协议，不允许为新站点再造 AES/RSA 特定函数。

#### 错误码

| code | 含义与处理 |
|---|---|
| AUTH_GROUP_NOT_FOUND / AUTH_GROUP_EMPTY | binding 不存在或没有关联来源 |
| AUTH_GROUP_BUSY / AUTH_GROUP_CONFLICT | 活动流程排他或提交时绑定/成员变动 |
| AUTH_DRIVER_NOT_FOUND / AUTH_DRIVER_INVALID | 缺驱动或 definition/编译失败 |
| AUTH_DRIVER_OUTPUT_INVALID | 动态输出含未知结构/非法字段；AI 修复代码后新建会话 |
| AUTH_SDK_UNSUPPORTED | 缺 required capability / apiVersion 不支持；明确能力缺口，不伪造交互 |
| LOGIN_METHOD_UNSUPPORTED | method 不在驱动可用方法中，重新发现 |
| LOGIN_LIMIT / AUTH_EVENT_LIMIT / AUTH_RESOURCE_LIMIT | 并发或事件/调用/封存资源预算超限 |
| LOGIN_SESSION_UNAVAILABLE | 失效/重启/清理；先读取凭据现状 |
| INTERACTION_STALE / INPUT_CONFLICT | 旧步骤或同提交 ID 不同值 |
| AUTH_COMPUTE_NOT_FOUND / AUTH_COMPUTE_INPUT_DENIED | 未登记模块/不允许计算的输入；修正驱动或授权，不能读协议私密值 |
| AUTH_COMPUTE_FAILED / AUTH_COMPUTE_LIMIT / AUTH_COMPUTE_OUTPUT_INVALID | 动态计算失败/超额/非 JSON 输出；不回显异常文本/秘密 |
| AUTH_PAGE_EXECUTION_FAILED / AUTH_PAGE_EXECUTION_DENIED | 页面执行异常/不允许注入秘密；不回显错误文本 |
| AUTH_INTERACTION_UNSUPPORTED | 当前需要滑块/点选/硬件等未支持交互；不声称图片/链接已完成 |
| AUTH_CREDENTIALS_INCONSISTENT | 组内凭据副本或 metadata 不一致，停止使用旧 token 继续刷新 |
| AUTH_REF_INVALID / AUTH_DESTINATION_DENIED | 伪造/失效引用或目的地未授权 |
| AUTH_CALLBACK_INVALID / AUTH_CALLBACK_EXPIRED | 回调关联/issuer/state 不合法或过期 |
| AUTHORIZATION_DENIED / AUTH_REAUTH_REQUIRED | 授权被拒绝或已有凭据需重新授权 |
| LOGIN_INVALID_CREDENTIALS | 动态检查明确判定候选无效 |
| LOGIN_EXPIRED / LOGIN_CANCELLED / LOGIN_FAILED | 会话终态或脱敏兜底 |
| INVALID_ARGUMENT | 字段/动作/值类型/大小错误，不包含值 |

### 4.8 扩展与客户端兼容规则

1. 固定 AuthEvent、AuthOutput、Interaction 的基础语义；method id、state 步骤名、字段名、action id 是开放数据，不以枚举锁死站点扩展。
2. 新站点复用 HTTP/浏览器/隔离动态计算/回调/引用/OAuth/定时与交互原语，只增加动态 driver（含 computations）和 binding，不改 SDK、Web、MCP 或数据库结构。QR→OTP→授权等复合流程仍使用同一事件模型。
3. 服务端对未知协议类型/非法 dynamic 输出严格拒绝；这是 driver/SDK 错误，可诊断修复。合法服务端输出被旧客户端不支持时才回退 fallbackUrl；两种情况不能混淆。
4. 公开响应允许增加可选字段，客户端忽略；未知显示能力不猜输入。输入严格 schema 校验；未知敏感字段绝不直接透传 guest。
5. dynamic apiVersion=1 是唯一首版执行契约，SDK 能力有稳定名字与发现目录。新增站点不增加版本；新增通用原语以能力发现扩展，既有能力不得改变含义。
6. 新方法需要的底层技术能力必须真实存在；本轮不实现硬件密钥/企业专有协议/通用远程浏览器接管；图片验证码与特殊 JS 算法属于明确支持范围，不能因固定 hash/HMAC 不够就判为新能力。确实依赖缺失底层技术时报告缺口，不承诺任意未知未来场景零升级。
7. callback/协议事件只有宿主可产生，客户端 submit 只能发合法用户动作。刷新无交互时不允许等待用户；需要交互返回 AUTH_REAUTH_REQUIRED 并另开会话。
8. 不做插件市场、通用工作流 DSL、运行历史版本矩阵。动态代码用普通 TS 分支和 JSON state 表达流程；不能把简化理解成少写必要的取消、回调验真、状态机与凭据边界。

### 4.9 其余 Core 工具的实施规则

#### 公共 schema、分页与错误

```ts
import type { Source, SourceSummary, StoredItem } from '@omniweaver/collector-engine/contracts';
interface PageResult<T> {
  items: T[];
  limit: number;
  offset: number;
  hasMore: boolean;
}
type SourceView = Omit<Source, 'code'> & { code?: string; repairing: boolean };
type SourceListItem = SourceSummary & { repairing: boolean };
type ItemSummary = Pick<StoredItem,
  'id' | 'sourceId' | 'externalId' | 'title' | 'author' | 'url' |
  'summary' | 'publishedAt' | 'firstSeenAt' | 'lastSeenAt' | 'contentHash'
> & { summaryTruncated: boolean };
type ItemDetailView =
  | { item: StoredItem }
  | {
      item: Omit<StoredItem, 'content' | 'contentHtml'>;
      bodyResourceUri: string;
      bodyBytes: number;
    };
interface CapabilityStatus {
  id: 'core' | 'browser' | 'login';
  available: boolean;
  reason?: string; // 稳定安全错误码，available=false 时提供
  limits: Record<string, number>; // 毫秒/字节/数量单位写入字段名
}
```

sourceInputSchema 对字段的实际校验优先于手写类型；SourceView 在 get(includeCode=false) 时省略 code，create/update 响应必须包含 code。列表/详情、修复/对话、认证组都使用对应明确类型，不把不同业务的结果塞进没有含义的任意 JSON。

- SourceInput、Source、CollectionRun、StoredItem 复用 `collector-engine/contracts`；MCP 不能维护另一份内容字段 schema。SDK 契约复用 collectorContract()。
- 输入对象默认 strict；缺省与 null 分开处理。JSON Schema 的 default 不是自动执行逻辑，service 必须实际补默认值。
- 数据量可增长的列表默认 limit=50，上限 200；offset 默认 0、上限 1,000,000。统一 `{items,limit,offset,hasMore}`，多查一条判断 hasMore；不要求每次 COUNT。排序必须稳定，下面列出每种排序。auth_groups/roles_list/skills_list/platform_docs_list/platform_errors 为有界目录列表，按 id/key/name 排序，返回 {items}；超预算明确报错，不暗示支持 offset。
- 工具结构化结果预算 1 MiB；超出返回 RESULT_TOO_LARGE 并建议分页/读取详情，不默默截掉 code/config。单条 StoredItem 的大正文按下面规则返回完整读取引用。预览样本另有明确规则。
- 公共错误为 PublicError。工具执行错误使用 `isError:true`，content.text 序列化完整 PublicError JSON；不使用只含一句字符串的非结构化错误示例。成功 structuredContent 符合 outputSchema，错误 content 不假装符合成功 schema。
- 无效/撤销认证在 HTTP 认证层返回 401；已认证但参数错误等才进入工具执行错误。未知工具/损坏 JSON-RPC 使用协议错误。HTTP 业务错误：404 未找到，409 busy/conflict/stale，422 验证失败，429 限额，503 后端不可用。

#### 来源与数据

| 工具 | 精确行为 |
|---|---|
| sources_list | 输入 query?/enabled?/limit?/offset?；query 最多 200 字符，对 name/url 不区分大小写包含匹配；返回 SourceSummary + repairing；按 name、id 升序 |
| sources_get | includeCode 默认 false；返回 Source 除 code 按需省略，外加 repairing；config 完整返回且不得包含 secret；不返回私有存储字段 |
| sources_create | 完整 SourceInput；enabled 默认 false；编译后保存，直接返回 SourceView（同 sources_get，含 code）；不强制有内容样本；启用规则见架构文档 |
| sources_update | {id,patch}，patch 非空，只允许 SourceInput 字段；无 revision；锁内读取合并；config 整体替换；返回修改后的 SourceView；失败不覆盖 |
| sources_delete | {id}；返回 {deleted:true}；重复删除返回 SOURCE_NOT_FOUND；删除条目/运行/修复/来源凭据，不能删除其他来源共享资产 |
| sources_preview | 两种输入严格互斥：{input:SourceInput} 或 {id,overrides?:Partial<SourceInput>}；使用临时资产；全量执行结果先过 schema，返回前 20 条样本、itemCount、truncated、logs；不写正式内容/运行记录 |
| sources_run | {id}；同步返回 CollectionRun；采集失败也返回记录，status=failed，不把“成功获得记录”说成采集成功；效果非幂等 |
| runs_list / runs_get | list 使用 sourceId+分页，按 startedAt、id 降序；get 使用 id；返回 CollectionRun，含完整有界 logs；列表多条超预算时减小 limit |
| items_list | {sourceId,limit?,offset?,includeContent?}，默认 false 返回 ItemSummary：id/sourceId/externalId/title?/author?/url?/summary?/publishedAt?/firstSeenAt/lastSeenAt/contentHash/summaryTruncated；summary 最多 1000 字符。true 返回完整 StoredItem，复用当前 Web 已加载内容筛选语义 |
| items_get | {id}；通常返回 {item:StoredItem}；超 1 MiB 时返回 {item:不含 content/contentHtml 的字段,bodyResourceUri,bodyBytes}；extra 本身仍超限则 RESULT_TOO_LARGE；不默默截断正文 |
| repairs_list / repairs_get | 使用 §4.10 的 RepairView，不要求调用方读内部对话 |

来源 input 默认值、长度/间隔限制来自 sourceInputSchema；HTTP 更新入口改为接受同样的 patch 业务语义，Web 不再先取完整来源再 PUT 回全部字段。现有本地来源脚本在同次实现中同步调整，不增加兼容路由。

大正文 resourceUri 为 omniweaver://items/<id>/body；resources/read 返回完整 content/contentHtml 的 UTF-8 JSON（上限沿用引擎单条输出限额）；对应 HTTP GET /api/items/:id/body 可流式下载。工具结构化预算不等于资源传输上限，客户端按需读取资源。

items_list 沿用当前存储排序：COALESCE(publishedAt,firstSeenAt) DESC、firstSeenAt DESC、id DESC。Web 加载页面时显式 includeContent=true，保留标题/作者/概述/正文筛选；MCP 默认摘要，详情用 items_get。全量列表超预算应减少 limit；单条正文过大时用 items_get 的资源引用，不悄悄改变筛选范围。全库 items_search 后置，不能让用户误以为列表筛选是全库搜索。

`platform_overview` 返回 `{version,serverTime,counts,capabilities,docs}`：counts 包含 sourceCount/enabledSourceCount/attentionSourceCount/runningSourceCount/itemCount/recentItemCount；recentItemCount 按近 24 小时 firstSeenAt；attention 按最近运行 failed/interrupted。来源逐条详情从 sources_list 获取，避免 overview 无界复制所有数据。capabilities 为 CapabilityStatus[]，limits 用 requestTimeoutMs/maxSessions/maxResultBytes 等显式单位字段。docs 为 {id,title}[]，version 为服务构建版本。counts 都是非负整数，capabilities 不含凭据。

#### 配置、凭据、适配器和发现

- mcp_clients_list 按 createdAt/id 降序分页，返回 id/name/createdAt/revokedAt/lastUsedAt，永不返回 tokenHash；mcp_clients_revoke({id}) 不存在返回 MCP_CLIENT_NOT_FOUND，已撤销返回 {revoked:true}，当前客户端也可撤销自身。

- settings_get 返回 `{llm,proxy}`：llm=endpoint/model/hasApiKey/enabled/autoRepair/maxTokens/timeoutSeconds；proxy=configured/url/hasCredentials/source，source=database/environment/null，url 永远去除认证信息。
- settings_llm_set 的字段全部可选但至少一个；省略保持、apiKey:null 清除，空字符串按现有明确校验处理；返回完整脱敏 llm。settings_proxy_set 必须传 proxyUrl:string|null；null 清数据库值并回退环境变量，返回实际生效配置。
- settings_llm_test 使用候选值与已存设置合并，20 秒截止，只返回 ok/latencyMs/model/reply（reply 最多 120 字符且脱敏），不保存候选配置。
- secrets_list 返回 `{names}`；set 输入 `{sourceId,values}`，delete 输入 `{sourceId,name}`，都返回 `{names}`。复用 SecretStore 的名称/大小上限。认证凭据被直接替换时相关 login_status=false、login_checked_at=null、login_error=null，不能沿用旧验证。
- auth_group_credentials_set/clear 通过相同组事务与锁完成，返回 `{group:AuthGroupView}`；属于高级管理，普通登录使用四个 login 工具。直接 set 不做在线验证，显示 unverified；clear 不撤销第三方账户，仅删除本地映射凭据。
- platform_adapters_list/get/save/validate 是第一版范围。save 内部先编译，并编译所有直接引用该 key 的现有采集模块，避免保存后破坏已有源；失败保留旧值，返回 ADAPTER_INVALID。校验只编译不联网。validate({key,code}) 返回 {ok,errors}，errors 是最多 20 条安全编译诊断；它不是 save 的前置令牌。
- platform_docs_list({filter?}) 的 filter 最多 200 字符，对 title/description 包含匹配；platform_docs_read({id}) 只读打包的 operator 文档白名单；不能接受任意宿主路径。列表返回 id/title/description。platform_errors 返回 {items:[{code,message,retryable}]}，新增业务错误必须登记；platform_tool_describe 返回平台工具定义（含 effect）和实际 MCP schema。
- context_bootstrap 输入 role/task?（task 最多 4000 字符，仅作为数据）；返回 role id/instructions、skills id/description/content/files、contract、policies。Role 必须存在，不因 task 修改权限。平台不得把网页/来源数据拼入可信 system 指令。
- roles_list/skills_list 使用 `{items}`；skill files 路径相对 Skill 根目录。skills_read 默认 SKILL.md，返回 id/path/content/contentType/bytes；第一版只支持 UTF-8 文本，二进制返回 SKILL_FILE_UNSUPPORTED。单文件 128 KiB，bootstrap 总量 512 KiB；超限明确报错，要求按需读取，不静默截断指令。
- assets_get 输入 `{assetId}`，返回 `{assetId,mimeType,bytes,resourceUri,expiresAt?}`；小 PNG/JPEG/WebP（≤2 MiB）可额外带 MCP image content，其他资产通过认证 MCP resource / HTTP 流式读取。永久资产 ID 继续用 sha256；临时资产用独立不透明 ID，不能靠 hash 混用命名空间。

### 4.10 修复与对话读取契约

```ts
type RepairView = {
  id: string;
  sourceId: string;
  createdAt: IsoDateTime;
  startedAt: IsoDateTime | null; // 旧记录没有开始时间则为 null
  committed: boolean | null; // 新记录明确 true/false；历史未知为 null，不代表运行成功
  sourceUpdatedAt: IsoDateTime | null;
  conversationId?: string;
} & (
  | { status: 'running'; phase: 'diagnosing' | 'previewing' | 'saving' | 'verifying' }
  | {
      status: 'succeeded' | 'unfixable' | 'failed';
      finishedAt: IsoDateTime | null; // 旧记录无结束时间时不伪造
      failureCode: string | null;
      failureMessage: string | null;
      diagnosis: string | null;
      model: string | null;
      runId: string | null;
    }
);
```

- sources_repair({sourceId}) 先检查配置/修复资格并拿来源锁，再预分配 repairId、登记内存记录，返回 `{started:true,repairId,conversationId?}`。不存在/不具备资格直接报错，不能先宣布 started。
- repairs_get({id}) 先查内存运行记录，再查 source_repairs；两者均无则 `REPAIR_RESULT_UNAVAILABLE`，明确“不存在、服务重启或保留范围外，无法确认本次修改”。不能返回 committed=false。
- repairs_list({sourceId,limit?,offset?}) 只列持久化终态，按 COALESCE(startedAt,createdAt)、id 降序。sources_get.repairing 只是当前来源忙状态，不能证明某个 repairId 的结果。
- 成功提交代码后立即更新内存 committed/sourceUpdatedAt；最终记录写入同一 repairId。后续验证失败时保留 committed=true。重启导致未写终态仍可能有已提交代码，这是第一版明确接受的限制，不提供自动恢复或重跑。
- 没有 idempotencyKey；收到网络超时不能盲目再次 repair/run/create。先查来源/运行/修复记录，结果仍不明则向用户说明，不宣称“未执行”。
- conversations_list({sourceId?,status?,limit?,offset?}) → 分页摘要，按 createdAt、id 降序；摘要字段 id/trigger/role/sourceId/status/model/summary/createdAt/updatedAt/completedAt，status=running/succeeded/failed/interrupted。
- conversations_get({id,limit?,offset?}) → `{conversation,messages,limit,offset,hasMore}`，messages 按 sequence 升序。消息含 id/sequence/role/content/toolCallId?/toolName?/toolInput?/toolOutput?/createdAt，全部在落库前脱敏。content 使用文本和资源引用组成的 JSON 数组，不落 base64 大图/secret。
- HTTP 等价入口为 GET /api/repairs/:id、GET /api/agent/conversations、GET /api/agent/conversations/:id。外部 Agent 可读取平台内部对话的脱敏记录；平台不采集外部客户端自己的聊天历史。

---

## 5. 扩展包规范

> 状态：后续。第一版只定义格式，不实现在线包市场、版本升级或签名。

第一版不引入新的包管理器，也不做跨客户端安装器。

### 5.1 包格式

使用 npm 兼容目录：

```text
omniweaver-package/
  package.json
  README.md
  skills/
    <skill-id>/SKILL.md
  roles/
    <role-id>.md
  sources/
    *.json
  adapters/
    *.ts
```

`package.json` 使用标准字段：

```json
{
  "name": "@omniweaver/package-example",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "files": ["skills", "roles", "sources", "adapters"]
}
```

不新增：

- 自定义 manifest
- 版本矩阵
- 兼容层
- 按客户端拆分的目录

### 5.2 包内容

- `skills/`：Agent Skills 标准目录。
- `roles/`：最小 Role Markdown。
- `sources/`：现有 source pack JSON 格式。
- `adapters/`：平台适配器 TS 代码。
- `README.md`：安装、权限、限制、示例。

### 5.3 包验证

提交前必须：

- Skills frontmatter 校验
- Roles 引用校验
- Sources 预览
- Adapters 编译
- 不含密钥
- 不含本地路径
- 不绕过网络/权限边界

第一版没有在线包市场、版本升级链或签名机制。

---

## 6. 开发 Agent 流程

新增平台能力时：

1. 在统一能力注册表定义工具。
2. 实现 handler 和输入/输出 schema。
3. 标注 effect / annotations / errors。
4. 决定是否需要 operator Skill。
5. 同步 AI 能力层文档。
6. 同步 `AGENTS.md` / 开发 Skill。
7. 增加最小测试。
8. 运行 `npm run check`、相关测试、构建。

### 是否可以做成 Skill？

可以，而且建议。

但不要做一个“大而全”的 Skill。建议：

```text
skills/developer/omniweaver-development/SKILL.md
  → 已有开发规范
  → 增加“AI 能力层”小节
  → 指向 docs/capability-spec.md
```

或单独：

```text
skills/developer/omniweaver-capability-development/
  SKILL.md
  references/checklist.md
  scripts/check-capabilities.ts
```

Skill 负责指导流程；脚本负责校验格式。  
不要只靠提示词保证规范。

---

## 7. 评审检查清单

- [ ] Skill 符合 Agent Skills 规范
- [ ] Skill name / description / 目录一致
- [ ] Skill 主线清晰；详细内容在 references，没有重复/漂移
- [ ] Role 只做上下文，不做 MCP 工具过滤
- [ ] MCP 工具有完整 schema / description / errors
- [ ] Effect 描述正确
- [ ] 写操作有验证
- [ ] 没有密钥、Cookie、私有路径
- [ ] 新能力已加入平台文档
- [ ] 开发 Skill 已同步
- [ ] 登录覆盖七类及组合、动态加密/签名、人工图片验证码、纯计算与页面执行差异、回调/组刷新/取消/重复提交
- [ ] 无协议秘密泄漏；计算异常不含值；按方法能力发现不互相阻塞；stable callback 可预先注册
- [ ] HTTP/MCP 对同一操作得到相同业务结果
- [ ] 修复 running/终态/重启后结果不明均有明确定义
- [ ] 包格式后置，不阻塞已有平台能力交付
- [ ] 有最小测试和真实预览

---

## 8. 参考

- Agent Skills 规范：<https://agentskills.io/specification>
- Agent Skills 官方介绍：<https://www.anthropic.com/research/equipping-agents-for-the-real-world-with-agent-skills>
- AGENTS.md：<https://agents.md>
- MCP Tools：<https://modelcontextprotocol.io/specification/2026-07-28/server/tools>
- MCP Prompts：<https://modelcontextprotocol.io/specification/2026-07-28/server/prompts>
- MCP Caching：<https://modelcontextprotocol.io/specification/draft/server/utilities/caching>
