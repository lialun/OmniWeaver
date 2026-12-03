> Historical design. Not the current implementation contract.

# AI 能力层设计

> **状态**：实施设计（目标行为；代码差距见 §20）  
> **最后更新**：2026-10-29  
> **范围**：平台对外暴露的 MCP、Skills、Roles、内部 Agent、外部 Agent，以及后续新功能接入这些能力的统一约定。  
> **文档职责**：本文规定业务边界、执行顺序、提交规则和实施落点；[能力规范](./capability-spec.md)规定公开类型、错误与工具契约。SQL 仍以 apps/server/schema.sql 为唯一结构定义，实现时同步。
> **约束**：本文中的“必须”是实现验收条件，不代表现有代码已具备。旧讨论与本文冲突时以本版实施设计和配套契约为准。  
> **理论基础**：见 [架构理论解释](./architecture-theory.md)。  
> **格式规范**：见 [能力规范](./capability-spec.md)。

---

## 0. 一句话

平台只维护一套能力：**OmniWeaver MCP Server（Core + Browser 能力组）+ Agent Context**。

内部 Agent、Codex、WorkBuddy 等外部 Agent，都通过同一个 OmniWeaver MCP Server 使用同一套能力；Skills 和 Roles 由服务端按需提供，不依赖为每个客户端维护一套安装器。

---

## 1. 目标与非目标

### 实现范围

“第一版”指完整交付当前平台已有的业务能力，不是按工具分期。

```text
纳入：
  来源 / 运行 / 条目 / 修复 / 动态认证驱动与安装绑定 / 凭据 / 设置 /
  代理 / LLM / 现有资产读取 / 现有适配器读取与保存 /
  本轮新增的内部对话脱敏查询

不纳入：
  尚未实现的 pipelines / pages / 数据加工
  没有后端 API 的资产删除、包导入、适配器删除等后续平台能力
```

开发可以按依赖顺序进行，但不能把已存在的页面/API 能力以“阶段”为理由推迟。

### 目标

1. 平台新增能力时，只需要实现一次，就能同时被内部 Agent 和外部 Agent 使用。
2. 外部 Agent 能获得与内部 Agent 等价的能力：工具、数据、Skills、Roles、浏览器研究。
3. Skills 和 Roles 的更新不需要重新部署或重新安装到各个客户端。
4. 所有写操作执行确定性输入/输出和业务约束检查；检查不承诺采集内容语义一定正确。
5. 保持概念少、实现直接，不为未验证的缓存、版本或多租户需求预留抽象。

### 非目标

本轮不交付通用远程浏览器接管、原生 Passkey/WebAuthn/硬件密钥/证书/智能卡、企业 SAML/Kerberos/NTLM 或原生 App 专有认证；第三方授权页面内部使用这些方式不影响平台接收标准 OAuth 回调。人工图片验证码和特殊 JS 算法明确纳入，复杂滑块/点选另行评估。

1. 不做跨客户端安装器。
2. 不做完整的 RBAC、租户、来源级所有权。
3. 不做 Skills 版本矩阵、迁移系统、Rollback。
4. 不要求每个写操作先调用 bootstrap。
5. 不承诺不同运行壳产生完全相同的推理行为；保证能力、权限、数据和验证边界一致。
6. 不把 `updatedAt` / `hash` 当作解决客户端缓存的标准方案。

---

## 2. 三个使用场景

| 场景 | 运行位置 | 权限 | 工具来源 | Skills / Roles |
|---|---|---|---|---|
| 开发 Agent | 本地仓库 | 全项目 | 文件、Shell、Git、平台 MCP | 直接读仓库文件，可修改框架 |
| 内部 Agent | 平台服务 | Token（全权限） | OmniWeaver MCP Server | 服务端直接注入 Agent Context |
| 外部 Agent | Codex / WorkBuddy 等 | Token（全权限） | OmniWeaver MCP Server | A + B，平台两者都实现 |

三个场景复用的部分：

```text
能力注册表
+ OmniWeaver MCP Server
+ Core 能力组
+ Browser 能力组
+ Skills
+ Roles
```

验证规则不是上下文的一部分，而是每个写工具的内部实现。

不同的部分：

```text
运行壳
上下文注入方式
```

---

## 3. 总体架构

```text
Web UI ── HTTP API ────────────────┐
                                  ├→ 共享业务服务 → engine / PostgreSQL / BrowserRuntime
内部 Agent ─┐                     │
            ├→ OmniWeaver MCP ─────┘
外部 Agent ─┘       │
                    └→ context loader → operator Skills / Roles / Contract

开发 Agent → 仓库 / Shell / Git；可选使用同一 MCP
```

共享服务属于 apps/server；runtime 不引入 MCP、认证组或数据库。collector-engine 保留采集执行和校验；跨包只通过公开 exports。内部 Agent 不绕过工具验证，调度器通过同一执行服务接入业务锁和自动修复。

---

## 4. OmniWeaver MCP Server 与两个能力组

对外只暴露一个 MCP 入口。Core 和 Browser 是同一个 MCP Server 内部的能力组，不是要求客户端分别连接两个 MCP Server。

MCP 是协议，不是 REST 的别名：

```text
MCP Client
  ⇄ MCP 协议（JSON-RPC）
  ⇄ Streamable HTTP 或 stdio
  ⇄ OmniWeaver MCP Server
  ⇄ 共享业务 service
  ⇄ 数据库 / 采集引擎 / Obscura
```

MCP Server 调用共享 service，不通过 HTTP 调自己的 REST 路由。现有 REST API 仍是 Web UI 和运维接口，不是 MCP 的协议实现。

第一版主入口固定为平台托管的 Streamable HTTP `/mcp`，由官方 SDK 处理协议方法和流式响应；每个 HTTP 请求都验证 Bearer Token。stdio 仅在实际客户端不支持远程 HTTP 时增加通用桥，不作为主部署方式。

### 4.0 协议版本与 SDK

目标协议：

```text
MCP 2026-07-28
```

TypeScript SDK 使用 v2 拆分包：

```text
@modelcontextprotocol/server
@modelcontextprotocol/client
@modelcontextprotocol/node    # Node 原生 HTTP/Streamable HTTP
```

不要使用：

```text
@modelcontextprotocol/sdk@1.x
```

v1 只实现到 MCP 2025-11-25，不支持 2026-07-28。

约束：

- MCP Server 使用 v2 server + node middleware。
- 内部 Agent 使用 v2 client 或 Vercel AI SDK 的 MCP 客户端。
- Vercel AI SDK 不承担 MCP Server 协议实现。
- 在宣布支持前，必须实测 Codex/WorkBuddy 与目标客户端的协议互通。

### 4.1 Core 能力组

平台数据和业务动作。

完整工具、输入、输出、effect 和平台能力映射统一见 [4.6 工具矩阵](#46-mcp-工具与平台能力覆盖矩阵)，这里不再维护第二份列表。

### 4.2 Browser 能力组

Browser 能力组不是把裸 Playwright MCP 直接暴露给客户端，而是包一层平台包装层。

```text
Platform Browser MCP
  → Playwright MCP（工具实现）
  → Obscura（浏览器执行）
```

包装层负责：

- 每个任务独立的浏览器 session
- 来源 Cookie、代理和 SSRF 策略
- 禁止 `browser_run_code_unsafe` 等危险工具
- Network 结果裁剪
- 超时、取消和浏览器回收
- 统一工具描述和错误码

工具名称仍沿用 Playwright MCP 的语义，例如：

```text
browser_navigate
browser_snapshot
browser_click
browser_type
browser_network_requests
browser_network_request
browser_evaluate
```

### 4.3 Browser 能力如何暴露

所有已认证客户端拿到的工具列表相同，包含 Browser 工具。

Token 不绑定 Role，Role 也不负责在 `tools/list` 阶段隐藏工具。原因是：

```text
MCP 连接时先有 tools/list
Role 是任务开始后由模型选择的上下文
```

因此：

```text
OmniWeaver MCP Server
  → 所有已认证客户端看到同一套工具
  → 模型根据用户任务选择 Role
  → Role 只影响 system prompt / Skills / 指令
  → 写操作由 Token 认证 + 工具内部校验决定（不区分 scope）
```

如果 Browser 后端暂时不可用，不拒绝整个连接；调用 Browser 工具时返回明确的 `BROWSER_UNAVAILABLE` 即可。

### 4.4 不暴露裸 CDP

外部客户端不直接连接：

```text
ws://platform:9222
```

只连接 OmniWeaver MCP Server。Cookie、代理、SSRF 和浏览器生命周期由平台管理。

### 4.5 工具契约

MCP 只给工具名字是不够的。每个工具必须自描述：

```text
name
title
description      做什么、什么时候用、什么时候不要用
inputSchema
outputSchema
effect           read / write（仅描述是否修改平台业务数据，不参与授权）
annotations      readOnlyHint / destructiveHint / idempotentHint / openWorldHint
errors           固定错误码
examples         最小输入输出示例
```

说明：

- `description` 要写清楚边界，不能只有一句“列出数据源”。
- `outputSchema` 让 Agent 知道返回结构，不靠猜。
- 错误码要稳定，模型才能判断是否可修复。
- 新增工具必须同步更新能力文档和 Skill 引用。

平台还应提供只读的发现入口：

```text
platform_overview
platform_contract
platform_docs_list
platform_docs_read
platform_tool_describe
platform_errors
roles_list
skills_list
skills_read
```

这样 Agent 不依赖读源码来判断平台能做什么。


### 4.6 MCP 工具与平台能力覆盖矩阵

以下表格是工具范围目录（Browser 工具见 §4.9）；公开字段与默认值以能力规范 §4.7–4.10 为准。工具名统一 snake_case。`Effect` 仅描述是否修改平台业务数据；Token 默认全权限，不做 scope 校验。

| 工具 | Effect | 输入 | 输出 | 平台能力 | 现状 | 逻辑 / 限制 |
|---|---|---|---|---|---|---|
| `mcp_clients_list` | read | `{limit?,offset?}` | 分页客户端元数据 | `/api/mcp/clients` | 需新增 | 不返回 Token/hash |
| `mcp_clients_revoke` | write | `{id}` | `{revoked:true}` | `DELETE /api/mcp/clients/:id` | 需新增 | 幂等，关闭该客户端活动资源 |
| `platform_overview` | read | 无 | `{version,serverTime,counts,capabilities,docs}` | `/api/overview` | API 已存在，字段需补 | 全局统计不重复无界来源列表；逐来源用 sources_list |
| `platform_contract` | read | 无 | collector + auth SDK 契约、definition/event/output schema、限额 | `/api/collector/contract` | API 已存在 | 直接映射 |
| `platform_docs_list` | read | `{filter?}` | `{items:[{id,title,description}]}` | 无 | 需新增 | 文档发现 |
| `platform_docs_read` | read | `{id}` | `{id,title,content}` | 无 | 需新增 | 读取设计、SDK、错误码 |
| `platform_tool_describe` | read | `{name}` | 工具完整描述和 schema | 无 | 需新增 | 运行时检查契约 |
| `platform_errors` | read | 无 | 固定错误码和说明 | 无 | 需新增 | 模型判断可修复性 |
| `context_bootstrap` | read | `{role,task?}` | `{role,skills,contract,policies}` | 技能文件 | 需新增 | 内部直接复用；外部 A 方案 |
| `roles_list` | read | 无 | `{items:[{id,name,description}]}` | 无 | 需新增 | 模型选择 Role |
| `skills_list` | read | 无 | `{items:[{id,description,files}]}` | 文件目录 | 需新增 | 返回 references/assets 清单 |
| `skills_read` | read | `{id,path?}` | `{id,path,content,contentType,bytes}` | 文件目录 | 需新增 | path 必须是 Skill 内安全路径 |
| `sources_list` | read | `{query?,enabled?,limit?,offset?}` | 分页 SourceSummary + repairing | `/api/overview` / `/api/sources` | API 已存在 | 累计/24h 条目、最近运行、运行中、下次运行；按 name/id 排序 |
| `sources_get` | read | `{id,includeCode?}` | 完整来源详情 + `repairing` | `GET /api/sources/:id` | API 需补 repairing | 返回 name/url/type/code/config/useProxy/enabled/intervalSeconds；凭据不返回 |
| `sources_create` | write | 完整 SourceInput | 完整 SourceView | `POST /api/sources` | API 已存在 | 编译/校验；默认停用；无通用幂等，超时后先查结果 |
| `sources_update` | write | `{id,patch}` | 完整 SourceView | `PUT /api/sources/:id` | API 已存在，语义需调整 | 锁内 fetch+merge+validate；last-write-wins；Web 同步改用 patch |
| `sources_delete` | write | `{id}` | `{deleted}` | `DELETE /api/sources/:id` | API 已存在 | owner 写权限即授权；destructive 标注 + 审计，不用模型填 confirm |
| `sources_preview` | read | `{input}` 或 `{id,overrides?}` | `{items,itemCount,truncated,logs}` | 预览 API | API 已存在 | 全量结果校验，最多返回 20 条样本；临时资产；120 秒请求截止 |
| `sources_run` | write | `{id}` | CollectionRun | `POST /api/sources/:id/run` | API 已存在 | 沙箱 60 秒/请求 120 秒；status 才表示采集成败；失败可触发独立自动修复 |
| `repairs_list` | read | `{sourceId,limit?,offset?}` | 分页 RepairView 终态 | `GET /api/sources/:id/repairs` | API 已存在，字段需补 | 按 startedAt/id 降序；不会混入未持久化运行中记录 |
| `repairs_get` | read | `{id}` | RepairView | `GET /api/repairs/:id` | 需新增 | 先查内存再查终态；丢失返回 REPAIR_RESULT_UNAVAILABLE |
| `sources_repair` | write | `{sourceId}` | `{started,repairId,conversationId?}` | `POST /api/sources/:id/repair` | API 已存在，需异步封装 | 预分配 repairId；最终结果写 source_repairs；不建 operation 表 |
| `runs_list` | read | `{sourceId,limit?,offset?}` | 运行摘要 | `GET /api/sources/:id/runs` | API 已存在 | 日志和错误 |
| `runs_get` | read | `{id}` | 运行详情 + 日志 | 无独立路由 | 需新增 API | 单次诊断 |
| `items_list` | read | `{sourceId,limit?,offset?,includeContent?}` | 分页摘要或完整 StoredItem | `GET /api/sources/:id/items` | API 已存在，投影需调整 | 默认摘要；Web 显式读取全文维持本地筛选，过大正文用资源 |
| `items_get` | read | `{id}` | `{item,bodyResourceUri?,bodyBytes?}` | 无 | 需新增 API | 第一版页面详情所需 |
| `conversations_list` | read | `{sourceId?,status?,limit?,offset?}` | 分页对话摘要 | `GET /api/agent/conversations` | 本轮新增 | 只读平台内部脱敏记录 |
| `conversations_get` | read | `{id,limit?,offset?}` | 对话详情 + 分页消息 | `GET /api/agent/conversations/:id` | 本轮新增 | 按 sequence 排序，不返回敏感输入 |
| `items_search` | read | `{sourceId?,query?,from?,to?}` | 搜索结果 | 无 | 后续 | 全库搜索增强，非第一版必需 |
| `login_drivers_list/get` | read | 分页 / {key} | 动态定义与代码 | /api/login-drivers | 需新增 | owner 可读取，无宿主源码 |
| `login_drivers_validate` | read | {definition,code,computations?} | 编译诊断/能力需求 | /api/login-drivers/validate | 需新增 | 不触发真实登录 |
| `login_drivers_save/delete` | write | 定义+编排/计算模块 / {key} | 保存/删除结果 | /api/login-drivers/:key | 需新增 | 内部校验；有引用禁止删除 |
| `auth_bindings_get/save/delete` | read/write | {key} / 完整安装数据 | 脱敏绑定/组状态 | /api/auth-bindings/:key | 需新增 | 授权和代码分离，修改组锁内完成 |
| `auth_application_secrets_set/delete` | write | {key,name,value?} | 名称列表 | /api/auth-bindings/:key/application-secrets/:name | 需新增 | OAuth 应用凭据只供宿主使用 |
| `auth_groups` | read | 无 | `{items:AuthGroupView[]}` | `GET /api/auth` | API 需补 | 动态 methods/defaultMethod/driverHash/配置与验证状态 |
| `auth_status` | read | `{key}` | AuthGroupView | `GET /api/auth/:key` | 需补单组读取 | 不触发检查或登录 |
| `auth_group_credentials_set` | write | `{key,values}` | `{group:AuthGroupView}` | `PUT /api/auth/:key` | API 需改为组事务 | 高级未验证导入，重置验证状态 |
| `auth_group_credentials_clear` | write | `{key}` | `{group:AuthGroupView}` | `DELETE /api/auth/:key` | API 需改为组事务 | 删除本地绑定并重置状态，不退出第三方账户 |
| `auth_group_verify` | write | `{key,method?}` | `LoginSessionView` | `/api/auth/:key/verify` | 已实现 | 后台验证当前凭据，不展示交互 |
| `auth_group_refresh` | write | `{key,method?,data?}` | `LoginSessionView` | `/api/auth/:key/refresh` | 已实现 | 自定义刷新事件；标准 OAuth 自动刷新仍走凭据解析 |
| `secrets_list` | read | `{sourceId}` | 名称列表 | 来源 secrets API | API 已存在 | 不返回值 |
| `secrets_set` | write | `{sourceId,values}` | `{names}` | 来源 secrets API | API 已存在 | 值不记录、不回显 |
| `secrets_delete` | write | `{sourceId,name}` | `{names}` | 来源 secrets API | API 已存在 | 删除单来源凭据 |
| `auth_login_start` | write | `{key,method?}` | LoginSessionView | `POST /api/auth/:key/login` | API 需扩展 | 创建可能最终写凭据的登录流程；默认 defaultMethod |
| `auth_login_get` | read | `{sessionId}` | LoginSessionView | `GET /api/auth/sessions/:id` | API 需改为纯读 | 服务端推进登录；返回非敏感状态 |
| `auth_login_submit` | write | `{sessionId,interactionId,actionId,submissionId,values}` | LoginSessionView | `POST /api/auth/sessions/:id/submit` | 需新增 | 接受后返回 validating；同提交 ID 不重复执行；动态字段/action 不改工具 |
| `auth_login_cancel` | write | `{sessionId}` | LoginSessionView | `DELETE /api/auth/sessions/:id` | API 需补终态语义 | 幂等；事务已提交时返回 succeeded |
| `settings_get` | read | 无 | 完整脱敏 LLM + proxy 配置 | `/api/settings`、`/api/settings/llm` | API 已存在 | endpoint/model/hasApiKey/enabled/autoRepair/maxTokens/timeoutSeconds；proxy url/source/hasCredentials |
| `settings_proxy_set` | write | `{proxyUrl:string|null}` | `{proxy}` | `PUT /api/settings/proxy` | API 已存在 | null 删除数据库配置并回退 env |
| `settings_llm_set` | write | `{endpoint?,model?,apiKey?,enabled?,autoRepair?,maxTokens?,timeoutSeconds?}` | `{llm}` | `PUT /api/settings/llm` | API 已存在 | 省略保持；apiKey:null 清除；返回脱敏配置 |
| `settings_llm_test` | read | `{endpoint?,model?,apiKey?}` | `{ok,latencyMs,model,reply}` | `POST /api/settings/llm/test` | API 已存在 | 网络请求；不是平台写 |
| `platform_adapters_list` | read | `{limit?,offset?}` | 分页适配器摘要 | adapters API | 第一版纳入 | 摘要 key/name/description/updatedAt，按 key 升序 |
| `platform_adapters_get` | read | `{key}` | 详情 + code | adapters API | 第一版纳入 | 宿主返回动态适配器代码，不返回平台源码 |
| `platform_adapters_validate` | read | `{key,code}` | `{ok,errors}` | 无 | 本轮提供 | 编译候选及直接依赖来源，不联网；不构成保存授权 |
| `platform_adapters_save` | write | `{key,name,description,code}` | `{saved:true,updatedAt}` | adapters API | API 已存在 | 内部编译，失败保留旧值 |
| `platform_adapters_delete` | write | `{key}` | `{deleted}` | `/api/platform-adapters/:key` | 已实现 | 有来源引用时 `ADAPTER_IN_USE` |
| `assets_list` | read | `{sourceId?,limit?,offset?}` | 资产摘要 | 无 | 后续 | 当前页面无此操作 |
| `assets_get` | read | `{assetId}` | 资产元数据 + 可选 MCP image | assets API | API 需支持临时命名空间 | resourceUri 认证读取；临时产物有 expiresAt |
| `assets_delete` | write | `{sha256}` | `{deleted}` | 无 | 后续 | 当前页面无此操作 |
| `packs_list` | read | 无 | 包摘要 | 无 | 后续 | 当前页面无此操作 |
| `packs_import` | write | `{sources[]}` | `{imported,skipped}` | 本地脚本 | 后续 | 当前页面无此操作 |
| `items_delete` | write | `{id}` | `{deleted}` | 无 | 后续 | 当前页面无此操作 |
| `pipelines_*` | read/write | 视工具 | 视工具 | 未实现 | 未实现 | 未来数据加工 |
| `pages_*` | read/write | 视工具 | 视工具 | 未实现 | 未实现 | 未来动态页面 |

### 覆盖结论

第一版交付上表中现有业务对应的全部工具、统一登录、repairId 查询、脱敏对话读取和 Browser 研究能力；配对/Token 管理和平台登录会话页也是交付的一部分。

明确后置：items_search、assets_list/delete、packs_list/import、platform_adapters_delete、items_delete、runs_cancel/retry、pipelines/pages。后置的是尚无业务实现的功能，不是已有适配器读取/保存或资产读取。

工具目录、实际注册和验收清单必须一致。后置工具不注册成只会返回“未实现”的假工具；Browser 后端可选时工具可存在，但 overview 必须报告不可用，调用返回 BROWSER_UNAVAILABLE。

### MCP-first 原则

所有 Web UI 可执行的业务操作，都必须能通过 MCP 完成；两者调用同一业务 service、同一校验规则、同一结果语义。

例外仅限：

- 首次配对码生成：通过已认证 Web/管理接口获取
- QR 扫码本身：必须由人完成
- 平台源码/框架开发：开发 Agent 直接改仓库
- 在线包发布/签名：当前不做

### 安全处理

- `secrets_set` / `settings_llm_set` 接受敏感输入，但返回值、日志、错误都不回显。
- `auth_login_*` 返回统一组合交互；图片/链接/设备 user_code 可展示，Cookie/Token/OTP/authorization code/device_code 不回显。
- `platform_adapters_save` 内部必须执行 validate。
- 删除类工具使用 write + destructive 标注；owner 模式信任已认证 Token，Web UI 可自行做人类确认。
- 采集/更新/预览同步，AI 修复返回 repairId，登录通过独立会话推进；不创建通用 operation/job。

### 4.7 MCP 认证与配对

采用“短期配对码 + 长期 Token”，不依赖隐式 MCP session。

### 主流程：HTTP 配对

```text
1. 已认证 Web/管理接口显示 8 位配对码
   默认 60 秒轮换，一次性使用

2. 客户端调用 HTTP 配对接口
   POST /api/mcp/pair
   { code, clientName }

3. 服务端校验 code
   成功 → 返回 { clientId, token }
   code 立即作废

4. 客户端把 token 写入 MCP 配置
   Authorization: Bearer <token>

5. MCP 客户端连接并调用 tools/list
   使用 Bearer Token 认证

6. 后续请求不再输入配对码
```

这是第一版的标准方式，不承诺“工具调用后自动修改客户端配置”。

### 可选：MCP 配对工具

为了支持“从网页获取配对码，在 AI Agent 中输入”的体验，可以提供未认证 MCP 入口：

```text
pairing_redeem({ code, clientName })
  → { clientId, token }
```

未认证入口只暴露 `pairing_redeem`，不暴露任何 sources/browser/settings 工具。

配对成功后**不会自动授权当前 MCP 连接**。客户端必须：

- 使用返回的 token 重新连接；或
- 由本地桥/客户端把 token 写入配置。

如果明确支持某个客户端可以在同一连接动态加认证头，再单独说明；不作为通用承诺。

### Token 与敏感信息

- 配对码只在已认证 Web/管理 API 显示。
- 60 秒 TTL，一次性使用，失败限流。
- Token 使用随机值，数据库只存 hash；支持撤销和轮换。
- Token 只绑定客户端，不绑定 Role，默认全权限。
- 所有配对 Token 均为 owner 全权限，不提供 read-only Token。
- 主流程只向配对 HTTP 调用方返回一次 Token，数据库仅保存 hash，日志永不记录值。可选 pairing_redeem 若启用则其唯一结果会包含明文 Token，不能同时宣称结果已脱敏；默认不开启该可选工具。
- 外部客户端必须通过 HTTPS 或本地回环连接。
- 平台 owner 的 MCP 接入当前使用配对 Token，不要求 OAuth。来源第三方登录则通过独立通用 OAuth 能力完成，两者不可混淆。

#### 配对与客户端管理的实现规则

- POST /api/mcp/pair-codes 只接受现有已认证 Web/管理请求；返回随机 8 位数字 code 和 expiresAt，60 秒有效，一个安装同时一枚有效码。刷新使旧码失效。
- POST /api/mcp/pair 为匿名兑换入口，{code,clientName}；clientName 1..80 字符。每地址每分钟至多 5 次失败，全服务每分钟至多 30 次失败；无效/过期统一 PAIRING_FAILED，避免泄漏细节。
- 一次数据库事务消费 code 并创建 clientId/Token hash；并发兑换只有一个成功。明文 Token 为 32 字节随机数的 base64url 表示，只返回一次。数据库保存 clientId/name/tokenHash/createdAt/revokedAt/lastUsedAt，不保存明文或 scope。
- mcp_clients_list({limit?,offset?}) / GET /api/mcp/clients 返回分页客户端元数据；mcp_clients_revoke({id}) / DELETE /api/mcp/clients/:id 返回 {revoked:true}，重复撤销幂等。允许 owner 撤销当前客户端，后续请求失效。
- 第一版轮换通过重新配对新客户端并撤销旧客户端完成，不做透明 Token 刷新协议。MCP Token 与 source_secrets 加密主密钥独立，轮换客户端 Token 不得影响既有凭据解密。配对码生成是唯一必须先通过管理入口完成的引导动作，不增加公开读码工具。
- 每个 MCP 请求校验 Token，资源读取同样校验；Token 与浏览器/登录会话创建者 clientId 用于撤销清理。owner Web 可操作外部 Agent 创建的同一登录会话；sessionId 本身不是权限凭据。
- 对外监听需使用 HTTPS 或本机回环 HTTP；按部署 PUBLIC_BASE_URL 校验 Origin/Host，不能把本地开发的隐式 owner 代理直接开放公网。HTTP 认证和 MCP 协议解析分别处理错误。

### 4.7.1 统一登录会话与交互协议

**站点登录流程必须是数据库动态代码。新增来源/登录站点不修改平台源码，不增加站点 SDK、宿主 provider 注册或 Web/MCP 分支。** 本轮支持 QR、Cookie、Token、OTP、OAuth、跳转授权、设备码、网站特有 JS 加密/签名和人工图片验证码，以及这些步骤的组合。

详细执行契约见 [动态认证规范](./dynamic-auth-spec.md)，公开工具和视图见 [能力规范 §4.7](./capability-spec.md#47-统一登录工具契约)。本文只维护总体执行链和实施边界，不再复制站点接口。

```text
来源 config.auth.group → auth_bindings（owner 安装授权）
                               ↓ driverKey
login_drivers（definition + 编排 TS + computations）
                               ↓ 固定代码快照
Web / MCP → AuthService → runtime.compile/execute（QuickJS，每次事件）
                 │             ↓ 受限 Auth SDK
                 │       HTTP / 浏览器 / 引用 / 回调 / OAuth / 计时
                 ├→ Interaction：文本 + 图片 + 链接 + 字段 + 动作
                 └→ 验证证据 + 候选凭据引用 → 统一加密事务
```

#### 可组合接口，而非登录方式枚举

- method 是驱动声明的动态 id/label，不能固定为 qr/cookie/token；新方式名称本身不影响 SDK。
- 一张 Interaction 可组合 text/image/code/link、字段、按钮。二维码是 image，设备码是 code+link，OTP 是敏感输入，OAuth 是 authorize link；任意多步可反复返回新交互。
- 动态模块默认导出一个 AuthHandler，处理 begin/input/timer/callback/protocol/verify/refresh 事件，返回 wait/complete/fail。采用事件模型是为了覆盖等待、回调和刷新，不是追求最少函数数量。
- 等待用户时销毁 VM，JSON state 与资源句柄留在宿主会话；每次事件重新执行同一代码快照。普通编排代码无数据库、文件、环境、Node 或原始凭据读取；独立计算 VM 可处理获准输入的短暂明文，规则见动态认证规范 §5.4。
- callback 和标准协议结果只由宿主产生，模型填写“已登录”或点击链接不能使平台设登录成功。

#### 站点代码与安装数据

login_drivers 保存 key/name/description/definition/code/computations/codeHash；auth_bindings 保存 driverKey、params、网络与秘密用途 policy、credentialTargets、OAuth profiles、useProxy。来源只保存 group 引用，不把每个站点登录能力编进 server。

- 两张表解决不同生命周期：driver 是可移植逻辑，binding 是本机授权和配置。不是插件市场，不做多租户、历史版本或任意宿主模块加载。
- methods/outputs/requiredCapabilities 是可校验 definition 数据，能力需求分为全局与每个 method；保存时同时编译编排与所有计算模块，不执行代码自报权限。OAuth 不可用不影响同驱动 Cookie 方法。
- owner 通过 MCP/HTTP 管理入口批准网络与凭据目的地。动态代码可以引用业务 URL，但不能声明并立即获得自己的网络/secret 权限。
- 源与 binding 可一次注册；如果已有 driver 则直接复用。OAuth app 注册/client secret/redirect URI 属于部署配置，不是每站增加代码分支。
- driver 更新影响新会话，活动会话固定旧 codeHash/配置快照；不持久化代码历史。binding 变更与登录/刷新提交用 auth 组锁协调。

#### 敏感值与宿主原语

用户输入中标记敏感的 Cookie/Token/OTP/密码、第三方 code、响应令牌和 Cookie 在宿主以 AuthRef 托管。普通编排只拿引用；sdk.compute 将指定普通秘密解析到无 IO 的独立计算 VM，返回值重新封存。页面执行需要额外的站点 origin 授权，不能与纯计算混为一谈。

- HTTP 响应默认 sealed；只有安装 policy 已批准的公共字段可进入 guest。选择/格式化敏感字段得到新的引用，不解除用途限制。
- 浏览器提供受控导航/点击/填表/提取/截图/网络和 sdk.browser.evaluate；秘密通过 input 独立传参，不能拼入源码/日志。页面有网络/第三方脚本，无纯计算沙箱的无 IO 保证；不暴露 Playwright/CDP/Node。
- sdk.compute 按 computations 中的名称执行普通 TS/JS，自定义 AES/RSA/编码/签名不增加站点 SDK；digest/hmac 只是便利原语，不能限制算法种类。compute 无网络/文件/日志，协议私密值不允许输入；返回继承用途限制。
- credentials.normalize/verify 返回候选与证据引用；验证允许动态复合判断，记录检查来源但不保证站点业务语义绝对正确。complete 经绑定与证据检查后统一事务保存。
- 标准 OAuth 的 state、PKCE S256、授权码兑换、设备码 interval/slow_down、令牌刷新由维护中的库与宿主标准机制实现；稳定回调路径以 state 关联会话，不含随机 receiverId。站点端点/scope 是配置，非标准流程用通用能力动态编排。
- 人工图片验证码使用 image+输入+刷新/提交动作，答案绑定当前 challenge。滑块/点选/拼图、远程浏览器接管、原生硬件/企业专有认证不在本轮；详细范围见动态认证规范 §1.1。
- 允许用户明确导入 unverified 凭据；需要 verified 的 method 必须提交有效宿主证据，不能由 guest true 替代。站点业务判断仍由动态代码负责，不能宣称编译即可证明账号身份正确。

#### 生命周期与提交

公开入口仍为 auth_login_start/get/submit/cancel。submit 新增 actionId/submissionId，支持重发、刷新、确认和多步输入，当前会话内重试不重复发送 OTP 或兑换授权码；get 纯读取。

单组一个活动登录、全服务最多 4 个；默认 10 分钟，binding 可提升到 30 分钟。事件调用、每步输入、计时器与网络都有上限，详细数字在动态认证规范中。cancel/expiry 可中断后台任务，迟到 guest/回调/协议结果不能提交；事务已提交返回实际成功，不假装已撤销。

complete 校验所有必需 output 后，在一个事务更新组内来源凭据、授权元数据与验证状态；失败保留旧值。登录/Browser 会话保持内存，终态保留 10 分钟，异常重启后查询 unavailable。已加密的标准 OAuth refresh 配方可独立恢复。一个 binding 是同一共享身份，刷新串行且原子更新所有相关来源副本，不能逐源消费相同的旧 refresh token；登录 session 本身不恢复。

#### 两种未知与兼容

1. 动态输出出现服务端不认识的 block/control/结果结构，或调用不存在 SDK：当前登录失败并返回可诊断的代码/能力错误，交给 AI 修复或报告内核缺口。不能悄悄转 fallback 掩盖错误。
2. 服务端合法输出，旧客户端不会展示：打开同一 session 的平台 fallbackUrl。前端与 MCP 都不能猜测敏感输入或将未知方法映射为其他方法。

现有七种方式和组合必须通过同一契约验收，不能用“后续扩展”推迟。新的底层技术原语确需平台升级时单独评估，但新网站的路径、字段、步骤、验证码或授权端点变化应只修改 DB 动态代码和安装数据。

### 安全边界

- 未认证连接只能调用 `pairing_redeem`。
- 所有其他工具必须通过 Bearer Token。
- Token 撤销后新请求立即失败。
- 撤销时取消该 clientId 创建的活动登录/Browser 会话和修复，阻止未提交阶段继续写入；已经提交的修改保留，最终结果按真实情况记录。

### 4.8 Token、Role 与工具列表的顺序

Token 只负责认证，不绑定 Role，默认全权限。

```text
连接前：
  Token → 验证客户端

连接后：
  tools/list → 返回同一套工具

任务开始时：
  模型读取角色目录
  → 选择 Role
  → context_bootstrap(role)
  → 获得该 Role 的 system prompt / Skills / 指令
```

Role 不影响 `tools/list`，也不隐藏工具。  
Role 是一个任务上下文选择，不是安全边界。

这意味着：

- 所有已认证客户端都能看到同一套工具。
- 模型根据用户输入选择 Role。
- Role 选错只影响行为质量，不会造成权限提升。
- 真正的安全边界由 Token 认证和工具内部校验决定。

### 4.9 Browser MCP 工具与包装逻辑

Platform Browser MCP 使用 Playwright MCP 作为工具实现，但不直接暴露全部工具。

#### 包装层生命周期

```text
browser_session_open
→ 平台验证 Token
→ 可选验证 sourceId
→ 创建 Obscura context
→ 注入该来源 Cookie / 代理 / SSRF 策略
→ 启动或连接 Playwright MCP
→ 返回 { sessionId, expiresAt, url, title }

browser_*({ sessionId, ... })
→ 每次调用校验 sessionId 归属
→ 操作对应 context

browser_session_close({ sessionId })
→ 关闭 context
→ 停止对应 Playwright MCP
→ 幂等

空闲 TTL / 服务重启
→ session 失效
→ 返回 BROWSER_SESSION_UNAVAILABLE
```

MCP 没有协议级会话，不能依赖“当前连接”隐式绑定任务。  
所有 Browser 工具都必须携带显式 `sessionId`。

规则：

- `sessionId` 是不透明随机值，不编码内部结构。
- 每次调用都校验 Token 与 session 的归属。无法创建独立 browser context 时返回 BROWSER_UNAVAILABLE，禁止回退到浏览器默认/其他来源 context。
- 每个 clientId 同时最多 3 个 Browser session，全服务最多 6 个；达到上限返回 BROWSER_LIMIT。
- 同一 Browser session 同时一个命令；并发请求立即返回 BROWSER_SESSION_BUSY，不排队。登录会话使用自己的短状态锁，不与 Browser 命令锁混为一谈。
- 服务重启后所有 session 失效。
- Browser 空闲 TTL=5 分钟、绝对寿命=30 分钟；每次命令成功更新空闲时间。默认单命令 30 秒，允许的 wait 上限同样 30 秒，超时可取消并回收失效页面。description 必须写明这些值。
- browser_close 关闭指定 session 的当前 tab；最后一个 tab 关闭则回收该 session。browser_session_close 幂等关闭整个 context。sessionId 不编码 CDP/路径，服务重启后返回 BROWSER_SESSION_UNAVAILABLE。
- 来源未提供时是公开匿名研究，不能注入任意来源 Cookie；提供 sourceId 时使用该来源的代理和凭据绑定，不允许每次 navigate 切换凭据。

#### 平台额外工具

Playwright MCP 本身没有“带来源 Cookie 的打开”接口，因此包装层增加：

| 工具 | Effect | 输入 | 输出 | 逻辑 |
|---|---|---|---|---|
| `browser_session_open` | read | `{sourceId?,url?}` | `{sessionId,expiresAt,url,title}` | 创建隔离 context，注入来源 Cookie/代理，打开页面 |
| `browser_session_close` | read | `{sessionId}` | `{closed:true}` | 关闭对应 context，幂等 |

其余浏览器工具沿用 Playwright MCP 名称，但统一增加 `sessionId` 字段，由包装层代理。

#### Core 工具策略

仅注册下表允许的工具，不能自动透传上游新增工具。每个工具都额外接收 sessionId；锁定 Playwright MCP 版本，从其 schema 派生后包装校验。版本变更必须重新检查 allowlist、参数和资源输出。

| 工具 | 策略 | 逻辑 |
|---|---|---|
| `browser_navigate` | 允许 | 只允许公网 URL；记录导航 |
| `browser_navigate_back` | 允许 | 返回历史 |
| `browser_snapshot` | 允许 | 截断 accessibility snapshot，保留可操作 ref |
| `browser_find` | 允许 | 在 snapshot 中查找文本/正则 |
| `browser_click` | 允许 | 点击 ref；记录动作 |
| `browser_hover` | 允许 | 悬停 |
| `browser_drag` | 拒绝 | 研究流程不需要拖拽 |
| `browser_drop` | 拒绝 | 不允许投放文件/MIME |
| `browser_type` | 允许 | 输入文本；密码框由包装层拒绝 |
| `browser_fill_form` | 拒绝 | 批量填表风险高，改用逐项输入 |
| `browser_select_option` | 允许 | 选择下拉项 |
| `browser_press_key` | 允许 | 键盘操作，包括翻页 |
| `browser_take_screenshot` | 允许 | 写入临时资产，返回 assetId/URL |
| `browser_tabs` | 允许 | 仅操作当前任务创建的 tab |
| `browser_handle_dialog` | 允许 | 接受/关闭对话框；不自动提交敏感表单 |
| `browser_file_upload` | 拒绝 | 不允许上传本地文件 |
| `browser_console_messages` | 允许 | 截断并过滤敏感信息 |
| `browser_network_requests` | 允许 | 默认排除静态资源，返回编号/方法/URL/状态 |
| `browser_network_request` | 允许 | 请求头脱敏；响应体截断到上限 |
| `browser_evaluate` | 允许但限制 | 只允许页面上下文；限制长度；记录审计 |
| `browser_run_code_unsafe` | 拒绝 | 可执行 Node/Playwright 代码，禁止 |
| `browser_wait_for` | 允许 | 等待文本/时间，必须设上限 |
| `browser_close` | 允许 | 关闭当前页面；由平台回收 context |
| `browser_resize` | 拒绝 | 研究流程不需要改变窗口 |

#### 其他 Playwright MCP 能力组

默认不启用，避免工具膨胀和安全风险：

| 能力组 | 工具 | 策略 | 原因 |
|---|---|---|---|
| network | `browser_route`、`browser_route_list`、`browser_unroute`、`browser_network_state_set` | 不启用 | 研究不需要 mock/离线；Network 读取已在 core |
| storage | `browser_cookie_*`、`browser_localstorage_*`、`browser_sessionstorage_*`、`browser_storage_state`、`browser_set_storage_state` | 不启用 | Cookie 由平台管理，不能暴露给模型 |
| testing | `browser_verify_*`、`browser_generate_locator` | 不启用 | 不是采集研究必需 |
| vision | `browser_mouse_*` | 不启用 | 当前文本模型无视觉能力；后续多模态再评估 |
| pdf | `browser_pdf_save` | 不启用 | 不是研究必需 |
| devtools | `browser_start_tracing`、`browser_stop_tracing`、`browser_start_video`、`browser_stop_video`、`browser_video_chapter`、`browser_video_show_actions`、`browser_video_hide_actions`、`browser_start_recording`、`browser_stop_recording`、`browser_highlight`、`browser_hide_highlight`、`browser_annotate`、`browser_resume` | 不启用 | 调试/录制能力，不是生产研究必需 |
| config | `browser_get_config` | 不启用 | 暴露内部配置无收益 |

如果未来启用 `vision`，必须确认模型支持图像输入，并重新做安全评审。

#### Network 证据逻辑

平台包装层默认只自动记录请求元数据；请求/响应体仅在明确读取某条 Network 证据时捕获，单条文本最多 256 KiB、会话总量 2 MiB，超出提供截断标志。不得默认保存全部响应体。元数据包括：

```text
请求编号
method
URL
status
content-type
```

返回给模型时：

- 默认去掉静态资源；
- Cookie、Authorization、Set-Cookie 脱敏；
- 单条响应体截断；
- 支持只返回顶层字段摘要；
- 大响应按限额写入临时 artifact，返回 resourceUri/bytes/truncated，不把未捕获的内容假装完整。
- Console/Network/evaluate/截图元数据走统一输出裁剪和已知敏感值脱敏。任意页面脚本并不等于秘密隔离沙箱；只承诺平台不会主动暴露宿主凭据接口，不用长度限制宣称可以证明页面内代码绝对无副作用。


### 4.10 锁、来源执行与异步修复

#### 共享锁及调用关系

单实例部署，锁在业务服务内存中；所有 Web/HTTP/MCP/内部 Agent/调度器都使用同一服务，不允许某个入口直接写 store 绕过验证。

| 锁 | 覆盖 |
|---|---|
| source:<id> | 修改、正式运行、修复、删除来源 |
| auth:<group> | 登录、组凭据修改、成员归属/origin/bindings/useProxy 的变化 |
| secret:<sourceId> | 没有认证组的单来源 secrets 修改 |
| adapters | 候选适配器编译与原子保存；来源编译读取固定的当前适配器快照 |

公开入口获取一次锁；已获锁的修复内部保存/验证运行复用操作上下文，不重新获取同一锁。上下文是服务内部闭包，不能接受客户端传入 bypassLock 标志。

- 冲突立即返回 SOURCE_BUSY / AUTH_GROUP_BUSY，带安全的 startedAt、正在执行的动作；有 repairId/activeSessionId 时可返回。第一版不建立等待队列。
- 需要多把锁时统一按 auth key → source id → secret key 的字典序取得，失败释放已取得的锁；不在网络期间等待另一个操作的锁。
- 登录持有 auth 锁时同会话控制操作按 §4.7.1 执行，读不阻塞；成员编辑/删除和 secrets 操作仍被排斥。
- 正式运行读取 source、适配器和凭据快照后执行，不能在一轮中混用新旧值。独立 preview 不占 source 写锁，只读快照并用临时资产；它不为下一次保存提供校验凭证。
- 最多同时 2 个正式运行，2 个修复；达到上限返回 EXECUTION_LIMIT/REPAIR_LIMIT。调度器使用同一运行名额。每来源仍只有一个写操作。
- 运行结束释放锁后才提交自动修复请求；修复内部的验证运行携带宿主内部 trigger=repair_verification，不再触发自动修复，避免递归。一次失败只申请一次自动修复，不在后台无限重试。

#### 同步、取消与更新

sources_create/update/preview/run 同步。沙箱执行仍为 60 秒；请求总截止 120 秒，覆盖编译、网络、验证和数据库步骤，超时错误为 EXECUTION_TIMEOUT（预览可用 PREVIEW_TIMEOUT）。宿主必须传播 AbortSignal，不能只对 Promise.race 返回超时而继续提交。

- 提交前的取消/超时阻止保存；已提交或数据库提交结果不明时不得谎称没有修改。网络失败后读取来源/运行记录核对，不自动重试 create/run/repair。
- sourceInputSchema 约束在共享 service 内执行。create 默认 enabled=false，编译合法即可保存草稿；不强制非空样本。create enabled=true 或 false→true 时执行一次试跑，空数组合法；失败不保存/启用。
- update 锁内读取当前值后合并 patch。顶层省略保持；config 整体替换。实际 code/url/config/useProxy 发生变化时编译并用候选配置预览，结果不入正式库。
- 只改变 name、intervalSeconds、enabled:false 时仅做字段/组一致性校验，不编译、不联网。如果请求同时修改采集相关字段，仍按这些字段验证，不能借暂停跳过。
- 不做 expectedUpdatedAt/revision/通用幂等/代码历史；旧快照覆盖风险明确接受。updatedAt 是修改时间，不能被客户端当作条件提交令牌。
- HTTP PUT 和 MCP update 都使用同一 `{patch}` 语义；Web 按操作发送最小 patch。运行中的 UI 不再靠读全量来源后回写避免冲突。
- 正式运行创建 collection_runs 后才能开始执行。CollectionRun.status 表示实际成败；HTTP/MCP 成功返回记录并不表示采集成功。

#### 修复结果与最小持久化

详细 RepairView 和错误见能力规范 §4.10。sources_repair 校验资格并取得锁后预分配 repairId，在内存保存 `{id,sourceId,startedAt,status:'running',phase,committed:false}`，然后返回 started/repairId。

后台流程：诊断 → 编译/预览候选 → 保存代码 → 正式验证运行 → 写终态 source_repairs → 释放锁。手动修复要求最近一次失败且属于可修复类型；连续两次失败和历史成功门槛只用于自动修复。复用现有错误分类，不把登录失效当解析错误修复。

- 修复总截止 600 秒，模型请求仍按设置上限 300 秒；生成失败、不合法输出和网络失败都要给最终脱敏记录，不只捕获 LlmError。
- 修复使用启动时的来源快照，全程持来源锁。预览结果可为空；站点特定质量检查由动态驱动/Skill 说明，不能统一强制一条。
- 保存后设置 committed=true/sourceUpdatedAt；后续验证失败的终态仍保留 true。保存与运行不是一个跨网络事务，不提供回滚旧代码。
- source_repairs 增加 started_at/finished_at/committed/source_updated_at/run_id/conversation_id 可空字段；id 使用预分配值，现有诊断字段保留。最终写入前用同一 ID upsert，不产生第二份记录。
- repairs_get 先读当前内存运行状态，再读持久化终态。正常终态落库后再移除运行对象，查询不留空窗；落库失败时保留脱敏内存终态 1 小时并记录宿主错误。
- 异常重启后未完成修复没有最终记录，此限制接受。返回 REPAIR_RESULT_UNAVAILABLE，绝不凭“没记录”推断 committed=false，也不自动重跑。无需 source_operations/job 表。
- 外部 MCP 手动修复只保存 source_repairs，不保存外部聊天。内部对话发起的修复关联现有 conversationId；自动修复创建独立对话。Web 按钮发起的修复可无 conversationId，仍有完整修复记录。

### 4.11 资产、认证会话页面与输出限额

- 永久资产继续使用内容哈希，正式采集输出可以引用；预览、研究截图和登录二维码写独立 temporary 命名空间，ID 为随机 UUID，绝不与永久文件共用可删除路径。
- 临时元数据记录 assetId/mimeType/bytes/createdAt/expiresAt。一般研究/预览资产 TTL=1 小时；登录图片不晚于 session 截止。每分钟清理过期临时文件，启动时补清理；不得依据同 hash 删除永久资产。
- 单张登录 QR 上限 2 MiB。单 Browser 研究会话临时产物总量上限 32 MiB；超限返回 ASSET_LIMIT，不无界落盘。其他下载保持现有 SDK 大小限制。
- assets_get 和 MCP resources/read 使用同一认证服务。永久 URI 为 omniweaver://assets/permanent/<sha256>，临时 URI 为 omniweaver://assets/temporary/<uuid>；过期返回 ASSET_EXPIRED（已清理后可返回 ASSET_NOT_FOUND）。
- HTTP 分别使用 GET /api/assets/:sha256 和 GET /api/assets/temporary/:id，不返回宿主路径。MCP image 适配和平台会话页面读取同一图像。
- fallbackUrl 固定由 PUBLIC_BASE_URL + /login/sessions/:id 生成。该页面使用现有已认证 Web 访问链路，页面本身不拿长期 MCP Token；未认证访问按部署的 Web 认证流程处理。
- 文本、Network、工具结果都有显式上限；不把截断后的正文伪装为完整数据。超过范围应给截断标志、分页入口或 RESULT_TOO_LARGE，规则见能力规范。

---

## 5. A 方案：Bootstrap Context

### 5.1 作用

`context_bootstrap` 返回当前 Role 需要的最小上下文：

```json
{
  "role": {
    "id": "source-maintainer",
    "instructions": "..."
  },
  "skills": [
    {
      "id": "omniweaver-add-source",
      "content": "..."
    },
    {
      "id": "omniweaver-repair-source",
      "content": "..."
    }
  ],
  "contract": {},
  "policies": []
}
```

### 5.2 使用场景

- 内部 Agent 不调用 bootstrap，由服务端直接把同一份 Role / Skills / Contract 注入 system prompt。
- 外部 Agent 必须使用 A 或 B 获取同一份上下文；不支持 Prompts / Resources 的客户端使用 A。
- A 和 B 都是平台实现，不是“可选功能”。

### 5.3 不作为写操作前置条件

不要求写操作先调用 bootstrap。

原因：

1. Bootstrap 解决“模型有没有读到规范”，不解决“写出的结果是否正确”。
2. 单用户平台中，真正的安全边界是 Token 认证和写操作验证。
3. 外部 Agent 可能因为客户端限制无法调用 bootstrap；强制它只会制造失败。

因此：

```text
外部上下文入口：A 或 B
内部上下文入口：服务端直接注入
写操作：必须验证
权限：服务端强制
```

Bootstrap 不是可选能力，也不是写操作安全门。

### 5.4 实现方式

`context_bootstrap` 不是某个现成框架的标准组件，而是平台自定义的 MCP Tool。

实现只需要：

- 用 MCP SDK 注册工具
- 读取当前 Role、Skills、Contract
- 返回结构化上下文
- 内部 Agent 复用同一个读取函数，但直接拼进 system prompt

不需要为 bootstrap 引入额外框架。

---

## 6. B 方案：MCP Prompts / Resources

### 6.1 Resources

把 Skills 和 Roles 暴露为标准 MCP 资源：

```text
omniweaver://skills/omniweaver-add-source
omniweaver://skills/omniweaver-repair-source
omniweaver://roles/source-maintainer
```

适合支持 Resources 的客户端。

### 6.2 Prompts

把常用任务暴露为 MCP Prompt：

```text
omniweaver:add-source
omniweaver:repair-source
omniweaver:research-web
```

适合支持 Prompts 的客户端，用户可以直接选择任务模板。

### 6.3 A 和 B 同时提供

A 和 B 都是平台能力，必须同时实现。

```text
A：通用上下文入口
B：MCP 原生体验入口
```

两者读取同一份 Skills / Roles 文件，不复制内容。客户端支持哪个就用哪个；不支持 B 时使用 A。

---

## 7. 更新语义

### 7.1 服务端更新

Skills、Roles 和 Context 的事实来源在服务端。平台不要求客户端安装文件，但无法禁止客户端缓存；仅保证实际发生新读取时返回当前内容。

```text
新任务 / 新 bootstrap / 新 resource 读取
→ 获取最新内容
```

### 7.2 旧会话

已经加载到模型上下文中的 Skills 不会自动更新。

```text
服务端更新 Skills
→ 旧会话上下文仍是旧内容
→ 新会话或再次 bootstrap 才使用新内容
```

这是正常语义，不做自动推送。

### 7.3 工具定义变化

新增 MCP Tool 或修改 Tool schema：

- 需要服务端部署或重启
- 客户端可能需要刷新工具列表或重连
- 不能承诺所有客户端自动发现

### 7.4 不做 hash / updatedAt（第一版）

第一版不返回 `hash` 或 `updatedAt` 作为客户端缓存协议。

原因：

1. 它不能解决旧会话上下文不更新的问题。
2. 客户端缓存行为不一致；有的客户端即使收到变更通知也不刷新。
3. 增加 API 字段和客户端判断逻辑，收益不明确。
4. 当前规模下，每次 bootstrap 重新读取已经足够。

如果以后出现真实的缓存问题，再考虑：

- 自动计算的 content hash
- HTTP ETag / Cache-Control
- MCP 缓存提示

但不要提前设计版本系统。

### 7.5 参考判断

- MCP 规范草案已经为 `tools/list`、`prompts/list`、`resources/list`、`resources/read` 定义了 `ttlMs` 和 `cacheScope`，也支持 `list_changed` 通知。但这些是客户端行为提示，不是强制刷新；不同客户端支持程度不一致。
- Claude Code 等客户端存在 skill 文件变更后需要重启、`list_changed` 不被处理的问题。给内容加 hash 不能解决客户端不重新读取的问题。
- open-xquant 的 `source_sha256` 用于安装/卸载/升级时的文件完整性，不是运行期 Skills 缓存协议。

因此本项目不自定义 hash/updatedAt 协议。需要刷新时，重新执行 bootstrap 或重新读取 resource；需要缓存控制时，优先使用 MCP 标准字段，而不是自己发明一套。

---

## 8. Skills 与 Roles 最小约定

### 8.1 不做手工 Manifest

不维护单独的 `manifest.json`。

目录即注册表：

```text
skills/<skill-id>/SKILL.md
roles/<role-id>.md
```

启动时扫描目录，生成内存索引。每次 bootstrap/skills_read/resource 读取重新读取并校验引用文件；新增/删除 Skill 或 Role 需要重建目录索引（第一版通过服务重启），正文修改不要求重启。

### 8.2 Skill 最小 frontmatter

```yaml
---
name: omniweaver-repair-source
description: 修复失败的数据源，确认接口和解析逻辑，生成完整替换代码。
---
```

规则：

- `name` 必须匹配目录名
- `description` 必填
- 细节放 `references/`
- 不写 `version`
- 不写 `hash`
- 不写复杂输入输出 schema

### 8.3 Role 最小 frontmatter

```yaml
---
name: source-maintainer
description: 维护数据源，能够研究接口、预览、保存和运行来源。
skills:
  - omniweaver-overview
  - omniweaver-add-source
  - omniweaver-repair-source
---
```

正文写：

- 职责
- 禁止事项
- 需要用户确认的操作
- 输出格式

不写：

- `ownership_resolution`
- `forbidden_outputs` 的复杂所有权
- 输入输出 schema 的完整 DSL
- 多版本兼容字段

### 8.4 启动校验

只做必要校验：

- frontmatter 是否存在
- name / description 是否有效
- ID 是否重复
- Role 引用的 Skill 是否存在
- 解析后的路径是否越界；operator 目录拒绝越界 symlink，开发目录兼容入口的 symlink 不由远程读取器扫描
- 文件大小是否超过能力规范中的上限

启动索引校验失败时 MCP/context 子系统启动失败，输出安全的配置错误；已经运行的采集服务不因为单次读取到无效 Skill 而退出。读取时校验失败返回 SKILL_INVALID，不悄悄使用旧内容。

### 8.5 开发者 Skills 与操作者 Skills 分开

开发者 Skills 和平台操作者 Skills 面向不同对象，建议使用同一个顶层目录、不同子目录：

```text
skills/
  developer/
    omniweaver-development/
      SKILL.md
    omniweaver-add-source/
    omniweaver-repair-source/
  operator/
    omniweaver-overview/
    omniweaver-add-source/
    omniweaver-repair-source/
```

规则：

- 开发 Agent 同时加载 `skills/developer` 与 `skills/operator`（由统一入口生成，不依赖任何客户端专用配置），可以修改框架。
- 内部/外部 Agent 只拿 `skills/operator`，不拿框架开发 skills。
- 两者共用的技能只有一份文件，不允许同一 ID 出现在两个集合。
- MCP Server 显式读取 `skills/operator`；不依赖客户端自动发现。
- 其他只扫描固定路径的客户端运行 `npm run skills:sync` 生成 `.agents/skills`、`.claude/skills`；入口不进 git，Windows 用 junction，失败退回复制。
- 目录扫描自动生成索引，仍然不需要手工 manifest。

第一版至少提供 overview/add-source/repair-source 三个 operator Skill，包含本轮真实工具调用和错误处理。研究流程可先作为 add-source 的 references；不需要为了目录完整额外创建无实际任务的 Skill。


### 8.6 Skill 文件读取协议

Skill 不只有正文，还可能有：

```text
references/
assets/
scripts/
```

`skills_list` 返回 `{items:[{id,description,files}]}`。files 是同一 Skill 内可读取的 UTF-8 文件相对路径，至少包含 SKILL.md；列表不包含开发 Skills、绝对路径或未允许的二进制。

`skills_read`：

```text
{ id, path? }
```

规则：

- 不传 `path` 返回 `SKILL.md` 正文。
- `path` 必须是 Skill 目录内的安全相对路径。
- 拒绝绝对路径、`..`、symlink 越界。
- 单个 UTF-8 文件上限 128 KiB，bootstrap 总量 512 KiB；返回 contentType/bytes，超限报错，不截断指令。
- `scripts/` 只返回内容和说明，不在平台执行。
- 外部 Agent 是否执行脚本由客户端决定。
- `context_bootstrap` 返回 Skill 清单和正文，但不能保证客户端把它提升为 system prompt。

对外承诺是：

> 提供相同的指导内容；上下文优先级由客户端决定。

---

## 9. Roles 与权限

### 9.1 第一版角色

```text
viewer
source-maintainer
```

`developer` 是本地开发 Agent 的角色，不属于平台 MCP Role；data-processor 等角色等相应业务能力实现后再加入。

### 9.2 Token 全权限，不做 scope

平台是单用户自托管，能连接 MCP 的都是平台维护者。

因此：

```text
Token = 全权限
```

不做：

- read/write scope
- read-only token
- Role 权限
- requiredScope
- 多级授权

工具的 `Effect` 只用于文档描述：

```text
read   不修改平台业务数据
write  创建、修改、删除平台业务数据
```

工具的副作用仍用 annotations 描述：

```text
readOnlyHint       是否真正无副作用
openWorldHint      是否访问开放网络/第三方
destructiveHint    是否可能造成破坏
idempotentHint     是否幂等
```

因此可以同时存在：

```text
effect = read
readOnlyHint = false
openWorldHint = true
```

这是描述 preview/browser 这类“不写平台、但有外部副作用”的工具，不是权限模型。

Role 决定：

- 默认注入哪些 Skills
- 默认使用哪个系统提示词
- 当前任务的上下文

Role 不决定：

- tools/list
- 工具可见性
- 权限

Token 只负责：

- 认证
- 撤销
- 审计

不做：

- 每个来源的 ownership
- 用户组
- 条件权限
- 多租户
- 审批工作流

### 9.3 Role 不是安全边界

Role 的 Markdown 只影响行为和上下文，不影响安全边界。

真正的安全边界：

```text
Token 认证
+ 工具内部校验
```

---

## 10. 写操作验证

### 10.1 不依赖 bootstrap

无论是否调用 bootstrap，写操作都必须自行验证。

### 10.2 数据源保存

验证必须放在共享业务操作中，而不是 MCP 工具里：

```text
HTTP API / MCP / 自动修复
  → 同一个 engine.saveSource / source service
  → 编译、预览、schema、场景化检查
  → 保存
```

不能把“至少一条数据”作为统一保存门槛。不同场景：

| 场景 | 编译 | 预览 | 至少一条 | 说明 |
|---|---|---|---|---|
| 创建草稿 | 必需 | 可选 | 否 | 可能等待配置凭据 |
| 修改 code/url/config/useProxy | 必需 | 必需 | 否 | 候选配置试跑，合法空来源允许 |
| 启用定时 | 必需 | 必需 | 否 | create enabled=true / false→true 先试跑，成功才启用 |
| 手动运行 | 必需 | 运行本身 | 否 | 空结果合法 |
| 暂停来源 | 否 | 否 | 否 | 不触发网络 |

编译和 schema 只能证明结构合法，不能证明内容正确。  
“无敏感信息”只能做模式扫描和边界检查，不能承诺绝对安全。

失败直接返回错误，不保存。

### 10.3 未来数据处理

```text
pipeline.preview / dry-run
  → 输出 schema
  → 行数 / 字段检查
  → 才允许保存或运行
```

### 10.4 Skills / Roles

Skills 是 Markdown，不能“编译”。

只校验：

- frontmatter
- 引用
- 路径
- 大小

真正的修改通过 Git 评审。

---

## 11. 外部 Agent 接入

### 11.1 通用方式

外部客户端只需要配置：

```text
OmniWeaver MCP Server
Token
```

Token 是平台访问凭据，不是模型凭据：

- 标识调用方
- 支持撤销
- 用于审计
- 不把数据库和密钥暴露给外部 Agent

任务开始时：

```text
模型读取 roles_list
→ 根据用户输入选择 Role
→ context_bootstrap(role)
→ 获得该 Role 的 Skills / 指令
```

支持 Prompts / Resources 的客户端也可以使用 B。

### 11.2 不做跨客户端安装器

不为 Codex、WorkBuddy、Claude、Cursor 分别维护安装器。

理由：

- Skills / Roles 可以由服务端提供
- 安装器会引入版本漂移
- 每个客户端的格式和目录不同
- 外部 Agent 的核心需求是工具和上下文，不是文件安装

如果将来确实需要本地文件，只提供一个通用 Skill 包，不做 per-client adapter。

### 11.3 Codex / WorkBuddy

两者只要能连接 MCP，就能获得：

- 同一套工具
- 同一个 Browser 能力组
- 同一个 bootstrap / Prompts / Resources
- 同一个全权限 Token

Role 由任务开始时模型选择，不影响工具列表。

行为是否完全一致取决于客户端本身，不在平台承诺范围内；平台保证的是能力、权限、数据和验证边界一致。

如果未来要求严格一致，应让外部客户端只调用平台托管 Agent 的单一入口，而不是让外部客户端自己运行完整的 Agent Loop。

---

## 12. 内部 Agent

```text
Vercel AI SDK
+ OmniWeaver MCP Server
+ Agent Context
```

内部 Agent 的 Agent Context 指：

```text
Role 指令
+ Skills 正文
+ SDK Contract
+ Policies
```

内部 Agent 也根据用户任务选择 Role，然后由服务端直接组装 system prompt，不依赖 `context_bootstrap` 工具调用。

工具实现和外部 Agent 共用同一份能力注册表；Role 不改变工具列表。

### 12.1 对话持久化

内部 Agent 的对话写入数据库。

```text
agent_conversations
  id
  trigger          internal_chat | auto_repair
  role
  source_id?
  status          running | succeeded | failed | interrupted
  model
  summary
  created_at
  updated_at
  completed_at

agent_messages
  id
  conversation_id
  role             user | assistant | tool | system
  content
  sequence        # 同一 conversation 内递增且唯一
  tool_call_id?
  tool_name?
  tool_input?
  tool_output?
  created_at
```

规则：

- 只有两类对话：`internal_chat`、`auto_repair`。
- 不同时设计 scheduled/maintenance/external 等类型。
- `auto_repair` 由来源运行失败触发，创建独立 conversation。
- 手动修复如果从内部对话发起，复用 `internal_chat` conversation。
- 外部 Agent 的对话不保存、不展示、不进入对话列表。
- `source_repairs` 关联最终修复记录。
- `tool_call_id` 用于关联一次模型输出中的多个工具调用及结果。
- 写入数据库前统一脱敏 `content/tool_input/tool_output`：API Key、Cookie、Token、代理密码、secret 值不能落库。
- 外部 Agent 发起的修复如果是平台内部执行，只记录 `source_repairs`，不保存外部对话。
- 对话列表/详情同时提供 HTTP 与 conversations_list/get，只返回落库前脱敏的记录。外部 Agent 可以读取平台内部执行历史，平台不保存外部客户端聊天历史。

UI 只需要：

```text
全部
内部对话
自动修复
```

第一版支持按来源、状态分页查询，按创建时间排序，查看消息和工具调用；时间区间筛选等扩展按实际 UI 需求加入同一工具。服务启动将未完成内部对话标为 interrupted；不自动恢复模型执行。

消息按 sequence 定序（toolCallId 关联调用与结果，不能仅按时间戳排序）；正文使用文本/资源引用的 JSON 数组。所有 content/toolInput/toolOutput 在进入任何持久化和日志前做字段级脱敏。secrets 值、apiKey、Cookie/Authorization、代理 URL 用户信息不保存；敏感输入用字段名与“已提供”标记替代。未知工具按拒绝记录参数值处理，不能默认全量 JSON.stringify。

首次内部聊天界面如纳入本轮，应通过同一 MCP 工具集驱动；对话存储不要求重新实现现有单次修复的模型循环。总模型步数上限 20、总运行 10 分钟，超限结束为 failed 并说明，不无限调用修复/登录工具。

---

## 13. 新功能接入检查清单

后续增加任何平台能力时，默认需要完成以下检查：

- [ ] 能力是否注册到统一 Tool Registry
- [ ] 是否注册到 OmniWeaver MCP Server
- [ ] 是否提供清晰的 title、description、inputSchema、outputSchema
- [ ] 是否标注 readOnlyHint / destructiveHint / openWorldHint / idempotentHint
- [ ] Effect 描述是否正确（是否修改平台业务数据）
- [ ] 是否需要新的 Skill 或 references
- [ ] 是否同步到 A（bootstrap）和 B（Prompts / Resources）
- [ ] 是否需要新的 Role 或更新 Role 选择规则
- [ ] 写操作是否有确定性验证
- [ ] 修复是否关联 repairId；内部执行按触发来源关联对话，所有正常结束写 source_repairs
- [ ] 是否限制敏感数据和凭据
- [ ] 是否有超时、取消、并发限制
- [ ] 是否有最小测试
- [ ] 是否更新本设计文档和开发文档

不需要：

- 为每个客户端写适配器
- 为每个能力做版本系统
- 为每个写操作增加 bootstrap 前置条件

---

## 14. 安全边界

- 外部客户端只拿 Token，不拿数据库和密钥
- Browser 能力组不暴露裸 CDP
- 已保存的 Cookie/Token 不回显；敏感表单可在同会话平台页面填写，不能承诺客户端直传的工具输入永不进入模型上下文
- 页面内容视为不可信，防止提示词注入
- 只允许公网 HTTP(S)
- Browser 不默认只读；用 effect + annotations 描述副作用
- 写操作必须验证
- 所有 MCP 调用记录审计日志

---

## 15. 明确不做

第一版明确不做：

- 跨客户端安装器
- 手工 Skill / Role manifest
- Skill 版本号、hash、迁移
- 复杂 RBAC
- 多租户
- 旧会话自动刷新
- 所有客户端推理行为完全一致的保证
- 把 bootstrap 当作写操作安全门

---

## 16. 待评审问题

以下问题不属于当前文档的结构决策，留到实现/客户端验证阶段：

1. 按已选 Streamable HTTP `/mcp` + 官方 v2 SDK，实测并锁定可用 SDK 与客户端版本。
2. WorkBuddy 是否支持远程 MCP？是否需要本地桥？
3. 外部客户端对 MCP image/resource 的二维码展示支持程度。

已经决定，不再作为待评审项：

- Role 由模型在任务开始时选择
- bootstrap 不作为写操作安全门
- 写操作验证放在共享业务 service
- HTTP 与 MCP 使用同一业务操作
- Browser 工具必须显式 sessionId
- 删除工具不在模型输入里要求 confirm:true

---

## 17. 结论

```text
OmniWeaver MCP Server
+ Core 能力组
+ Browser 能力组
+ Bootstrap (A)
+ MCP Prompts / Resources (B)
+ 少量 Skills
+ 少量 Roles
+ 写操作验证
```

这是当前阶段的最小完整方案。

它保留了 AI 持续完善平台的能力，同时避免把 Skills、Roles、权限和缓存做成一个难以维护的元系统。

---

## 18. 验收场景

实现必须有下面这些可执行结果。测试可分单元/集成/真实服务冒烟；协议 JSON Schema 与 TypeScript 类型检查不能替代行为测试。

| 场景 | 必须观察到的结果 |
|---|---|
| HTTP/MCP 等价 | 同一初始数据，同一业务操作得到相同数据变化和错误；前端没有独占业务逻辑 |
| 配对并发兑换 | 一个 code 只有一次成功；后续失败；Token/hash 不进入日志 |
| Token 撤销 | 后续 tools/resources 请求 401；未提交活动登录/修复停止，已提交结果保留 |
| 默认登录方式 | 不传 method 使用显式 defaultMethod；methods 改顺序不改变行为 |
| 雪球 QR | 实际生成二维码，两通道展示同一临时资产；真实扫码后在线验证、原子保存，get 只读取 |
| 雪球 Cookie | 使用 Cookie 导入复用同一验证；匿名/过期 Cookie 不误判登录 |
| 动态未验证导入 | 普通 DB driver 格式检查后 unverified；无需 generic 宿主实现 |
| 不合法输入 | 缺必填、额外键、错误 JSON、无关域 Cookie、超大小都不写凭据；错误无敏感值 |
| 候选登录失败 | 原有可用凭据及其验证状态保持；本次 session 失败信息单独可查 |
| 同一步骤重复 submit | 只接受一次候选，不重复验证/提交；重复调用返回当前视图 |
| 旧步骤 | QR 刷新/表单重填后，旧 interactionId 被拒绝，不提交给新步骤 |
| cancel 与 check 竞争 | cancel 先于提交则不写；事务已提交则返回 succeeded，不制造虚假 cancelled |
| 同会话双客户端 | Web 和 MCP 查询/提交同一 session；状态一致，无双重保存 |
| 认证组冲突 | 不一致的 driver/policy/binding/proxy 被拒绝；成员变化不能静默扩大写入范围 |
| 组事务失败 | 任一成员写失败全部回滚，不能半组新凭据半组旧凭据 |
| 登录过期/重启 | 浏览器和锁回收；终态按保留期可读；重启丢失返回 SESSION_UNAVAILABLE 并提示查现状 |
| 两类未知 | 非法 dynamic block/control 在服务端失败；合法输出仅旧客户端不识别时 fallback |
| 动态扩展 | 新增七类站点 fixture 只写 login_drivers/binding 数据，SDK/前端无站点或算法枚举修改 |
| OAuth/设备码 | 错 state/重复 callback/取消后 callback 拒绝；slow_down 增加轮询间隔，device_code 不泄漏 |
| OTP/多步 | 手机号→OTP→恢复码等使用 action/field/state，前导零保留，重发遵守 cooldown |
| 凭据刷新 | 同 binding 多来源过期只刷新一次、所有副本原子替换，invalid_grant 要求重授权 |
| 动态加密/签名 | 编排和计算模块分离；真实 AES/RSA 向量不改 SDK；秘密结果/异常不回显 |
| 页面算法 | 使用独立 input 调页面函数，页面有 IO 与纯计算无 IO 区分；超时回收隔离页 |
| 图片验证码 | challenge/图片/答案关联，刷新与旧提交顺序确定，重发 cooldown 不因换卡片重置 |
| 方法能力发现 | OAuth 缺能力仅禁用该 method，Cookie 导入仍可用 |
| 临时资产清理 | 到期不可读且会清理；同内容永久资产仍可用；URI 不暴露宿主路径 |
| 混合来源更新 | enabled=false + code 修改仍编译预览；单纯暂停不联网 |
| 来源锁 | 两个写入口竞争返回 busy；修复内部保存/运行不自锁；调度器不能绕过 |
| 同步断开/超时 | 提交前停止；提交后查询能看到实际结果，调用方不盲目重试 |
| 修复查询 | 接受后 repairs_get 立即返回 running；终态复用同 ID；保存后验证失败 committed=true |
| 修复重启丢失 | 返回 REPAIR_RESULT_UNAVAILABLE，不误报未修改，不自动重跑 |
| 自动修复 | 释放采集锁后启动；修复验证运行失败不递归触发另一次修复 |
| 对话脱敏 | secrets_set/登录表单/代理密码不进入消息、审计和错误；多工具结果按 toolCallId 关联 |
| Skills | 只通过 MCP 读正文与引用；未知路径、越界、超大小失败；新文件索引更新行为明确 |
| 适配器 | 内部编译候选和依赖来源；失败不保存；MCP/HTTP 相同规则 |
| 客户端互通 | 锁定的 SDK/Playwright MCP/目标客户端实际完成发现、错误、组合交互 image/link/code/form 和 fallback 流程 |

首次实现统一登录先用七类动态 fixture 和组合流程检验契约，真实路径至少完成雪球扫码、一个 Token/Cookie 来源，一个标准 OAuth/设备码服务，以及一个特殊 JS 参数计算来源的可用路径。网络不可用时记录未完成项，不用 mock 宣称真实登录已验证。

---

## 19. 页面功能与 MCP 等价矩阵

这里把 Web 页面及其依赖的现有 API 一起列出。`HTTP API` 列“已存在”只表示后端能力存在，不代表页面上已经有对应按钮。

| Web 页面能力 | HTTP API | MCP 工具 | 状态 |
|---|---|---|---|
| 工作台统计、需要关注来源 | `/api/overview` | `platform_overview`、`sources_list` | 字段需补齐 |
| 来源列表、搜索、筛选 | `/api/sources` | `sources_list` | 已设计 |
| 来源详情、代码 | `/api/sources/:id` | `sources_get` | 已设计 |
| 新建来源 | `POST /api/sources` | `sources_create` | 已设计，需共享校验 |
| 修改来源 | `PUT /api/sources/:id` | `sources_update` | 已设计，last-write-wins |
| 启停、切换代理 | `PUT /api/sources/:id` | `sources_update` | 已设计 |
| 删除来源 | `DELETE /api/sources/:id` | `sources_delete` | 已设计 |
| 立即采集 | `POST /api/sources/:id/run` | `sources_run` | 同步，最长 60 秒 |
| 运行记录、日志 | `/api/sources/:id/runs` | `runs_list`、`runs_get` | `runs_get` API 需补 |
| 立即 AI 修复 | `POST /api/sources/:id/repair` | `sources_repair` + `repairs_list` | 异步，最终记录 |
| 修复记录 | `/api/sources/:id/repairs`、`/api/repairs/:id` | `repairs_list/get` | 含运行中查询与 committed |
| 内部对话及工具调用 | `/api/agent/conversations`、`/:id` | `conversations_list/get` | 脱敏、分页、sequence |
| 浏览条目、详情 | `/api/sources/:id/items` | `items_list`、`items_get` | `items_get` API 需补 |
| 来源凭据 | `/api/sources/:id/secrets` | `secrets_list/set/delete` | 已设计 |
| 认证组保存/清除 | `/api/auth/:key` | `auth_group_credentials_set/clear` | 底层管理 |
| 扫码 / Cookie / Token 登录 | 登录会话 API | `auth_login_start/get/submit/cancel` | 需统一登录服务 |
| 代理配置 | `/api/settings/proxy` | `settings_get/proxy_set` | 已设计 |
| LLM 配置、测试 | `/api/settings/llm` | `settings_get/llm_set/llm_test` | 已设计 |
| 图片/媒体 | `/api/assets/:sha256`、`/api/assets/temporary/:id` | `assets_get` | 永久/临时分离；认证 resource/image |
| 动态登录驱动/安装绑定 | /api/login-drivers、/api/auth-bindings | login_drivers_*、auth_bindings_* | DB 代码扩展，不改内核 |
| 适配器读取/保存 | `/api/platform-adapters`、`/:key` | `platform_adapters_list/get/save/validate` | 第一版全部纳入，保存内部校验 |
| MCP 客户端撤销 | `/api/mcp/clients`、`/:id` | `mcp_clients_list/revoke` | 首次配对码生成仍只在已认证管理页 |

---

## 20. 当前实现差距

以下差距是代码状态，不是设计状态：

2026-10-29 实现状态：

| 项目 | 状态 |
|---|---|
| MCP Server | 已实现 `/mcp`，官方 v2 server/node，MCP 2026-07-28 |
| 配对/Token | 已实现短期配对码、hash Token、撤销 |
| 修复异步 | 已实现 repairId 内存运行态 + source_repairs 终态 |
| runs_get / items_get | 已实现 |
| conversations_list/get | 已实现，只读脱敏内部记录 |
| 内部 AI Chat | 已实现 Web Chat + 同一 MCP 工具注册表 + `internal_chat` 持久化 |
| 动态认证 | 已实现 login_drivers/auth_bindings、组合交互、AuthRef、compute、browser evaluate、OAuth/设备码、callback、组凭据事务、OAuth refresh |
| Browser 显式 session | 已实现平台包装的 open/close/navigate/snapshot/click/type/key/wait/screenshot/evaluate/network |
| 共享 source service | 已实现 source/auth 内存锁、patch 更新、异步修复入口 |
| Skills/Roles | 已实现 `skills/developer`、`skills/operator`、`roles` 与 bootstrap |
| MCP Resources/Prompts | 已实现 docs/Skills/Roles/assets resources 与 Role prompts |
| 临时资产 | 已实现独立目录、UUID、TTL、清理和 `/api/assets/temporary/:id` |
| 自定义 verify/refresh | 已实现 `auth_group_verify` / `auth_group_refresh` 后台事件入口 |
| 执行名额 | sourceService 统一 2 个正式运行，调度器复用同一入口 |
| 审计日志 | 未实现独立审计表；依赖运行/修复/对话记录 |
| items_search / assets list/delete / packs / adapter delete | 仍后置，未注册假工具 |
| 真实客户端/第三方站点验收 | 需要按 §18 补充记录，不把契约测试当作全站兼容证明 |

这些差距必须继续收敛后，文档中的“已设计”才能全部变成“已可用”。


## 21. 实施落点与完成顺序

以下是依赖顺序，不是缩小第一版交付范围。每项完成时同步公共 schema、HTTP、MCP、Web 和测试；不等到最后再做协议互通。

| 落点 | 实现责任 |
|---|---|
| apps/server/src/services/ | sourceService、执行名额与共享锁；由 bootstrap 组装，避免 HTTP 路由承载自动修复/验证 |
| apps/server/src/auth/ | AuthService、binding policy、事件分发、内存 session、callback/OAuth/refresh 协议机制与凭据事务；没有站点 provider 代码 |
| packages/collector-sdk 的 auth contracts/guest/host | 动态 AuthHandler/事件/输出/计算模块契约；复用 runtime/BrowserRuntime/HTTP，提供纯计算与受控页面执行、标准 OAuth/回调，普通编排只用秘密引用 |
| apps/server/src/mcp/ | 官方 v2 server/node 接入、Token 认证、工具与 resources/prompts 适配；所有 handler 调共享服务 |
| apps/server/src/persistence/ | 客户端 Token hash、repair 终态扩展、对话消息；组凭据写入接受同一数据库事务 |
| apps/server/src/http/ | 业务路由薄适配；增加登录 submit、repairs_get、conversations、临时资产、客户端管理 |
| apps/web/src/ | 组合 text/image/code/link/fields/actions 渲染、同 session fallback 页面、查询修复结果、脱敏内部对话；不出现站点或 method 分支 |
| skills/operator/、roles/ | 第一版 operator 内容与角色；没有 shell/仓库依赖；bootstrap 和 resources 同源 |
| skills/developer/ | 开发规范真实内容；与其他客户端入口（`.agents/skills` 等）通过 `npm run skills:sync` 生成，不提交链接或副本 |

### 数据结构变更

- schema.sql 仍是唯一 SQL 定义，不增加迁移框架。本轮只改文档；正式实现时同步实际开发数据库并验证既有来源/凭据保留。
- 新增 mcp_clients（hash、撤销信息）与短期配对码消费记录，配对码只能通过管理接口获得；代码过期清理。
- 扩展 source_repairs 的 started_at/finished_at/committed/source_updated_at/run_id/conversation_id；现有历史记录补默认值时不能伪造已保存，committed 历史未知使用 NULL，started_at/finished_at 无证据时也使用 NULL，保留原 created_at；API 用 null 说明未知，不强行转换 false 或伪造时间。新记录必须明确 true/false 和实际时间。
- 新增 agent_conversations/agent_messages；消息 sequence 在 conversation 内唯一，tool_call_id 索引用于关联。启动将运行中对话设 interrupted，不恢复 Agent Loop。
- 登录/Browser session、来源锁、运行中 repair 保持内存；不建 job、operation、宿主 provider 或凭据版本历史；新增 login_drivers/auth_bindings 承载动态代码和安装数据。
- 新增 source_credential_metadata 与 auth_application_secrets：记录当前加密 OAuth/自定义刷新配方、有效期/验证信息和宿主应用凭据。无历史版本，secret 值仍由统一加密存储管理。
- 认证组由 auth_bindings 提供，来源 config.auth 只引用 group；新增 login_drivers，复用编译/存储基础函数。升级现有配置时保留 sourceId/条目/secret，站点流程迁移为 DB 动态模块。OAuth/自定义刷新配方只保留当前加密元数据，不存会话秘密历史。

### 实施顺序

1. 固定官方 v2 SDK 和客户端兼容组合；最小 MCP 服务验证 tools/list/call、structuredContent/error 和认证。确认协议版本后再扩充工具。
2. 提取共享 service 与宿主锁，调整 HTTP/Web 更新为 patch，统一调度/手动运行/自动修复的执行链。保留来源业务能力与旧数据。
3. 按能力规范建立 Zod 类型、错误字典和所有第一版 Core handler；完善 repairId 查询和对话脱敏读取。
4. 实现 auth SDK、独立计算/页面执行、动态编排及计算模块编译，login_drivers/auth_bindings 管理、敏感引用和组凭据事务；用普通 DB 模块实现雪球与通用导入示例，禁止新增宿主站点分支。
5. 实现组合交互、MCP image/resources、fallback 页面、callback/state/PKCE、设备码与 refresh；七类流程及组合使用同一 SDK 通过测试，真实客户端走完整路径。
6. 实现 Browser MCP allowlist、显式 session、期限与资源回收；先验证上游在 Obscura 的 context/Cookie/snapshot/ref/network 兼容性，能力不支持时诚实报告。
7. 整理 operator/developer Skills 目录和 Docker 打包路径，发布前逐项核对 §19 覆盖矩阵和 §18 验收。

### 实现时不能省略的检查

- npm run check / npm test / npm run build；改前端运行 npm run test:web，改 Docker 运行 compose 配置检查。
- 从实际 schema 自动导出工具 schema；检查每个注册工具有描述、effect、annotations、输出类型和错误字典；拒绝目录中已后置的空实现。
- 上述命令通过不等于真实认证成功、客户端能显示 QR 或 SSRF 隔离已审计；真实行为另留验收记录。
- 内部草案和当前实现状态分开。README/development 不能把“已设计”写成“已可用”；实现完成后更新 §20 差距并记录实测 SDK/客户端版本。
