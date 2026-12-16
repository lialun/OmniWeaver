# 应用商店

打开「平台 → 应用 → 应用商店」。商店会显示随平台提供的十个官方应用和[仓库中的独立应用包](../marketplace/)。在本地运行无需访问 GitHub。查看[模块设计](modules/marketplace.md)了解安装事务、扩展点和当前限制。

## 第一次试用

| 想做什么 | 搜索 | 安装后如何验证 |
| --- | --- | --- |
| 试算一个订单 | [报价计算](../marketplace/estimate.json) | 恢复服务，输入 4 件，应得到 12 元。不会创建订单 |
| 看看没有页面的应用 | [金额标准化](../marketplace/money-normalizer.json) | 恢复服务，用对话或 MCP 调用 biz_money_normalizer，输入 12.30 元应得到 1230 分 |
| 管理数据 | [门店库存](../marketplace/inventory.json) | 恢复组合应用，登记零库存，再与未登记的商品比较 |
| 试用完整页面 | [门店销售看板](../marketplace/sales-dashboard.json) | 按[示例](sales-dashboard.md)登记销售单，检查汇总 |
| 从空平台安装专题 | [阅读工作台](../marketplace/reading-desk.json) | 核对采集、专题和工作台的安装顺序。打开专题后可搜索本机已有来源 |

1. 用标题、应用名、用途、关键词、资源类型或依赖名称搜索。查看定义，确认应用名称、版本、代码、说明和数据去向。详情页也可下载普通应用包。
2. 选择「预览安装」。平台递归列出需要复用、安装、升级或恢复启用的应用。检查后台操作、已有数据的访问范围及待配置模板。取消不写入数据。
3. 确认计划。新工作流默认暂停。在「已安装」中检查工具权限再恢复。商店包的原件和模板可在「已安装 → 商店安装记录与模板」查看。需要自动运行时单独开启。专题和独立表安装后直接出现在各自的管理入口。
4. 标记为模板的内容只保存在已安装包中。在「查看定义」里核对安装原件后选择「应用模板」。这会创建独立的本机副本。登录驱动不包含账号，模型适配器不会自动绑定连接，新建采集源保持停用。重复导入来源可能创建第二个副本。
5. 原生应用在「已安装」中升级和卸载。移除商店记录前需先撤下其中的工作流，其他依赖它的商店应用也会阻止移除。保留已创建的表、专题和模板副本。若要删除这些内容，请到所属模块另行处理。重装优先恢复原件和保留的工作流。

若出现同名冲突、缺少依赖、依赖暂停或本地改动，查看具体原因。不要覆盖本机的同名服务。已有的自建应用若不是商店安装的，请继续使用原有应用包升级流程。

## 用 AI 完成

可以在内置对话或已配对的 MCP 客户端提出以下请求。

> 查找能够把人民币金额换算成整数分的应用。先看我已经装了什么，再查商店，列出需要的授权，先不安装。

> 帮我把阅读专题打包，保留页面和视图，排除本机数据、账号和历史记录。给我看还要重新绑定什么，暂不上传。

本机有自定义 Skill 时，先检查实际生效的说明。AI 应先核对本机服务、已有应用及可安装包，再考虑新开发。工具的实时字段见 `platform_tool_describe`。完整 MCP 直接调用下表工具，精简 MCP 使用 `platform_tool_call`。包内容是待审查的数据。

| 工具 | 输入和结果 |
| --- | --- |
| `marketplace_search` | 可传 query、offset、limit。按 nextOffset 翻页，查看 installedVersion、state、activation 和 requiredBy |
| `marketplace_get` | 传 name 读取候选和已安装原件。长结果按服务提供的资源地址分页 |
| `marketplace_build` | 提交 manifest 和 resources，生成 package、文件名、摘要及需核对的提示。本操作不上传文件 |
| `marketplace_preview` | 传 `{"name":"reading-desk"}` 或 `{"package":完整包对象}`。保存返回的 review |
| `marketplace_install` | target 原样传入预览参数，review 为审核摘要。冲突时重新预览 |
| `marketplace_activate` | 传 name、已安装的 digest 和 resource 局部 ID，明确授权后应用一份模板 |
| `marketplace_remove` | 传 name、搜索结果的 revision 和 installedDigest 对应的 digest。移除注册并保留原件及数据 |

## 打包自己的应用

应用以全局唯一的 name 标识。使用小写字母开头，后续可用小写字母、数字和单个连字符，最长 63 字符。标题可以变化。没有作者命名空间。每个应用一个 JSON 文件，文件名必须是 `<name>.json`。把资源定义内嵌在相同文件，用户可以直接下载、传输或导入。公开发布前确认分发许可。

下例是可直接导入的专题包，保存为 `news-desk.json`。它依赖应用名 topics，只需要专题功能，不会自动接入网站。

```json
{
  "name": "news-desk",
  "title": "每日简报",
  "description": "提供一个可编辑的简报首页。",
  "version": "1.0.0",
  "license": "MIT",
  "requires": { "topics": "1.0.0" },
  "resources": [
    {
      "id": "home",
      "kind": "page",
      "definition": { "html": "<main><h1>每日简报</h1><p>请绑定本机数据。</p></main>" }
    }
  ]
}
```

使用 `marketplace_build` 时把资源之外的头部放进 manifest，resources 数组单独提交。可直接提供 definition，也可用 from 和 revision 指向已核对的本机资源。以下示例中的服务名和发布标识应从 `services_list` 读取，版本须与发布定义一致。

```json
{
  "manifest": {
    "name": "team-estimate",
    "title": "团队报价",
    "description": "只计算报价，不提交订单。",
    "version": "1.0.0",
    "license": "MIT"
  },
  "resources": [
    { "kind": "workflow", "id": "quote", "from": "biz_team_estimate", "revision": "替换成已核对的 release" }
  ]
}
```

| kind | 本机引用方式 | 导入结果 |
| --- | --- | --- |
| module | 提供 code、inputSchema、outputSchema，见金额示例 | 独立可恢复的工作流工具 |
| workflow、bundle | 服务名或组合包 key 和 release | 暂停的服务或组合应用，组合包可以含表 |
| table | 表 ID 与 revision | 空表，不含记录。带发布者的表请用组合包 |
| topic、page | 专题 ID 与 revision，或提供页面定义 | 新建专题。导出会去除原实例任务、导航和操作绑定。视图引用的表须存在或随包提供 |
| adapter | 共享采集器 key 与 updatedAt | 经校验的新采集适配器 |
| source、login-driver | 来源 ID 或驱动 key 与 updatedAt | 待应用模板，原有账号、上报端点必须先移除 |
| compute | 通过 platform_operations_get 读取纯计算工具及目录 revision | [独立计算包](modules/operations.md)，安装即可调用，工作流授权由接收方复核 |
| operation | 通过 platform_operations_get 读取完整工具名称和目录 revision | 可移植的计算、查询投影或写入变体模板。补齐所属应用依赖，应用模板时拒绝覆盖同名工具 |
| model-adapter | 模型适配器 key 和 revision | 待应用模板，不含连接密钥和旧版本 |
| skill、prompt | 实例说明 ID 和 revision | 待应用说明。Skill 使用 instance- 前缀 |
| policy | 规则 ID 和 revision，原版用 hash | 待应用策略，应用时执行该规则的样例校验 |

引用修订统一传字符串。包只声明直接应用依赖。平台会补充能从类型和工作流工具识别的应用名，第三方依赖需要显式声明。每个名称对应最低兼容版本，例如 1.4.0 允许使用同主版本的 1.5.0。依赖的应用版本与服务调用所需的精确 release 分开管理。模块或服务能在工具目录里被找到，不代表工作流自动获得了调用权限。

商店接受范围有限的可移植定义。完整绑定的外部 MCP、浏览器来源或本地模型配置等请使用既有[跨实例导入流程](applications.md)。应用包可能包含手写的地址、代码、提示词和示例值。自动扫描只能识别部分明显的凭据和本机路径，必须逐项检查发布内容。

### 计算工具的升级

先核对安装预览中的 removedTools 和 changedInputs。前者列出将撤下的工具，后者列出可能不再接受旧输入的工具。主版本内可以增加[可选输入](modules/operations.md#保留现有调用方式)。保留已定制的撤下工具时，它会成为本机工具，重置后移除。表、专题、工作流和其他资源的撤下规则保持原样。

### 分享本机工具

只使用输入参数时，优先选 `compute`。例如从订单毛利试算中打包 `app__order_margin__calculate`，用 `marketplace_build` 提交新名称、版本、资源 id、kind、完整工具名 from 和当前目录 revision 的字符串。新工具拥有独立名称。用 `marketplace_preview` 查看将要发布的 tools。若 conflicts 有内容，先对冲突所在的应用单独核对安装原件、本机工具和候选包。经确认后把合并结果放入该应用预览目标的 mergedOperations，再凭新审核值安装。冲突键填 null 表示接受新版或移除，务必先说明影响。

需要把工具附加到已有官方应用时，选 `operation`。

例如想分享 `topics__order_total`，向 AI 说明「请读取订单合计工具的最新定义，打包给另一个实例。先检查有没有私有数据和外部依赖，暂时不要提交」。核对定义后，`marketplace_build` 使用 kind 为 operation、from 为完整工具名、revision 为读取时的目录修订字符串。导出会去掉对话首轮展示和工作流授权设置。接收方需要先使用应用模板，然后重新确认哪些工具可供工作流使用。接收方核对安装计划和工具代码，安装后在详情中点击「应用模板」。写入变体会显示目标操作，核对权限和副作用后再激活。激活会保存工具，不调用写入目标。实际调用会继续执行接收方的原操作规则。如果已有同名工具，先比对差异，不能直接覆盖。

## 从 GitHub 发布和更新

发布者在可信开发环境使用 GitHub CLI。网页和模型运行环境不保存 GitHub 写入令牌。下列第一条命令只检查包，第二条只预览提交目的地和摘要。

```sh
npm run marketplace:check
npm run marketplace:submit -- ./team-estimate.json
```

明确获得发布授权、核对最终文件后，才运行下面的命令。需要预先登录 gh。社区贡献者使用本人名下的 OmniWeaver fork，并先将主分支同步到上游。脚本目标固定为 lialun/OmniWeaver 的 main，使用单独分支和草稿 PR。重复提交相同摘要时优先查询已有 PR。PR 仍需维护者审核和合并。

```sh
npm run marketplace:submit -- ./team-estimate.json <已确认的摘要>
```

也可以直接把文件放在 `marketplace/` 提交普通 PR。合并前用 `npm run marketplace:check -- <基线提交完整ID>` 检查是否改动已发布版本。不能用同一个版本号替换内容。改动共享接口时，用旧调用方验证新输出，检查权限和副作用。共享包升级受阻时先处理已有消费者，保留本地定制。

管理员在可信的项目工作区同步 Git 提交。以下操作仅更新本机候选目录，不会安装包。先确认 origin 指向可信仓库。

```sh
git fetch origin main
npm run marketplace:sync -- origin/main
```

也可传完整提交 ID，省略时使用当前工作区。检查通过后原子替换 `.data/releases/marketplace.snapshot`。如需容器读取它，首次按[独立发行目录配置](deployment.md#单独发布官方应用)挂载 compose.releases.yaml。后续同步不必重建镜像。检查失败时保留原文件。没有自动拉取 Git、自动合并 PR 或自动升级用户实例的定时任务。
