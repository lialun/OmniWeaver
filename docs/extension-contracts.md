# 应用扩展契约

本文面向应用作者和框架贡献者。第一次使用请从[安装门店工具](applications.md#一起交付多个工作流)开始。应用作者可以通过内置对话或已配对的 MCP 客户端完成发布。框架贡献者负责维护接口、隔离、权限和提交规则。

## 选择交付单位

| 你要交付的内容 | 使用的契约 | 何时拆开 |
| --- | --- | --- |
| 一次分析中的几个步骤 | [工作流节点与依赖](tasks.md) | 两步的输入、权限或验证方法需要分别说明时拆为节点 |
| 一个有固定入口的工具 | [独立工作流包](../examples/shop-summary.application.json) `omniweaver.workflow/1` | 同一触发条件和调用入口下，计算、校验与结果显示一起交付 |
| 共享发布周期的工作流与数据表 | [组合包](../examples/shop.bundle.json) `omniweaver.bundle/1` | 各自有不同的输入、触发器和授权，仍需一起发布、暂停和升级 |
| 框架随附的原生能力 | [官方清单](../apps/server/applications/) `omniweaver.application/1` | 贡献新的宿主操作前先验证现有工作流、动态适配器和展示契约是否足够 |

这些格式共享工作流或策略执行服务及其权限检查。官方清单只能声明框架已支持的原生能力。工作流文件导入器接受前两种工作流包，不能把任意目录中的原生代码装进宿主进程。

## 从一次业务调用看边界

以门店工具为例，报价和销量汇总各有一个服务名和运行入口。应用声明如何接收数据、由哪个步骤返回结果、有哪些用户设置。每个节点只获取它声明的权限。

1. 平台读取当前发布的输入契约和 release。工作台据此构建表单，内置对话和 MCP 依据同一契约调用。
2. 平台检查发布状态、修订和输入，记录请求编号，建立本次执行快照。连接中断后用原工作流标识和请求编号查询回执。
3. [工作流执行服务](../apps/server/src/tasks/service.ts)解析输入绑定，按节点授权调用受控能力，校验输出。两个工作流共享应用版本，不共享运行上下文或权限。
4. 发布服务只返回指定结果节点的业务输出。表格由宿主按字段声明分页。应用提供的结果页在隔离文档里展示选定标量，无权观察表单、读取凭据或发起额外调用。

## 对象、修订和版本

| 标识 | 用途 | 变更时的处理 |
| --- | --- | --- |
| 组合包 key | 在实例内识别同一个应用 | 换 key 是另一个应用，不能接管已有同名服务 |
| service.name | 公开调用入口 | 改名影响已发布的调用者。整包升级拒绝静默改名和删除成员 |
| taskId | 保存工作流与运行历史的关联 | 升级保留原标识。删除后同名重建不能冒充原对象 |
| version | 对比上游发行版 | 提交新包时使用更高的三段版本号。组合包成员使用一致的版本 |
| release | 核对调用或变更时看到的发布状态 | 修改任一成员后重新读取组合包。单服务操作使用该服务自己的 release |
| review | 确认安装内容与预览一致 | 预览后改了代码、合并结果或本地成员就重新预览。无需保存历次哈希 |

[整包操作](../apps/server/src/tasks/bundles.ts)在事务外完成候选编译。提交时按任务加锁，在同一 PostgreSQL 事务内核对成员、修订与绑定，写入工作流、表定义、当前包基线和成员关系。提交后一起刷新可调用服务。若第二个工作流提交失败，第一个工作流也不应留下新版本。数据库事务无法撤回已经发生的外部业务动作，因此预览不会启动工作流，第一次安装默认暂停。

## 表定义与运行数据

组合包的 tables 数组只声明逻辑表。可选的 publisher 指向同包 service.name。安装时根据成员关系绑定本地 taskId，并检查发布节点的工具和表授权。工作流与表的成员声明对应一个 release。编辑表名、字段或工作流会使旧审批失效。正常的业务行写入不改变 release。

[表预览](../apps/server/src/tasks/bundle-tables.ts)按表 ID 对照原始定义、本地定义和候选。已有定制时 mergedTables 必须给出用户核对后的完整结果。升级只接受兼容变更。事务内仍使用[原有表服务](../apps/server/src/tables/service.ts)检查版本、现有行和发布方身份。单独编辑组合应用成员或恢复运行时同样需要保留发布任务的写入工具与表权限，即使暂时没有订阅者。撤下应用不会删除业务记录，也不会将发布权限转给其他工作流。

## 官方应用的扩展范围

| 应用 | 应用可以决定 | 宿主继续保证 |
| --- | --- | --- |
| 外部账号 | 站点驱动、续期时机和刷新字段映射 | 目的地与账号范围、凭据隔离、回调验证、过期检查和原子轮换 |
| 采集 | 来源实现、共享协议、调度与来源配置 | 运行隔离、来源锁、内容提交和去重 |
| 上报 | 入口解析、过滤、投递开关和操作指导 | 请求鉴权、回执、积压上限和重复投递检查 |
| AI 修复 | 触发时机、检查顺序、证据范围、提案与后续处理 | 访问边界、独立验证、写入时的并发检查 |
| 内容翻译 | 翻译工作流、模型选择、处理方式 | 原文版本、语言、内容范围和写入归属 |
| 调研 | 验证与探索阶段、初始样本、候选选择、编写顺序 | 调研授权、预算、候选身份和真实采集验证 |
| 专题 | 关注目标、阅读视图、页面与关联动作 | 可访问字段、页面隔离和版本绑定 |

上述边界仍包括原生实现。新的编辑器控件、原生工具或受信任数据访问需要仓库修改。应用包可以声明自有表。外部连接、站点账户、表内记录和运行历史不随包迁移。跨实例部署前先核对绑定。

## 修改契约时的检查

- [策略类型](../apps/server/src/policies/contracts/)由框架维护。发行策略和用户替换代码都要经过真实编译器。运行时还需验证输入、阶段、允许的操作和返回范围。
- [应用目录](../apps/server/src/applications/catalog.ts)检查启用状态、依赖和可见性。隐藏入口不会撤销权限。暂停后台操作保留手动入口。停用应用要同时检查旧对话、已连接的 MCP 客户端和后台调度。
- [运行快照](../apps/server/src/applications/program.ts)在修复与调研开始时读取策略、技能正文和所需提示词。快照只服务本次运行，更新过程不等待模型返回。
- 修改公开工具时同步输入输出、操作指导、契约快照与普通用户示例。使用 [Git 发行检查](development.md#官方应用发布检查)验证内容变更对应版本提升。

核心回归位于[应用目录测试](../apps/server/tests/applications.test.ts)、[跨入口调用测试](../apps/server/tests/ai-channel-parity.test.ts)、[组合发布测试](../apps/server/tests/ai-business-services.test.ts)和[工作台测试](../apps/web/tests/tasks.spec.ts)。完整部署可运行 `node scripts/test-standard-stack.ts --functional --empty`，还应省略 `--empty` 复验默认安装。两者均使用隔离的测试实例。

修复应用的 sourceAction 声明来源按钮的标题和适用条件。显式 null 可撤掉按钮并保留修复历史、手动工具和触发器。未提供该字段的旧包仍按原来的 source.repair 视图显示按钮。

### 自动修复重试

[repair 接口](../apps/server/src/policies/contracts/repair.ts)在上次自动修复失败且仍处于同一重试周期时提供可选 retry。attempts 是当前周期内同类失败的已尝试次数，modelInterrupted 标明模型中断，elapsedMinutes 从上次尝试开始计算。false 表示暂缓，true 沿用旧规则的等待时间。仅有 retry 时可以返回 `{ retryAfterMinutes: N }` 指定等待总分钟数，范围为 60 至 43200 的整数。最近一次自动尝试属于其他失败码时，changedCodeMinutes 给出距该尝试的分钟数，允许用 changedCodeAfterMinutes 指定 60 至 43200 分钟的等待期。缺省沿用 360 分钟。失败从 A 变成 B 再回到 A 时，A 的重试等待与 B 的冷却期都要满足。发布前验证首次判定、普通失败、模型中断、失败码变化和两种等待重叠的样例。平台负责限制最大次数并检查实际经过的时间。

### 采集模块与工作流资源

独立共享模块以 `omniweaver.adapter/1` 携带 definition，复用平台适配器的校验、受影响来源核对及条件保存。platform_adapters_get 传入 portable 为 true 可获取文件。长内容可通过 `omniweaver://adapters/{key}/package` 分页读取。该格式不包含本机修订、消费者或账号配置。导入新模块时 expectedUpdatedAt 设为 null，expectedReview 来自接收实例本次校验。

工作流可选 resourceBindings.sources 和 resourceBindings.http。键为原始调用 UUID，值为本机 UUID。订阅、优先来源及每个节点的账号和浏览器授权填写本机 UUID。禁止无对应声明的目标、串联或多对一映射。执行时只转换浏览器打开和托管 HTTP 调用的结构化编号，仍需通过每个节点的授权。导出时反向转换声明。改变绑定需重新审核，已启用的应用先暂停再升级。

### 原生视图声明

views 声明本版需要的入口，宿主登记可用的位置及归属。新版可以在登记范围内增减，不能接管其他应用的入口。viewTitles 按入口标识提供 title 和 englishTitle。数据源修复按钮复用 sourceAction 的文字。实例改名通过 platform_applications_change 提交 rename、view、title 和目录修订，title 为 null 即恢复默认。安装状态行中的 view_titles 只保存本机覆盖，和隐藏选择一起参与目录修订检查。包暂时撤下入口时保留选择。前端只写入纯文本，不加载应用脚本。

### 调研核验后的启用条件

调研应用 1.7.0 的 research-flow 可在 plan 返回 reviewOrder，指定原文核验的文章抽样优先级。可用 textCharacters、publishedAt、managedResources，依次按正文字符数、发布时间或托管资源引用数从大到小比较，越靠前的字段优先。字段不能重复。空数组或省略沿用首条。发布时间缺失时排在有效时间之后，全部相同时保留输入顺序。核验使用已经读取的样本，保存顺序和数量不变。入库后优先按同一外部标识核对，缺少外部标识时按网址匹配。若样本不在入库结果中，则对实际入库内容再次按规则取样。结构化数据不进行文章原文核对。

调研应用 1.8.0 的 research 规则可以返回 VerificationPlan。数组中每项为候选 ID 或 `{id, holdAfterVerification: true}`。前者沿用原计划，后者在核验和入库后暂缓启用。遗漏的候选留待下次核验。重复、越界的 ID 及额外指令会被拒绝。旧版 Decision 类型继续表示字符串数组。规则不能启用原定暂停的来源，也不能改变已存在来源的调度。

research-flow 的 plan 可返回 holdAfterVerification。为 true 时保留验证和入库，但不自动启用。省略或为 false 时仍遵循候选自身的 enabled 和逐项暂缓决定。核验结果的 schedule 区分 enabled、held 和 paused。候选记录保留本次验证对应的来源修订。采集和提交前在来源锁内核对该修订，核验失败只允许撤销本次操作刚完成且其后无人修改的启用。

### 记录内容排列

采集应用 1.5.0 在 source.list 声明来源卡片信息。sourceType 表示类型，origin 只提供站点名或上报标记，interval 适用于轮询，itemCount 来自已授权的概览。没有布局声明的旧包保留类型与站点。界面不能通过该契约读取原始 URL 参数、配置或凭据。

发行清单的 layouts 按视图标识声明有序的区块列表。宿主限定每个位置允许显示的区块，应用只选择已有内容。平台始终渲染状态和关键警告。运行时通过 platform_applications_list 查看 layouts 下的 available、defaults、sections、customized。使用 platform_applications_change 的 arrange 动作与当前 revision 提交非空顺序列表。省略的区块隐藏，未知或重复区块会导致整次提交失败。sections 为 null 时清除覆盖，使用当前发行版的默认排列。来源和对话记录各自配置。撤下入口不删除用户选择。

修复记录支持 summary、nextStep、diagnosis、actions。调研线索支持 reason、quality、codeReview、evidence、links、samples、coverage、contentReview、feedback。此接口不接受脚本或标记语言，也不为记录增加新的读取权限。

### 应用提供的工作流工具

官方清单的 workflowTools 从宿主为该应用登记的工具中选择。旧清单沿用之前的范围。翻译输入和保存必须成对提供，两者都要求文档采集事件。tasks_contract 的 platformTools 和 documentEventTools 分别列出当前工作流可以授权的工具和其中需要文档事件的工具。应用撤下工具时，已保存工作流定义保留，依赖该工具的工作流不再受理新调用。交互式工具的可见性由应用启用状态另行决定。恢复工具不会给未声明过权限的步骤增加授权。升级前核对 workflowChanges 中的新增和撤回项。

### 在现有应用中增加业务规则

框架声明输入、返回类型、校验和有代表性的离线样本。应用在清单中选择自己拥有的规则，正文放在发行目录。更新预览的 addedPolicies 列出原先没有的规则和候选代码。新增规则没有可供三方比较的旧原件，存在同名本机覆盖时拒绝接管。提交前验证所有样例，并随整个包原子更新。已有规则不能被移除或转交其他应用。旧版本未声明规则时，工具不会将其开放给用户。

### 应用随附工作流

发行清单的 workflow 声明服务名称和模板版本，afterInstall 可提供中英文安装说明。发行目录中的 workflow.json 使用同一份 omniweaver.workflow/1 文件格式。检查时验证名称、版本、节点依赖、输入输出、事件授权和代码编译。模板不携带账号和站点绑定。正文随官方包保存到 PostgreSQL，运行目录只返回摘要。

用户选择模板时，services_package_preview 与 services_package_install 接受 `{"package":{"application":"translation"}}` 形式的引用。预览不执行节点；安装还需要预览返回的 review。模板版本与应用版本分别核对。应用升级不会改变已运行的工作流，用户随后可按原件、本机版和候选版完成独立更新。模板被停用时不能继续从旧入口安装。停用应用保留已经保存的实例工作流，依赖它的工具调用随授权关闭。

## 应用对话说明与外部账号规则

应用清单的 prompts 可以声明自己的 chat-应用标识。Chat、精简上下文和 MCP 的 context_bootstrap、omniweaver:start 按已安装版本读取这些说明。停用后不再向新请求提供说明，历史对话原样保留。旧应用包若无声明，必须先检查更新才有该项。通过 settings_prompt_read 和 settings_guidance_change 查看、追加或替换一种应用的说明。隐去入口不会撤销应用授权。

[外部账号交换规则](../apps/server/applications/accounts/accounts-exchange.ts)接收已批准的令牌端点主机名、配置标识及授权类型。规则选择 form 或 json 编码及承载授权码或设备码的字段名。授权开始前固定结果，流程中途更新只影响下一次授权。客户端身份验证、受保护字段和目标地址无法通过规则替换。设备授权的首次设备码申请仍使用标准表单。规则通过独立计算通道运行，避免登录事件等待同一执行位。

[外部账号续期规则](../apps/server/applications/accounts/accounts-renewal.ts)使用[受控输入和决策契约](../apps/server/src/policies/contracts/accounts-renewal.ts)。接近过期时，宿主只提供令牌端点主机名、配置标识、剩余秒数和是否持有刷新凭据。规则不能读取凭据、请求地址路径、请求体或外部响应。窗口上限为 900 秒，默认提前 60 秒。可决定沿用有效凭据、刷新或要求重新登录。刷新时可更改承载刷新凭据的字段名称与请求编码，默认使用表单。受保护的协议字段、端点、客户端验证、身份核验和凭据写入保留在宿主。未到执行窗口时不启动规则。无到期信息时不会猜测到期时间。

## 全表与分组统计

需要按门店汇总销量时，给工作流节点授予指定表的只读权限和 `table_rows_aggregate`。Chat 和 MCP 也能调用同一操作。下面的输入会先筛选已付款记录，按门店统计件数和金额。

```json
{"tableId":"sales","where":{"paid":true},"groupBy":"shop","fields":["units","amount"],"limit":20}
```

HTTP 入口为 `POST /api/tables/sales/aggregate`，请求体省略 tableId。total 是符合条件的记录数，totalGroups 是组数，分页只限制返回的组。字段统计包括数值条数、总和、均值、最小值和最大值。数字 0 参与统计，空值和文本不参与。某组没有数值时，该字段的数值条数为 0，其他统计量为 null。每个请求使用单独快照，跨页生成报告时应核对数据修订。将统计结果写回业务表时，使用 table_rows_commit 的 tableVersions 防止过期结果覆盖新数据。

## 失败后的调度

[采集规则](../apps/server/applications/collection/collection-retry.ts)只在轮询失败时执行。输入 attempt 从 1 开始，包含本次失败。返回整秒数，范围从 intervalSeconds 到 max(intervalSeconds, 86400)。宿主在事务外运行规则，提交时复核来源修订、失败计数与本次启动时刻。过期或无效的结果不会覆盖当前调度。

[专题模板](../apps/server/applications/topics/topics-page.ts)接收管理区名称和语言，返回页面名称、HTML 和 CSS。宿主固定入口、恢复路径和可用字段。保存规则时检查三个管理区的中英文样例。生成模板不会发布页面，已有专题保持原样。页面保存和展示继续走原有的权限与隔离逻辑。

[上报规则](../apps/server/applications/report/report-retry.ts)根据失败阶段及尝试次数返回 10 至 3600 秒的等待时间，或返回字符串 stop。后者不占用自动重试积压额度，HTTP 查询返回 retry_scheduled=false、next_attempt_at=null。手动补发仍须取得积压额度并保留已成功目标。

## 独立工作台页面

工作流的 service.target 为 workspace 时可以声明 service.page，包含 html、css 和 views。每个视图声明 id、tableId、fields，可带固定 where 和默认 orderBy。至少一个节点必须同时拥有 table_rows_list 与该表的读取授权。导入升级会核对视图范围。页面与工作流共用修订号。示例见[门店销售看板](../examples/sales-dashboard.bundle.json)。

页面在隔离文档中渲染。使用 data-topic-view 和 template 读取视图，data-field 仅填入获准的字段。工作台目录和任意跳转不可用。data-topic-service 可打开本服务的宿主表单，或同一组合包中由 service.page.actions 声明的操作。页面打开时固定每个操作的发布修订，版本变化后需重开页面。跨包操作和需来源上下文的按钮不允许挂接。浏览本身不会执行工作流，需明确提交才会产生业务操作。

AI 使用 services_list 按名称获取当前 release 与视图标识，再通过 services_page_read 传入 name、release 和 viewId。HTTP 使用 POST /api/services/{name}/views/{viewId}，请求体包含 release，可选 offset、limit、query、where 和 orderBy。搜索、筛选和排序限于公开的字段，不能重写固定条件。只返回投影后的 value 和分页位置。页面的字段范围约束该读取过程，不能代替对其它表工具的权限管理。

## 模型路由与升级审核

直接模型节点声明的 modelUsage 会参与模型路由。即使只修改该字段，也可能使相同数据交由另一条连接处理。单工作流和组合应用的升级预览都会将此类修改标记为范围变化。先暂停相关应用，再重新核对最新发布修订及候选内容。代码节点在执行过程中构造的参数仍需要审核代码和实测，不能只依据静态授权清单判断外部数据流向。
