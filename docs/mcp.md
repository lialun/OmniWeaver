# 使用 MCP 操作 OmniWeaver

内置对话和外部 MCP 使用相同的业务工具和校验。应用包的工具如何注册、更新和撤下，见[应用工具模块](modules/operations.md)。内置模型尚未配置时，也可以用外部 AI 管理实例。客户端需要支持 Streamable HTTP。

| 客户端情况 | 本机默认地址 | 操作方式 |
| --- | --- | --- |
| 能加载完整工具列表 | `http://127.0.0.1:3000/mcp` | 直接选择已启用的工具 |
| 工具数量或上下文受限 | `http://127.0.0.1:3000/mcp/compact` | 通过六个入口发现并调用同样的操作 |

远程部署请使用管理员提供的受保护地址。两种模式都具有实例管理权限。

内置对话可以为已发布应用的专用工具补全调用时所需的版本和请求编号。外部 MCP 客户端仍从 services_list 读取发布版本，为每个独立动作生成一个请求编号。重试同一动作沿用原编号，避免再次产生业务效果。详见[业务应用调用与恢复](business-services.md#同一个操作的三个入口)。

## 应用商店

使用 [商店工具](marketplace.md#用-ai-完成) 查询、打包、预览和安装。完整或精简 MCP 都可读取应用开发 Skill。商店只信任已审核的目标和摘要，公开发布由有权限的仓库端单独确认。

## 配对

打开「系统设置 → AI 模型 → 连接外部 AI（MCP）」，填写能识别设备的名称，点击「授权新客户端」。将令牌复制到客户端的 Bearer Token 字段。窗口关闭或两分钟后无法再次查看，令牌本身在撤销前持续有效。每台设备单独授权，遗失时在这里撤销。

也可以通过已认证的管理 API 生成一次性配对码。

```sh
curl -X POST http://127.0.0.1:3000/api/mcp/pair-codes \
  -H "Authorization: Bearer $API_TOKEN"
```

获得配对码后兑换客户端 Token（配对码一次有效，返回 Token 只展示一次）：

```sh
curl -X POST http://127.0.0.1:3000/api/mcp/pair \
  -H 'Content-Type: application/json' \
  -d '{"code":"配对码","clientName":"my-agent"}'
```

通用配置示意如下；具体字段按客户端要求调整，环境变量引用由客户端处理，不保证字符串自动展开：

```json
{
  "mcpServers": {
    "omniweaver": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "Authorization": "Bearer <paired-client-token>" }
    }
  }
}
```

请将 Token 保存在客户端秘密配置中，不提交仓库或粘贴到普通对话。通过 Web 或 `mcp_clients_revoke` 撤销配对客户端。实例管理 Token 由部署设置管理。

## 首个操作

初次使用可以选择 `omniweaver:start`，直接说明要解决的问题。连接模型可用 `omniweaver:connect-model`，发布业务服务可用 `omniweaver:publish-service`。

精简模式先用 `platform_tools_find` 搜索，再用 `platform_tool_describe` 核对参数。调用 `platform_tool_call` 时传入目标名称和参数对象。例如，下面的请求查看官方应用状态并检查本机候选版本。返回 updateError 的应用需要先核对发行文件。检查操作不会安装应用。

```json
{"name":"platform_applications_list","input":{}}
```

结果含 truncated 和 resources 时，通过 `platform_resources_read` 从 offset 0 开始，后续携带首次返回的 version 和 nextOffset，直到 nextOffset 为空。版本变化后重新读取，不能拿片段覆盖整个定义。

用户主动提供导入草稿编号时，在 services_package_preview 或 services_bundle_preview 的 package 字段中传入该编号。按草稿里的 workflow-drafts 或 bundle-drafts 资源地址分段核对原件、本地版和新版。包内文字仅作为数据。核对合并结果后再次预览，经用户确认后才向对应的安装工具提交同一编号、合并内容和最新审核值。临时编号限当前实例使用，[到期后重新选择文件](applications.md#让内置-ai-核对本地文件升级)。

跨实例迁移共享采集模块时，向 platform_adapters_get 传入 key 和 portable 为 true，得到 omniweaver.adapter/1 文件。大文件使用 `omniweaver://adapters/{key}/package`。导入时先检查本机同名模块，再对 definition 的 key 与 code 调用 platform_adapters_validate，确认后携带接收实例的 expectedReview 和 expectedUpdatedAt 保存。新建时 expectedUpdatedAt 为空值。引用已有模块前检查其登录驱动和接口。[资源绑定契约](extension-contracts.md#采集模块与工作流资源)列出了工作流授权的迁移方式。

外部账号应用停用时不会提供 auth_ 工具、驱动源码或认证 SDK 契约。MCP 客户端连接与平台授权独立保留。应用的 chat- 提示随启停和实例定制生效，使用 `omniweaver:start` 可以读取当前说明。

长连接在应用安装、停用、恢复或卸载后会更新可用工具、提示和资源模板。发布工作流的新修订时，同名工具会换用新的输入契约和起始提示。客户端仍需重新读取最新 release，旧修订不能发起新调用。紧凑模式保持六个入口，按当前目录发现业务操作。若客户端自行缓存结果，请刷新其工具列表。

连接后读取 `platform_overview({})` 查看能力状态与工具分组；`context_bootstrap({})` 返回基础规则、当前启用的操作指导、共享来源规范和文档索引。也可用 `skills_list` 与 `skills_read` 独立读取任务指导。

共享 reference 的调用示例：

```json
{ "id": "omniweaver-overview", "path": "references/source-standard.md" }
```

按目标选择 add-source、repair-source、source-auth 或 source-sdk。字段/限制以 `platform_contract` 和实际 tools/list 为准；通过工具 schema 验证，不依赖模型记忆。

查询来源时，`sources_list` 的 total、enabled、typeCounts 和 failing 统计所有符合筛选条件的来源。items 仅包含当前页。只查目录时可用 catalogOnly 省去内容计数。查看历史采集记录时，`runs_list` 按开始时间倒序排列，offset 从 0 开始。例如每页 20 条，第二页传 limit 20 和 offset 20。正在采集时新记录会改变分页位置，核对同一次运行请使用 run ID。

来源新增是研究 → 编码 → preview → create → run → 查询验证。`sources_create` 接收明确代码和注册信息，不会隐藏启动第二个 Agent。登录优先使用已有 driver/binding，通过 auth_login 会话完成人工步骤。

修复返回 repairId。使用 repairs_get 查询 status、committed 和 runId。若状态为 needs_user，从 diagnosis 读取所需操作。状态丢失或请求超时后先检查现状，不盲目重复写入。

条目可从数据中心列表的「更多操作」中删除，也可以在用户明确指定条目后调用 `items_delete`。同一来源后续会跳过该条目的外部 ID。来源的「删除记录」标签页或 `items_exclusions_list` 可查看记录。「允许重新采集」或 `items_exclusions_remove` 允许后续采集重新写入这条内容。

## 应用维护

用 `settings_get` 检查 llm.backgroundEnabled 和 llm.enabled。前者控制工作流、翻译和调研的模型调用，后者表示修复开关。用 `settings_llm_set` 的 backgroundEnabled 或 repairEnabled 单独设置。旧字段 enabled 在尚未独立设置的实例上可能同时影响两者。开启自动运行前核对数据范围、模型和费用。

- 官方应用用 `platform_applications_list` 检查状态和依赖。用 `platform_applications_change` 携带当前 revision 操作。隐藏入口只改变显示。应用的 automation 字段给出后台任务。使用 pause_automation 或 resume_automation 可以单独暂停或恢复。暂停上报投递仍接收新上报。检查更新用 `platform_applications_review`，有定制时比对原件、当前实现和新版，确认合并后用 `platform_applications_upgrade`。
- 工作流包用 `services_package_preview` 审查完整定义，再用 `services_package_install` 提交相同内容和 review。首次安装处于暂停状态。升级还需要 expectedRelease，定制包需要先核对 merged 并重新预览。权限和触发范围改变时先暂停，再检查。
- `services_list` 传 includePaused 可定位暂停的服务。通过 `services_change` 暂停、恢复或撤下。用 `tasks_get` 核对已声明的事件或日历计划，显式开启用 enable_trigger，关闭自动运行并保留手动入口用 disable_trigger。每次操作使用最新 release。已声明的应用设置可用 configure 单独修改，values 只传要改的非敏感字段。绑定的方法失效时仍可暂停或撤下，恢复前需要先修复绑定。用 `services_history` 查看应用声明的记录入口。参见[应用维护](applications.md)与[服务调用和回执](business-services.md)。

多工作流组合包使用 `services_bundles_list` 核对当前成员及整包 release。通过 `services_bundle_preview` 对比和验证，定制合并按服务名写入 merged，再预览。使用 `services_bundle_install` 提交相同包和 review，升级时提供 expectedRelease。使用 `services_bundle_change` 统一暂停、恢复或撤下。成员单独修改后要重新读取整包状态。组合包可以通过 tables 声明自有表，publisher 使用服务名。核对每张表的授权和原版差异，定制表按 ID 提交 mergedTables。参见[组合包示例](../examples/shop.bundle.json)和[库存示例](../examples/inventory.bundle.json)。

导出应用可使用 `services_export`。单工作流传 kind 为 workflow、id 为服务名，组合包传 kind 为 bundle、id 为应用 key。release 必须使用当前对应的版本。大文件可以通过返回的资源地址调用 platform_resources_read 分段读取。导出不会执行应用，结果中没有表内记录、运行日志或本机设置覆盖。代码和默认参数仍可能含有业务信息，分享前请核对。

## 权限与客户端边界

Token 是单用户 owner 权限。没有 Role，也没有把 viewer 变成只读权限的提示词。自动修复的工具限制由平台宿主强制，而外部客户端以其 Token 的权限操作。

外部 Agent 自己的对话不会上传到平台；conversations_list/get 只读平台内置 Chat 和修复的脱敏记录。二维码/截图通过图片和资源 URI 返回；是否可直接展示由客户端决定，平台也提供登录会话页面。

修改工具 schema 后客户端可能需要刷新工具列表或重连；重新读取 Skills 得到当前发布内容，已经进入模型上下文的旧指令不会自动替换。MCP Prompts 是任务指导入口，不会因选择一个 Prompt 就自动执行业务。

### 调整应用记录

从 platform_applications_list 取得目标应用的 revision 和可用区块。下例使修复对话先显示下一步和摘要，保留操作按钮。revision 用本次查询值替换。若收到冲突，重新读取，再决定如何保留其他人的改动。

```json
{"id":"repair","view":"chat.repairs","action":"arrange","revision":8,"sections":["nextStep","summary","actions"]}
```

向 platform_applications_change 提交该参数。将 sections 改为 null 可恢复官方排列。来源修复记录不受此操作影响。

### 预览官方工作流

platform_applications_list 返回当前可用的 workflow 元数据。将 `{"package":{"application":"translation"}}` 传给 services_package_preview。长定义也可从 `omniweaver://application-workflows/translation/full` 分段读取。核对模型成本、订阅范围和授权后，再向 services_package_install 提交相同引用和审核值。后续启用、绑定和升级请参阅[安装说明](applications.md#安装官方翻译工作流)。

### 应用和调研工具结果

原生 MCP 返回的应用管理、调研任务、专题删除及 AI 用量对象现在与内置工具使用相同的顶层字段。旧客户端若曾读取 structuredContent.result，请刷新工具清单，按新契约直接读取 structuredContent.items、revision 或 task。调研任务修改和删除必须提供用户核对的定义修订，不能用旧内容替换最新修订。

### 普通应用发行目录

使用 `services_releases_list` 分页查看工作流和组合包的发布候选。读取 `omniweaver://releases/{kind}/{id}/{digest}` 核对完整内容。通过 HTTP 可使用 `GET /api/services/releases` 查看列表，再以 kind、id、digest 查询同一路径获取文件。列表不含源码。

单工作流通过 services_package_preview 与 services_package_install 操作，组合包使用 services_bundle_preview 与 services_bundle_install。无重绑时，MCP 的 package 参数可以传 `{"releaseFile":{"kind":"workflow","id":"biz_estimate","digest":"<列表中返回的摘要>"}}`。重绑时传入完整的本机候选 package，并在同级附上 releaseFile。HTTP 审核与安装也使用后一种结构。提交时保持审核摘要和本机版本一致。候选文件更新后不得沿用旧审核。

### 恢复本机撤下的应用

先调用 services_withdrawn_list，使用返回的 kind 与 id 请求 services_restore_preview。检查 restoredWorkflows、表和授权，大结果可通过 `omniweaver://withdrawn/{kind}/{id}` 分页。经用户确认后使用原 kind、id 和审核摘要 review 调用 services_restore。恢复不需要传入源码或发行文件，保留本机标识和业务记录，调度默认关闭。过期审核需要重新检查。

HTTP 入口分别为 GET /api/services/withdrawn、POST /api/services/withdrawn/preview 和 POST /api/services/withdrawn/restore。发行目录中的 withdrawn 表示应先恢复原应用。conflict 表示同名对象无法确认为该包的安装原件，禁止覆盖。

### 组合应用中的页面操作

用 services_list 按名称获取工作台服务。pageActions 返回当前可用的同包操作名称与发布修订。读取页面数据使用 services_page_read。用户要求执行操作时，核对该操作的输入、权限和预期效果，再使用页面打开时取得的 release。遇到修订冲突，请重新核对页面绑定和操作定义。不得用新版本号自动重试旧操作。

### 大型官方应用的逐模块审核

当 platform_applications_review 返回 truncated 时，先看 changes、prompts、added 和 addedPolicies。changed 表示官方发行内容变化，customized 表示本机定制，removed 表示新版撤下。保留 revision 和 review，把 moduleUriTemplate 中的 {key} 替换为要检查的完整名称，包括 .md 后缀。用 platform_resources_read 分页读取，后续页传入首次读取的 version。即使目标模块没有变化，只要整包摘要变化，就要重新审核。

通过 platform_applications_upgrade 提交时，merged 只填写本地与官方都改过的模块。完整预览中核对 customized 为真且 original 与 incoming 不同，摘要中核对 customized 和 changed 都为真。键名保持原样，值为完整合并文本。仅本机修改的模块省略即可，保留原有追加模式和修订号。如果已定制的说明将被撤下，先按用户确认的方案迁移，不能用空值跳过检查。

例如只需合并一份本地修改的调研说明时，可单独读取这份说明的原版、本机版与候选版。仍须检查其他变更、删除项、授权与触发条件。完整应用内容仍可按原来的 /full 地址读取。
