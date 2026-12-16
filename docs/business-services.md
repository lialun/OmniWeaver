# 让 AI 创建自己的业务应用

以报价为例，可以在内置对话或已配对的外部 AI 里直接提出下面的要求。

> 做一个报价小工具。单价 3 元，只接受正整数件数，算出总价，先不下单。请用 4 件和 0 件分别验证。测试通过后，给工作台增加一个报价页面，也让外部 AI 能调用它。保留已有工具。

验收时确认 4 件得到 12 元，0 件被拒绝，工作台和 MCP 调用同一个版本。改变单价后先验证新版本，再更新页面指向。不要用真实订单测试写入。下面的例子只做计算，不连接第三方系统。

## 先查应用库再开发

例如，用户希望每天汇总已付款订单。先查是否已经有订单采集、付款筛选、销售汇总和报表展示。若已有工作流把已付款订单写进表，直接复用该表。已有汇总结果时只补展示，缺汇总时只补计算。不要重复采集，也不要为测试触发真实下单。

| 要确认的事情 | 可查的入口 |
| --- | --- |
| 实例装了什么、什么被停用 | `platform_applications_list` |
| 用户或第三方发布了哪些服务，哪些暂时不可用 | `services_list({includePaused:true})`、`services_bundles_list` |
| 现成工具能做什么、输入和输出是什么 | `platform_tools_find`、`platform_tool_describe`、按准确名称查询 `services_list` |
| 是否已有未发布的流程、可复用的数据及订阅 | `tasks_list`、`tasks_get`、`tables_list`、`tables_get` |
| 是否已有可安装或可恢复的应用 | `services_releases_list`、`services_withdrawn_list` |

用业务词和同义词查询，遇到分页继续查。发行目录只覆盖管理员提供的包。无权限、查询失败或只看了第一页，都不能说明平台没有相应能力。发现已有服务后先核对数据含义、权限和实际效果。工作流内用 dependsOn 串联步骤，跨工作流用发布表和 onTable 订阅。先通过 tasks_contract 核对可用工具。AI 能调用的操作不一定已授权给运行中的工作流。

更新前让旧调用方用原来的输入读取新版结果，验证向后兼容。还要检查新调用方遇到旧实现时会怎样处理不支持的字段。只有业务含义、授权与结果都不变时才能降级。即使是新增可选输出字段，也要测试严格校验的旧读者。无法兼容时保留原入口，发布独立操作或适配器，逐个迁移调用方。发行版本用于提示更新，具体能否替换取决于契约和验证结果。

## 操作过程

1. 在「AI 对话 → 工作流与数据 → 创建业务应用」里填写例子。也可以直接用 `services_list` 查看实例已有服务。已存在相似操作时先核对其用途、授权和实际效果。外部客户端也可以使用 `omniweaver:publish-service` 引导。
2. 用 `tasks_contract`、`tasks_validate` 和 `tasks_save` 创建工作流草稿，暂不填写 service。用 `tasks_run` 提交示例，通过 `task_runs_get` 查看结果。手动试跑也可能产生真实写入。
3. 在完整定义里增加 service，使用当前 taskId 和 revision 保存。工具名以 biz_ 开头，实例内唯一。工作流的 enabled 只控制自动调度，发布后的服务可以独立调用。
4. 用 `services_list` 指定名称读取当前 release、输入输出结构、所属任务和 HTTP 路径。用新服务重复验收。发布不会自动执行工作流。
5. 独立表单使用 service.target 为 workspace。需要专题时，在 `topics_save` 中关联工作流、页面和需要展示的表。专题名称就是工作台导航入口。已有专题先读取再修改，保留其它绑定。

这是报价工具发布后的完整定义示例。编辑已有工作流时，必须传入读取到的当前版本。

```json
{
  "name": "报价计算",
  "inputSchema": {
    "type": "object",
    "properties": {"units": {"type": "integer", "title": "件数", "minimum": 1}},
    "required": ["units"],
    "additionalProperties": false
  },
  "service": {
    "name": "biz_estimate",
    "keywords": ["快速报价", "一键估价"],
    "description": "每件 3 元，计算总价。不会创建订单。",
    "outputNode": "quote",
    "starter": "请先确认购买件数，再计算报价。"
  },
  "nodes": [{
    "id": "quote",
    "name": "计算总价",
    "code": "import type {TaskContext} from '@omniweaver/task'; export default (ctx:TaskContext)=>({total:(ctx.input as {units:number}).units * 3})",
    "outputSchema": {
      "type": "object",
      "properties": {"total": {"type": "integer", "title": "总价（元）"}},
      "required": ["total"]
    }
  }]
}
```

在 service.keywords 中写入用户常说的词。service.starter 提供引导，工作台会在「工作流与数据」中显示对应的入口。外部客户端通过 `omniweaver:business-app` 读取应用开发技能，或使用 `omniweaver:publish-service` 查看带示例的具体流程。支持按需查询的客户端可以通过 `GET /api/services?starters=1&offset=0&limit=12` 读取引导列表，按 nextOffset 翻页。

## 应用设置

工作流可以声明 appSettings。每个选项提供唯一的 key、便于理解的 title 和字符串、数字或布尔类型的 defaultValue。例如门店示例使用 `{"key":"descending","title":"销量从高到低排列","defaultValue":true}`。代码通过 ctx.settings.descending 读取当前值。表单输入、模型配置和权限声明保持独立。

在 `services_list` 中查看 configurable，再用 `tasks_get` 核对设置。通过 `services_change` 提交 name、release、action 为 configure 和需要修改的 values。单个值设为 null 时恢复默认。更新会生成新修订，引用固定版本的页面需要重新核对。应用包不得携带实例选择。升级保留同名同类型的用户设置，遇到删除或改类型时先核对用户选择。设置会进入运行快照，不适合存放凭据。

## 独立分析结果

没有安装专题应用时，也能在工作流的 service 中设置独立的结果摘要。下例将已声明的总件数绑定到一张摘要卡。

```json
{
  "html": "<p>本次合计 <strong data-field=\"total\"></strong> 件</p>",
  "css": "strong { font-size: 2rem }"
}
```

将这段对象放到 service.resultPage 中。平台只把结果节点 outputSchema.properties 声明的顶层标量作为文字填入 data-field。用户输入、工具权限和其他数据不会传给页面。摘要使用隔离框架，禁止脚本、表单和外部请求。系统保留原始结果展示，旧版本回执不会套用新版摘要。


结果可以是汇总值和多行明细。在结果节点的 outputSchema 中用数组的 items.properties 声明各列，title 指定用户看到的列名。工作台直接展示查询结果，翻页不会再次执行工作流。表格支持最多 24 个声明列，超出时保留 JSON 显示。参见[可直接导入的示例](../examples/shop-summary.application.json)。

## 工作台页面

在 page.html 中使用 `<button data-topic-service="biz_estimate">计算报价</button>`。page.actions 是数组，每个对象包含 name 和 release，取值来自刚读到的服务。页面的 HTML 和 CSS 由用户定义，可组合按钮、说明、表格和已有数据视图。工作台在页面外生成表单，展示服务标题和说明，点击确认后才提交。标记本身不能运行脚本、传入隐藏值或取得凭据。接口返回的数据按纯文本展示。

表单根据输入属性的 title、description、type、enum、required 等生成控件，适合字符串、数字、布尔值和选项。嵌套结构需要填写 JSON。面向普通用户时，请让 AI 暴露几个简单字段，在工作流内构造复杂对象。结果节点应当是有输出约束的普通节点。多分支或逐项处理之后可以增加一个汇总节点。需要长期展示的数据由工作流显式写入已授权的表。

## 同一个操作的三个入口

| 使用场景 | 调用与恢复方式 |
| --- | --- |
| 内置对话 | 直接说明目标，AI 通过服务名发现并调用。支持 `services_call` 和 `services_result` |
| 外部 MCP | 完整客户端刷新工具列表后调用 biz_estimate。精简客户端通过 platform_tool_call 分派。starter 会发布同名的 `omniweaver:biz_estimate` 引导 |
| 已认证的管理 API | `GET /api/services/biz_estimate` 取回当前定义，`POST /api/services/biz_estimate` 执行。通过 `GET /api/services/biz_estimate/requests/{requestId}?taskId={taskId}` 查询 |

API 使用现有管理授权。不要把平台管理令牌提供给第三方。接收第三方主动上报请使用专用上报入口。

在内置对话中，可以直接说「用报价计算应用试算 7 件」。当前消息只命中一个已发布应用的标题或工具名时，常规上下文会直接提供该工具。标题重名时先查询和核对。提供工具不会自动执行。内置对话调用专用工具时，可以只传业务输入。平台使用展示工具时的发布版本和已保存的用户消息编号。同一条消息对同一工作流默认对应一次操作。明确要求多次独立执行时，需要区分不同动作的请求编号。版本或输入冲突时先查回执并重新确认。

MCP 和 HTTP 每次调用传入 release、requestId 和 input。release 是服务返回的准确版本，requestId 是为这次业务动作生成的 UUID，input 在此例中为 `{"units":4}`。可选 waitMs 表示提交后等待结果的时间，默认 3000 毫秒，最大 10000 毫秒。返回 running 时请继续查询，HTTP 对应 202。业务失败也会返回回执，请检查 status、errorCode 和 itemFailures。输出字段 output 只来自指定节点，完整执行过程使用 task_runs_get 读取。

同一工作流、版本、请求编号和输入重复提交只对应一个已受理运行。连接断开时先查询结果。同一浏览器标签页中，同名服务在原工作流上升级，仍会优先查询尚未确认的旧请求。不要为同一动作生成新的编号。若需重试，沿用原编号。执行器或外部系统故障可能留下部分外部效果，写入外部服务时仍要使用其自身的幂等机制。

## 修改和撤下

每次保存工作流都会形成新版本。旧页面会提示版本变化。检查新版本后再更新页面绑定。保留上一版完整定义，或从可用的运行快照中取回已验证定义，检查当前授权、依赖及数据约束后按当前 revision 保存。省略 service 并保存完整定义会撤下接口。撤下保留既有运行及其回执，不会自动取消执行，删除工作流则会移除历史数据。工作流没有通用的无限版本存档。

## 业务助手和事件

- 模型助手使用 modelCall。通过 skills 数组引用已审核的 instance-* 方法，每项包含 id 和 revision。变更绑定的方法后，需要核对新内容并更新工作流。单次已启动的执行继续使用原方法。工具范围由节点 grants、tools 和 useTools 控制。技能说明不会扩大授权。
- 自定义事件采用现有逻辑表。生产者将事件按唯一键写入，消费者用 onTable.where 在提交的变更快照上筛选，再用 select 提取所需字段。例如 `{"kind":"order.paid","data":{"approved":true}}`。新建或变更订阅范围从当前进度开始。先检查积压，避免遗漏原范围的待处理事件。更改筛选或字段投影后，旧失败快照不能直接重试。
- 修改场景指令时用 settings_prompt_read 对照出厂版和生效内容。settings_guidance_change 支持追加与整段替换，出厂基础指令和宿主权限始终保留。自动修复的触发时机、调研候选的选择与排序可分别通过 settings_policy_get、settings_policy_preview 和 settings_policy_change 调整。先用合成事实验证正反例，再按内容哈希和版本保存。自定义决策在隔离执行器中运行，不获得网络、数据库或凭据。可回滚或恢复默认实现。

## 调整平台提供的功能

在内置对话或已配对的外部 AI 中说明希望改变的行为和例外。把影响范围说清楚，避免只想调整一个来源却改变整个平台。

| 可以直接对 AI 说 | 对应的实例能力 | 验收依据 |
| --- | --- | --- |
| 把采购核对流程加入你创建业务应用时使用的方法。只在当前实例生效。 | 官方操作方法覆盖 | 通过 settings_method_read 核对出厂版和生效版，再通过 skills_read 读回实际内容 |
| 这个调研任务只验证已找到的候选，先别继续搜索。 | research-flow 根据 taskId 选择 verify。需要恢复搜索时换回原版 | research_runs_get 查看 details.flow.started，再查看每个候选的验证结果 |
| 这个来源发生解析错误时先查看线索，不要自动发布修改。 | repair-flow 根据 sourceId 和失败码处理候选，返回 hold | repairs_get 检查 report.flow、committed 和正式运行证据 |
| 把工作流入口改成按名称查找的任务列表，保留完整管理按钮。 | topics_page_template 生成可编辑页面。topics_save 保存绑定 | 从侧栏进入并搜索一个已知工作流，再通过完整管理或原生地址返回 |

### 内置方法和流程的版本

- `settings_guidance_get` 的 methods 列出可编辑方法 ID 及所属文件。用 `settings_method_read` 查看正文。用 `settings_guidance_change` 追加或替换 Markdown 正文。保留出厂技能名、元数据和基础规则。删除覆盖恢复出厂内容，已有覆盖可回滚一版。
- `settings_policy_get` 支持 repair、research、repair-flow、research-flow。前两者决定自动修复时机与待验证候选顺序，后两者决定阶段如何组合以及何时继续。返回的 declarations 提供框架维护的 Input 和 Decision 类型。流程返回 samples。每份样例单独调用 settings_policy_preview，检查实际决策。发布时按版本和哈希校验，并自动试跑出厂样例。线上运行仍会检查当次决策。规则仅能读取传入的事实，不能从宿主读取密钥或直接写库。
- 调研流程可以先验证再探索，先探索再验证，仅探索，仅验证，或在探索前后各验证一次。可调整新候选是否立即验证、首轮验证时间占比、探索时间占比、追加探索条件和合格对象的编写顺序。tableSampleRows、sourceSamples 与 itemsPerSource 控制初始自动取样。只发现模式始终禁止自动接入。减少自动接入时，需要同时核对阶段列表、verifyOnReady 和候选编写顺序。
- 修复流程可以调整已允许的网络检查顺序、是否读取历史与经验、调查工具子集、是否开展模型调查、候选暂缓和验证失败后的再次提案。recentItems、recentRuns 和 siteLessons 控制初始样本，proposals 可限制提案次数。选用代理试跑可能导致通过验证的线路配置被保存。设置 proxyPreview 为 hold 后，成功预览的代理线路也会等待人工确认。源码变更后的必要复查、凭据检查、强制验证、执行时限及提交权限由宿主保障。
- 通过 settings_policy_change 的 rollback 可以换回前一版本，reset 恢复出厂行为。切换不撤销已经提交的外部操作。若仅希望改动一个流程，保留其它输入的原有决策。

### 让管理页可替换

`topics_page_template` 的 section 可选 sources、tasks、research。第一次先去掉返回页面的 entry 字段作为独立专题试用，确认后再保存 entry。每个入口只能有一个生效页面。移除 entry 可以恢复原有导航，专题内容仍保留。侧栏绑定变化后刷新工作台即可看到。

页面中的 data-workspace-list 按 section 读取有限的目录信息。支持名称搜索、翻页、刷新及单项详情入口。数据字段为 id、name、enabled、status、startedAt 和 updatedAt。支持的操作来自宿主绑定，页面无权执行任意脚本。目录接口 `GET /api/topics/directory?section=tasks&limit=20&offset=0` 也可通过 topics_directory 调用。可编辑页面失效时，直接访问工作台的 `/#sources`、`/#tasks` 或 `/#research`。授权交互、密钥管理和原生恢复界面保持可用。

## 将操作放到每个数据源

在工作流的 `service` 中声明 `"target":"source"`，在工作流 `inputSchema.properties` 中声明字符串 `sourceId`，并将它列入 `required`。发布后重新打开数据源详情，按钮使用该工作流的名称。点击后显示来源名称和其他参数，确认才执行。用户不必抄写数据源编号。

这个字段只标明上下文。读取数据仍需要工作流已有的工具权限。普通 API 和 AI 调用仍须显式提供 sourceId。宿主检查发布版本，每个来源分别保留未确认请求的编号，避免切换来源时误用另一条回执。去掉 target 后重新发布可撤下按钮，其他调用入口保留。

## 独立工作台应用

若只需一份输入表单与可核对的结果，在工作流的 service 中指定 `"target":"workspace"`。发布后从工作台的「我的应用」打开。无需创建专题、数据源或自定义 HTML。未声明 target 的已有业务服务仍可通过原有接口调用。

从「平台 → 应用 → 已安装 → 自建应用」暂停、恢复或撤下发布。暂停后不接受新的工作流执行，已经开始的执行继续完成。恢复沿用原有自动调度配置。撤下会移除发布并关闭调度，保留工作流、结果和历史。操作会产生新的修订，旧页面如固定了旧版按钮需要重新核对。只关闭工作流自动触发时，手动服务入口仍然可用。

Chat 和 MCP 使用 `services_list({includePaused:true})` 读取当前 release，随后调用 `services_change({name,release,action})`，action 可选 pause、resume、withdraw。HTTP 对应 `GET /api/services?includePaused=1` 和 `POST /api/services`。提交后重新读取，无权通过修改请求版本跳过冲突。
