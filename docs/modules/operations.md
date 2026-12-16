# 应用工具的注册和调用

用户只连接一次平台的 [MCP 服务](../mcp.md)。应用发布操作以后，内置对话、完整 MCP 和精简 MCP 共享同一份可用工具和校验逻辑。先查 `platform_tools_find`，再用 `platform_tool_describe` 核对输入、读写性质和安装版本。

## 从空平台开始

进入「平台 → 应用 → 应用商店」，搜索并预览[订单毛利试算](../../marketplace/order-margin.json)。安装后从「已安装」展开工具，填收入 0 分、成本 250 分，结果为 −250 分。已有模型和对话应用时也可以让 AI 完成这次试算。完整 MCP 直接调用 `app__order_margin__calculate`，精简 MCP 使用 `platform_tool_call`，输入为 `{"name":"app__order_margin__calculate","input":{"revenue":0,"cost":250}}`。

纯计算工具用商店资源 `kind: compute`，定义中省略 name。平台从包名和资源 id 生成 `app__包名__资源名`，包名中的连字符转成下划线。资源名以小写字母开头，只用小写字母、数字和下划线，完整名称最多 64 个字符。安装提交后自动发布，撤下后旧连接的调用也会被拒绝。启动时检查原件摘要和依赖链，损坏的计算包及依赖它的计算包不参与注册。请管理员核对安装数据，避免覆盖本机修改。

## 保留现有调用方式

为已有的数量计算增加一个可选倍率，计算工具的 handler 可以这样写。

```json
{
  "kind": "compute",
  "input": {"units": "integer", "factor": "integer"},
  "optional": ["factor"],
  "code": "export default ({input}: import('@omniweaver/operation').Input) => Number(input.units) * Number(input.factor ?? 1)"
}
```

原有输入 `{"units":4}` 仍得到 4，显式输入 `{"units":4,"factor":0}` 得到 0。默认值由应用代码决定。试算、网页、MCP、内置对话和导出后的计算包使用同一份输入定义。来源入口的 sourceId 必须保留为必填字符串。

商店的独立计算工具在同一主版本中须继续接受旧输入。允许新增可选参数、将必填改为可选、将整数放宽为数值。改名、撤下、删除参数、收紧类型或新增必填参数需要提升主版本。审核页列出会失效的工具和输入变化。已安装的依赖方仍要求旧主版本时，先处理依赖。若本机修改过将被撤下的工具，必须显式选择保留本机完整定义或接受移除。平台只检查输入结构，发布者还要验证业务含义、结果字段和实际调用示例。

## 在实例里改工具

打开「平台 → 应用 → 已安装」，展开目标应用的「工具」，点击「用 AI 定制工具」。外部 MCP 也可以执行相同操作。例如告诉 AI「给专题应用加一个订单合计工具，按件数和单价计算总额，先用三件单价 250 分的商品试算，等我确认再保存」。

1. `platform_operations_get` 使用应用 id 和可选的工具 name 读取当前定义、已安装原件和目录 revision。旧包的 editable 为 false 时先升级应用。
2. `platform_operations_trial` 使用完整的 operation、目录 revision 和样本 input。查询投影的 result 由测试者提供。试算只在沙箱中执行提供的代码，不会调用真实业务服务或保存结果。
3. `platform_operations_change` 使用 action 为 save、应用 id、完整 operation 和刚才核对的 revision。若目录已变，重新读取并核对差异。保存后通过 `platform_tool_describe` 和一次安全调用核对行为。界面重置或 action 为 reset 时，官方工具恢复原件，本机新增的工具会被移除。
4. 升级时按工具名称比对旧官方、当前本机和新官方版本。应用更新计划的 customizedOperations 保存三方内容。无冲突时保留本机修改。双方都改过且结果不同的工具必须逐一提供 mergedOperations，键是工具名，值是完整合并结果。明确选择新官方版本或接受撤下时填 null。审核计划过期后，重新核对再提交。

服务端仅保留当前实例的差异和一份安装原件。修改操作不会获得新的宿主权限。工作流仍需显式授权。不得在工具源码或试算输入中包含凭据。自定义操作不会随官方源码发布。通过[应用商店打包](../marketplace.md#分享本机工具)显式导出计算、查询投影或独立的写入变体。宿主绑定和本机密钥不能携带到其他实例。

## 选择发布方式

| 需求 | 执行方式 | 发布位置 |
| --- | --- | --- |
| 普通用户制作工具，读写数据、使用模型、连接其他系统、发布 HTTP 接口 | [工作流服务](../business-services.md)，使用节点授权、调用回执与请求去重 | 通过应用商店或服务包发布 `biz_` 操作 |
| 官方应用增加独立计算 | `compute` 处理调用者给出的参数 | 官方包的 `manifest.json`，随包审核升级 |
| 官方应用组合已授权的查询 | `project` 使用同一个应用里的一个受支持查询，在沙箱内计算结果 | 同上 |
| 需要沿用原操作授权、另有命名要求的写入工具 | `variant` 在原操作前处理有限的名称或描述 | 官方包或实例定制，可打包为商店模板 |
| 已有的受控操作 | `binding` 选择本应用获准调用的服务，保留原公开名称、参数和副作用约束 | 同上 |
| 新的密钥权限、网络权限、原生事务或宿主服务 | 增加服务、验证和授权测试，之后应用才可以绑定 | 需要更新框架 |

[十个官方包](../../apps/server/applications/)目前声明 114 个操作，包含 113 个受控绑定和一个随包交付的查询投影。旧版应用没有 operations 时读取[旧版说明快照](../../apps/server/src/applications/bindings/legacy-labels.json)。快照只做兼容，新增、修改工具文案请编辑应用清单。宿主绑定仅负责输入输出校验、权限和服务调用。新版使用显式列表，空数组撤下所有操作。已采用列表的版本不能通过删除整个字段退回旧逻辑。应用升级时保留被其他应用使用的名称、输入和输出。移除某个名称前先检查消费者。平台不会自动改写引用工具名称的任意用户代码。

## 一个可以直接试验的操作

本机可把下列对象作为 operation 参数试算和保存。维护者也可以在专题应用的 operations 中追加下面的对象，递增应用版本。保留其余原有操作。按[单独发布官方应用](../deployment.md#单独发布官方应用)发布，审核并应用新版本。

```json
{
  "name": "topics__order_total",
  "title": "订单合计",
  "description": "根据件数与单价（分）计算总额（分）。",
  "group": "services",
  "handler": {
    "kind": "compute",
    "input": { "units": "integer", "cents": "integer" },
    "code": "import type { Input } from '@omniweaver/operation'; export default function run({input}: Input) { return Number(input.units) * Number(input.cents); }"
  }
}
```

向内置 AI 说「找到订单合计，计算 3 件每件 250 分的总额」。完整 MCP 直接调用 `topics__order_total`。精简 MCP 使用 `platform_tool_call`，传入 `{"name":"topics__order_total","input":{"units":3,"cents":250}}`。预期得到 `{"result":750}`。只使用调用参数的独立工具可以直接按上面的商店样例发布。需要数据、网络和持久化时使用工作流服务。

## 一次调用怎样执行

1. [清单解析](../../apps/server/src/applications/operations.ts)验证名称、字段、分组和处理方式。计算与投影工具使用应用 ID 加双下划线作为前缀。字段支持 string、integer、number 和 boolean，默认必填。可用 handler.optional 声明允许省略的字段名。拒绝未声明的参数。
2. [安装目录](../../apps/server/src/applications/catalog.ts)从 PostgreSQL 加载已安装的清单。提交成功后使旧目录失效。升级审核覆盖代码、名称、声明、策略和版本。并发更新使旧审核失效。
3. [统一注册表](../../apps/server/src/ai/tools/index.ts)按当前状态生成工具，清理旧参数缓存，重新校验每次调用。完整 MCP 更新已连接客户端的工具条目。精简 MCP 每次通过相同入口查找。客户端自行缓存时可能需要刷新列表。运行中的调用不做自动回滚。
4. 直接计算只收到 input。投影工具继承原查询的输入，代码收到 input 和 result。沙箱没有额外的工具授权，不接受 npm 依赖。宿主限制运行时间和数据大小。代码返回值包装在 result 中，无法伪造平台附件。
5. 已授权的部分只读 binding 可在 handler.code 中处理输出，结果必须继续满足原有输出校验。支持分页的操作可声明 defaultLimit，调用者显式参数优先。direct 表示普通对话首轮可见，精简上下文仍按需发现。工具发现不增加任何工作流授权。

## 在对话里显示进展和结果

工具定义可以包含 `progress` 和 `discoveryStep`，每项是包含 zh 和 en 的文字对象，分别用于对话进展和调研记录。没有专用文案时使用工具的 title。页面按纯文本显示。已部署的旧包需要审核后升级才能取得新版翻译。可参考[工作流应用](../../apps/server/applications/workflows/manifest.json)和[调研应用](../../apps/server/applications/research/manifest.json)。

卡片会触发后续读取，所以平台只接受受信服务声明的结果类型。工作流和调研保存变体继承服务的类型。返回同样字段的纯计算或投影不会触发这些读取。应用停用后，目录移除它的标签、结果类型和错误指引。绑定来源按钮的工具被移除时，也要同时撤下按钮。

## 在页面使用应用工具

进入「平台 → 应用 → 已安装」，展开「工具」。普通计算与查询投影可以点击「运行」。表单由当前工具契约生成。填写参数后点击「运行工具」才会执行。需要从数据源详情进入的工具由平台填入来源标识。

可以给上面的订单计算工具增加以下两个字段，保留其余定义。保存后从「我的应用」打开它。

```json
{
  "entry": {"target": "workspace", "englishTitle": "Order total"},
  "fieldTitles": {"units": "件数", "cents": "单价（分）"}
}
```

数据采集 1.8.0 提供[采集成功率](../../apps/server/applications/collection/manifest.json)。打开任一来源详情即可查看。这个操作是一个绑定 runs_list 的 project，entry.target 设为 source。它通过 itemFields 仅向应用代码传递每次运行的状态，排除日志和错误详情。分母包括成功、失败和中断，不包含仍在运行的采集。空记录和未结束记录会单独说明。默认统计最近 50 条，可调整数量、跳过条数，统计以实际返回记录为准。

- source 入口支持声明 when 为 always、failed、succeeded 或 neverRun，控制按钮显示。展示条件不授予数据权限。计算工具须声明字符串参数 sourceId。查询投影只能使用支持单一来源上下文的授权查询。
- 通过已认证的 `GET /api/applications/operations/{name}` 读取名称、release 和输入契约。向同一地址发送含 release 与 input 的 POST 调用。查询投影也绑定底层查询的版本。遇到版本冲突或停用时，旧表单不会继续执行，请刷新应用后重新打开。
- 该入口只接受 compute 和 project。写入、更新规则、管理凭据和其他平台操作使用各自受控入口。模板代码不能在自定义页面里自行提交这个表单。返回数据按文本渲染。

## 定制写入工具

例如让内置 AI 创建一个名为 `topics__finance` 的工具，给新建或修改的专题名称加上「财务 · 」前缀。原来的 `topics_save` 仍可直接使用。先用 `platform_operations_get` 读取 topics 应用下的 topics_save，核对 preparation 中的字段和容器。下面的对象可作为 `platform_operations_trial` 和 `platform_operations_change` 的 operation。

```json
{
  "name": "topics__finance",
  "title": "保存财务专题",
  "description": "按团队命名约定保存专题，更新已有专题时需提供原 ID 和修订号。",
  "group": "topics",
  "handler": {
    "kind": "variant",
    "key": "topics_save",
    "code": "export default function run({input}:import('@omniweaver/operation').Input){const name=String(input.name).trim(); return {name:name.startsWith('财务 · ')?name:'财务 · '+name}}"
  }
}
```

试算的 input 使用原工具的参数结构，例如 `{"definition":{"name":"应收账款"}}`。沙箱收到的 ctx.input 只有 `{"name":"应收账款"}`。试算显示改写后的字段，不访问真实业务服务。用户同意后再保存定义。调用这个工具会实际写入数据。

如需让原工具本身实施命名规则，可保留其完整定义，将函数写入 binding 处理器的 prepare 字段。原操作没有收到可处理的文字时会跳过准备步骤。独立变体要求至少一个可处理字段，先执行变体规则，再执行原工具自身的规则。工具层规则仅在通过注册表调用时执行。原生页面直接提交到业务服务时不运行工具层代码。

[写入字段边界](../../apps/server/src/applications/bindings/grants.ts)覆盖专题、工作流、采集源创建与修改、调研任务、上报端点和外部账号备注。字段只限请求中已有的名称、描述或备注。账号凭据、代码、权限、目标 ID 和原修订号不会交给准备函数。提交前再次核对输入与应用目录，底层服务保留原校验。不得将已有计算操作改成写入变体，也不得重定向已有变体的写入目标。请为不同操作使用新名称。变体不能开放给工作流，也不自动进入对话首轮。

## 工作流复用计算工具

例如已有 `topics__order_total` 计算工具，需要让订单处理流程复用它。先核对当前操作与受影响的工作流。把 compute 处理器的 `workflow` 设为 true，按刚读出的修订保存。通过 `tasks_contract.platformTools` 验证名称，再把该名称加入相应工作流节点的 tools。节点现在可以这样调用。

```ts
import type { TaskContext } from '@omniweaver/task';
export default async function run(ctx: TaskContext) {
  return ctx.tools.call('topics__order_total', { units: 3, cents: 250 });
}
```

预期返回 `{"result":750}`。这个调用不要求开启聊天界面。只允许无额外能力的纯计算显式开放给工作流。项目管理、查询投影、凭据和任务控制不通过这个开关授权。已有的受控工作流工具仍按平台权限表检查。

撤销开放、重置本机新增工具或停用所属应用会阻止依赖流程接受新运行，也会撤下其公开服务。恢复同名、同契约的授权后即可重新使用。后续调用采用当前实现，更新前检查所有调用者。商店转移模板时清除工作流授权，接收方需独立复核。先激活计算工具并授予权限，再安装使用它的流程。

## 采集源目录规则

从数据采集 1.7.0 开始，`collection-catalog` 同时管理 `sources_list` 和 `sources_summary` 的失败统计。可以让 AI 试验「在工具查询里只把启用且持续失败的来源计入失败数，搜索增加描述字段，按连续失败次数排列」。先读取 `settings_policy_get` 返回的代码和样本，使用 `settings_policy_preview` 试算，再通过带修订号和试算哈希的 `settings_policy_change` 保存。

[应用规则](../../apps/server/applications/collection/collection-catalog.ts)只接收 80 种可能状态的组合。它决定每种状态是否计为失败、可搜索字段及排序。平台不向规则传递实际来源、查询词、地址或凭据，只缓存当前版本的分类结果。统计按过滤后的全量记录计算，分页仅截取要返回的明细。此规则不改变采集调度、修复准入、数据库状态或网页搜索。旧安装保持原口径，升级应用后才能定制。

## 信任边界与剩余耦合

- 每个官方应用包含两类文件。[工具清单](../../apps/server/applications/topics/manifest.json)和声明的模块通过应用更新流程交付。[host/service.ts](../../apps/server/applications/topics/host/service.ts)负责调用受信服务，[host/permissions.ts](../../apps/server/applications/topics/host/permissions.ts)限定可用权限。host 是随服务器构建和审核的源码，分发包和数据库更新均无法替换。新增已有权限范围内的动态工具只需更新应用。新增宿主权限或设备集成仍需更新服务器。清单不能把删除改成读取，也不能声明其他应用的绑定。一个 binding 对应一个受控操作，不能任意拼接宿主调用。
- [工具权限](../../apps/server/src/applications/bindings/grants.ts)和[工作流权限](../../apps/server/src/applications/workflow-tools.ts)分别限制应用可使用的宿主服务及节点可调用的操作。允许外部 AI 访问的工具不会自动向动态任务代码开放。
- 应用 host 目录提供受控资源的读取方式。MCP 资源模板和已知 URI 校验当前工具是否仍开放。工具停用时，即便客户端记住旧地址，也无法继续读取。
- 修复与调研代理随各自的应用源码维护，工具上限和专用卡片渲染器随服务器和网页构建。新增通用计算工具无需修改这些代码。若需要新的原生按钮、特殊资源格式或专用代理权限，仍需对应宿主支持。
- 审核前从更新计划的 operationChanges 查看变化。精简结果被截断时，通过完整资源查看实现。添加或变更来历不明的工具说明可能影响模型选择，应按应用代码审查。

## 验证

`npm run check` 检查官方操作的绑定和可编译性。[通道测试](../../apps/server/tests/ai-channel-parity.test.ts)覆盖连接建立后新增、替换逻辑、停用、恢复、重启和撤下。[普通模式集成测试](../../scripts/standard-stack-client.ts)在隔离实例发布专题计数工具，对比 HTTP 数据并重启复查。
