> Historical design. Not the current implementation contract.

# OmniWeaver 技术设计文档（DESIGN.md）

> **文档性质**：本文件是 OmniWeaver 的单一事实来源（Single Source of Truth），记录全部技术设计、方案推导与决策过程。
>
> ⚠️ **当前状态：早期开发 + 活跃设计草案。第一版采集服务已按 §10.5 实现，后续能力与未验证选型仍待定。** 文中"倾向"表示当前讨论的偏好方向，随时可能被推翻；代码实现和验证范围见开发说明。
>
> **维护约定**：
> - 内容标注：🔍 已验证（有实测/原型支撑）/ 📐 倾向（当前讨论方向）/ ❓ 待定（未决策，含全部具体选型）
> - 重大方向性选择记录为倾向性决策（dADR，§12），含落选方案与理由——但推翻合法，推翻时更新条目并注明
> - **文档修改流程：先在对话中给出修改提案，经用户认可后落盘，不得自行修改**
> - 每次深化设计后在 §14 演进日志追加条目（append-only，不删历史）
> - 最后更新：2026-10-29（动态认证与 AI 能力层进入实现）

---

## 目录

- [1. 项目定位与画像](#1-项目定位与画像)
- [2. 命名与品牌](#2-命名与品牌)
- [3. 平台三大组成部分](#3-平台三大组成部分)
- [4. 关键架构原则](#4-关键架构原则)
- [5. 支柱一：全能采集引擎](#5-支柱一全能采集引擎)
- [6. 支柱二：工作流动态引擎](#6-支柱二工作流动态引擎)
- [7. 支柱三：AI 能力输出](#7-支柱三ai-能力输出)
- [8. 能力基准：AIHOT 的数据分析与展示](#8-能力基准aihot-的数据分析与展示)
- [9. 数据模型（未决）](#9-数据模型未决)
- [10. 部署与演进运行模型](#10-部署与演进运行模型)
- [11. 候选选型记录（全部未定案）](#11-候选选型记录全部未定案)
- [12. 倾向性决策记录（dADR）索引](#12-倾向性决策记录dadr索引)
- [13. 外部参考与已验证原型](#13-外部参考与已验证原型)
- [14. 演进日志](#14-演进日志)
- [15. 未决问题](#15-未决问题)

---

## 1. 项目定位与画像

### 1.1 定位语（🔍 采纳双层策略，❓ 最终措辞待定）

**双层定位**：对外（README 首屏、面向普通用户）用大白话；对内（技术文档、面向开发者/进阶用户）用准确术语。

**外行版（对外主表述）**：

> **AI 时代的信息中心。你的全网信息管家。**
> 你告诉它你关心什么——一个人、一个网站、一个话题……它就 24 小时替你盯着全网：有新东西就整理好，重复的自动合并，重要的排前面，送到你面前。看什么、怎么整理、以什么形式看，全由你说了算。AI 负责干活，你只负责看。

**内行版（技术分类，用于 DESIGN/开发者沟通）**：

> AI 原生的个人信息引擎（AI-native Personal Information Engine）：
> 连接任意信源（Connect）→ 动态编织加工（Compose，工作流动态引擎）→ 多形态交付（Deliver，含 AI 可改的页面）。

候选表述备查：

| 候选 | 优点 | 缺点 | 层 |
|---|---|---|---|
| AI 时代的信息中心 / 你的全网信息管家 | 外行零门槛，行为化描述 | 缺技术信息量 | 对外主表述 |
| AI 原生的个人信息引擎 | 比"编排"更直白，"引擎"呼应两大引擎 | 略抽象 | 对内 |
| AI 原生的个人信息编排平台 | 覆盖全链路，准确 | "编排"外行不懂 | 备选 |
| 个人情报引擎（Personal Intelligence Engine） | 简洁有力，量化用户秒懂 | "情报"略有敏感联想 | 备选 |
| 信息织网平台（Information Weaving Platform） | 与品牌 OmniWeaver 直接呼应 | 直译感强 | 备选 |
| AI 信息中台 | 国内语境易懂 | "中台"词已疲态 | 落选 |

**刻意避开的词**：❌"新闻"（采集对象含视频/社交动态/release）❌"推送平台"（推送只是交付形态之一）❌"聚合器"（聚合只是预设工作流之一）❌"监控工具"（监控只是采集的一种节奏）❌对外文案避免"编排/采集/信源"等术语。

### 1.2 项目画像（所有设计决策的锚点）

- **自主性是灵魂**：信源自己发现（Scout）、自己接入（AI 编译）、自己筛选（用户定义标准，AI 执行）、自己归组、自己编排页面——一个"不需要人喂"的系统
- **产出物是信息流，不是"新闻"**：采集对象包括文章、视频、社交动态、release、公告等一切结构化/半结构化信息
- **AI 出现在编译期与工作流节点，不出现在采集运行期**：日常抓取确定性执行、零 token；信源变更触发 AI 重编译
- **服务对象**：作者本人，初期优先开发者和自托管爱好者；长期希望让每个行业的人都能定义自己的信息引擎（支柱三的出发点），部署门槛后续逐步降低
- **开源 + 自托管**：单用户部署，信任模型按此设计（§5.4）
- **个性化哲学**：用户显式修改筛选标准（AI 辅助），不做行为画像/隐式反馈（dADR-013）

### 1.3 对标项目与差异

> 2026-10-23～24 核对公开资料，来源与核对范围见 §13.8。OmniWeaver 的能力为设计目标，尚不能视为已实现的竞品优势。

| 项目 | 已有能力 / 借鉴 | 与 OmniWeaver 的关系 |
|---|---|---|
| AIHOT | 事件聚簇、独立源热度、信源分级、日报规则化、显式失败状态机（既有源码调研见 §13.1） | 作为预设工作流的能力基准；OmniWeaver 希望对应处理逻辑和页面均可动态修改 |
| n8n | 工作流编排、自然语言构建；官方 MCP 支持创建、修改和执行工作流 | AI 操作工作流已有成熟参考；OmniWeaver 聚焦采集、信息处理和展示的完整链路 |
| RSSHub | 社区维护站点路由，将多类来源转成订阅源 | 优先作为采集依赖；AI 编译用于补充未覆盖的来源 |
| TrendRadar | 热榜与 RSS、筛选推送、AI 分析、MCP | 信息监测和交付体验的参考，不能再限定为仅支持平台热搜 |
| Folo | RSS/Atom/JSON Feed、RSSHub、多种内容阅读、AI 摘要、时间线简报、定时 AI 任务、Actions | 直接竞争用户的阅读时间；不能再描述为“只能 RSS、无后处理” |
| Inoreader | 无 RSS 网站订阅与变化监测、部分社交来源、过滤规则、自动去重、AI 报告 | 个人信息管理与专业监测的重要竞品 |
| Feedly Market Intelligence | 行业与公司追踪、趋势发现、带引用的分析、数据提取、自动简报 | 专业情报场景与交付质量的参考 |
| changedetection.io | 自托管网页变化监测、浏览器交互步骤、条件通知、AI 变化判断与摘要 | 网站监测已有专门工具；可借鉴其配置与失效处理体验 |

### 1.4 当前开发优先级与远期方向（用户 2026-10-24 明确）

- **当前优先把系统本身开发清楚并跑通**：数据采集引擎 + 采集后的动态执行引擎；AI 操作这两个引擎，生成或修改信源、处理逻辑和页面。
- 去重、评分、筛选、聚簇等属于动态执行引擎上的可修改、可删除逻辑。§8 的具体方案作为预设工作流参考，平台需支持用户替换这些逻辑。
- **应用包 / 功能包后置**：长期希望分享和安装打磨好的场景方案，例如 A 股或国际新闻。目前仅记录愿景；待系统开发清晰、实际场景跑通后，再考虑打包和分发设计。现阶段不确定包格式、依赖、升级或市场机制，也不为此提前增加平台抽象。
- **2026-10-25 用户认可的验证路线**：先以采集器验证受限执行环境。目标是 TS 编写 → 校验构建 → 沙箱执行 → 受控 SDK 获取数据 → 校验入库，同时验证当前代码更新、越权阻断、超时与异常处理。QuickJS/WASM 只是候选；通用分析引擎的运行环境按后续实际需求验证。实验与结果见 §13.9。

---

## 2. 命名与品牌

🔄 **已选定项目名 OmniWeaver**（Omni=全源 + Weaver=织者），品牌语仍在迭代。

- 当前主表述：**AI 时代的信息中心**。信源是散落的线头，工作流是织法，事件与页面是织出的纹样——散线入机，全景成图
- 子组件命名预留（❓ 均未定）：工作流动态引擎 = Loom（织机）｜采集插件 = Thread｜事件聚簇 = Constellation｜热度分 = Magnitude｜日报 = Star Chart｜Scout = Sky Survey

**命名过程备查**（避免重新讨论）：曾评估 NovaFeed / Bellwether / MindRadar / Foreshock / InfoLoom / InfoHive / Shortwave / FeedWeaver / IntelPulse / Stayou 等。NovaFeed 查重最优（.com/.io/.news 可注册）但未选用。**域名注册暂缓**（dADR-003），GitHub handle `omniweaver` 未验证。

---

## 3. 平台三大组成部分

> 用户定稿表述（2026-10-22）。**排序即依赖关系**：支柱一是地基，支柱二在其上编织，支柱三让 AI 操作两者。

### 3.1 支柱一：全能采集引擎

提供足够好的**引擎基建**，让一切数据采集都跑在这个引擎里。

- 信源即插件，热插拔、扩展不重部署
- 覆盖：网页 / RSS / API / 需登录站点 / **WebSocket 流** / **带加解密的私有接口**
- **兼容性承诺（长期目标，稳定版起生效）**：稳定版发布后，后续扩展应保持既有插件、配置和数据可用；开发阶段允许直接替换旧设计（§5.3）
- 采集运行期确定性、零 LLM 成本（AI 只在编译期出现）

### 3.2 支柱二：工作流动态引擎

采集只是原料。这个引擎能够：

- **生成前后端代码**（处理逻辑、展示页面）
- **对数据库进行修改**（建数据集、写产物、改配置）
- 因此 **AIHOT 那些强有力的数据分析与展示**（事件聚簇、热度、时间线、日报）在本平台上**不是写死的功能，而是一组预设工作流**——出厂自带、可删除、可修改、可克隆
- 最终生成的**页面本身也是动态的**（页面代码/定义入库，AI 可修改）

工作流产物 = 数据集（Dataset），页面 = 数据集的视图绑定（详见 §6）。

### 3.3 支柱三：AI 能力输出

通过 **MCP / Skills** 把整个平台交给 AI 操作：

- 对话式添加信源（含扫码登录仪式）、修改工作流、生成/修改页面、排查故障
- 智能任务层（Agent Task Layer）：AI 主动干活——发现覆盖盲区去寻找新信源、重大事件自动溯源、按使用情况改进工作流
- **Agent 只产工件不产数据流**（dADR-012）：产物过验证门才落库
- 让每个行业、每种需求的人都能用自然语言拥有一条定制的信息引擎

### 3.4 支柱间的协作闭环

```
用户（对话/前端）→ AI 控制面（支柱三）
  → 编译信源/工作流/页面 → 入库
  → 采集引擎（支柱一）确定性运行
  → 工作流动态引擎（支柱二）加工 → 数据集
  → 页面渲染交付
  → 智能任务层巡检（盲区/溯源/诊断）→ 触发新的编译
```

---

## 4. 关键架构原则

### 4.1 平台代码固定，扩展全入库（✅ 用户 2026-10-22 定稿表述）

**平台本身的代码是固定的，通过 Docker 部署。** 两个引擎 + AI 的所有修改**全部入库**：

| 动态产物 | 存放 | 生效方式 |
|---|---|---|
| 数据源采集代码（`collect(ctx)`）| 当前实现为 `sources.code`（仅当前内容）| 采集引擎每任务加载数据源快照并执行 |
| 工作流定义 + 代码节点 | 后续方案：`code_artifacts`（kind=workflow）| 后续工作流引擎加载 |
| **页面**（组件树 schema 或页面代码）| 后续方案：`code_artifacts`（kind=page，含 route）| 固定路由（如 `/`）从 page registry 加载渲染 |
| 评分/筛选标准（prompt、规则）| 配置表 | 下次评估生效 |
| 数据集（工作流产出的数据）| 数据集表 | 查询时读取 |

→ **任何扩充（新信源、新工作流、新页面、新评分）都不需要重新部署代码。** 镜像只在内核变更时经独立发布流程重建（人工把关），与日常自进化完全隔离（dADR-014）。

**2026-10-24 简化决定（dADR-020）**：取消采集插件、工作流和页面代码的历史版本管理，不提供版本列表、版本切换或代码回滚。编辑内容先在临时环境验证，通过后替换当前内容；验证失败不覆盖当前代码。运行日志可记录代码哈希用于定位问题，但不据此保存或恢复历史源码。平台发布版本、SDK 兼容标识和采集内容修订分别按各自用途管理。

### 4.2 AI 的出现位置（✅ 已定原则）

| 时机 | AI 参与度 | 说明 |
|---|---|---|
| 编译期（添加/修复信源、生成工作流/页面）| 全面参与（分析/生成/自测）| 一次性成本 |
| 运行期·采集 | **零** | 确定性插件执行 |
| 运行期·工作流节点 | 仅显式 AI 节点（用户主动配置的加工步骤）| 按需付费 |
| 运行期·智能任务层 | 按触发的 Agent 任务（预算熔断）| 溯源/盲区巡检/诊断 |

### 4.3 个性化哲学（✅ dADR-013）

个性化 = 用户**显式修改**筛选标准/工作流（AI 辅助），**不做行为画像/隐式反馈**。内容到达用户前已被标准过滤完毕。

---

## 5. 支柱一：全能采集引擎

> 🔍 douyin-monitor 原型已验证全部核心原语可行；具体采集库选型未定（§11）。

### 5.1 当前采集契约（2026-10-25 第一版实现）

**所有数据源使用同一模型和执行入口。** 数据源保存 `id/name/url/type/code/config/enabled/intervalSeconds`。来源代码不声明网络权限；运行时统一只允许公网 HTTP(S)，拒绝私网/回环/元数据地址和非 HTTP 协议。最近运行时间由引擎管理。`type = rss | web | api | custom` 仅作分类；执行路径不按 type 分支。

数据源不记录工作流、评分、去重、推送或页面配置。后续流程自行选择已入库的数据，采集无需依赖分析流程。

```typescript
interface CollectedItem {
  externalId: string;
  title?: string;
  author?: string;
  url?: string;
  summary?: string;
  content?: string;
  contentHtml?: string;
  publishedAt?: string;
  updatedAt?: string;
  extra?: Record<string, JsonValue>;
}

type Collector = (ctx: CollectorContext) => Promise<CollectedItem[]>;
```

契约的代码来源为 `packages/collector-sdk/src/contracts/definitions.ts`，运行时校验在同目录 `index.ts`。来源侧 ID 为 `externalId`；`sourceId` 专指平台数据源 ID，由引擎添加。时间统一为带时区的 ISO 字符串，来源没有则留空。条目至少含标题、文本、URL 或结构化数据中的一种。

每次运行返回一个有界批次（最多 1000 条）。当前未实现 `AsyncIterator` 流式输出。**采集进度由动态代码根据已有数据和来源响应自行判断，引擎不保存跨轮游标**；不设置 `checkpoint` 字段。运行记录保存一段文本日志：引擎写开始/结束，动态代码用 `ctx.log(...)` 追加，单次最多 200 行 / 64 KiB。

**职责边界**：runtime 只执行代码；采集引擎负责结果校验、幂等入库和运行记录。`(sourceId, externalId)` 为唯一键，跨源记录分别保留，语义去重属于后续处理。批次格式不合法时整次运行失败，不写入条目，结束日志记录失败原因。

### 5.2 采集 SDK 与渠道复用（2026-10-25 第一版实现）

用户代码统一通过 `ctx` 调用能力。SDK 分为沙箱契约/调用接口与宿主实现；宿主对象和数据库连接不暴露给用户代码。

| 能力 | 当前状态 | 用途 |
|---|---|---|
| `ctx.sourceUrl` | 已实现 | 独立的来源入口 URL（栏目页/RSS/用户主页） |
| `ctx.config` | 已实现 | 来源自定义参数；不必重复存入口 URL |
| `ctx.history.lookup(ids)` | 已实现 | 当前来源按 externalId 批量查询（最多 200），按请求顺序返回已存在的当前记录 |
| `ctx.history.recent({ limit })` | 已实现 | 当前来源按首次发现时间倒序查询，默认 50、最多 200 条 |
| `ctx.http.request` | 已实现 | 唯一 HTTP 方法：GET/POST/PUT/PATCH/DELETE/HEAD、自定义 headers、body/json/form、自动字符集、压缩、重定向与字节/时间限额；返回 status/headers/url/text |
| CookieJar | 已实现（进程内） | 宿主按来源自动保存并应用 `Set-Cookie`；guest 看不到内容，重启清空 |
| `ctx.rss.read` | 已实现 | 复用 RSS/Atom 获取、解析与统一字段转换 |
| `ctx.article.read` | 已实现 | 抓取文章页并用 Readability 提取正文纯文本 + 富文本 HTML |
| 平台 SDK / `platform_adapters` | 已实现为 DB 动态代码 | GitHub、Reddit、Google News、GDELT、OSS Insight、Douyin 分别一个 adapter；来源 import `@omniweaver/adapters/<key>`，引擎编译时内联；移除 `ctx.platform` 宿主实现 |
| 来源凭据 | 已实现（第一版） | Web/API 写入，AES-256-GCM 入库；HTTP 同源注入 + GitHub `github_token` + 浏览器 `browser_cookies`；代码不读取明文 |
| 来源代理 | 已实现 | Web/API 全局代理配置（数据库优先，`PROXY_URL` 回退）+ 来源 `useProxy` 开关，统一作用于 HTTP、RSS、文章正文、平台 SDK 和浏览器；代理值加密，支持 HTTP/HTTPS/SOCKS5 |
| `ctx.html.query` | 已实现 | 宿主侧 Cheerio + CSS 选择器；支持行数组、属性、文本、innerHTML、绝对链接；只有这一个 HTML 方法 |
| `ctx.assets.download` | 已实现 | 媒体/附件按 SHA-256 存到 `ASSETS_DIR`，返回 assetId；单文件 64 MiB、单轮 512 MiB |
| `ctx.sleep(ms)` | 已实现 | 0–10 秒礼貌间隔；QuickJS 无 `setTimeout` |
| `ctx.log(...)` | 已实现 | 写入本次运行日志，最多 200 行 / 64 KiB |
| `ctx.crypto.digest` | 已实现 | SHA-256 / SHA-1 / MD5 摘要，用于公开协议签名 |
| `ctx.browser`（Playwright / 本地按需 Obscura / 外部 CDP） | 第一版已实现 | 有状态浏览器会话：goto/click/fill/press/scroll/waitFor/extract/evaluate/network/download/screenshot/close；宿主持有 Playwright 对象，guest 只发命令；本地浏览器在 scope 关闭后按 idle 停止 |
| 登录态持久化 / 动态认证 | 已实现（2026-10-29） | login_drivers + auth_bindings、组合交互、QR/Cookie/Token/OTP/OAuth/设备码、秘密计算与组凭据事务；替代旧 LoginBroker 站点特例 |
| 抖音 / X 等渠道 SDK | 后续能力 | 平台维护来源特有采集逻辑，多数据源复用 |
| WebSocket / 加解密 | 后续能力 | 根据真实信源需要逐项增加 |

RSS 源的代码通常只需调用 `ctx.rss.read(ctx.sourceUrl)`。不同 RSS 地址使用不同配置，复用同一个 SDK 实现；API 源可使用 HTTP 后自行映射字段，执行与存储方式相同。模板只是填充初始代码，不额外建立渠道采集器注册模型。

来源 SDK 实现属于可信平台代码，调用仍需经过本次任务的权限检查；它不自动扩大生成代码的权限。RSSHub 可以作为普通 RSS URL 接入。来源凭据已支持加密托管：Web/API 写入，加密密钥不进入条目或日志；HTTP 只向与来源入口同 origin 的请求注入，浏览器 cookies 由宿主注入临时上下文，动态代码不接触明文。二维码登录、自动刷新与失效检测仍未实现；进程内 HTTP CookieJar 重启清空，不作为登录态存储。

**历史查询与可移植代码（2026-10-25）**：历史接口由采集引擎在宿主侧绑定当前来源，生成代码不传平台 sourceId；返回来源条目字段与 `firstSeenAt/lastSeenAt/contentHash`，不返回平台 `id/sourceId/runId`。最近记录按首次发现时间排序，更新旧条目不会改变此顺序。读取的是已提交条目的当前内容，不是历史内容或代码版本；多次查询不承诺统一快照，结果有大小限额。

新源预览使用空历史，已有源通过 `/api/sources/:id/preview` 在自己的历史上试跑，返回 `{ items, logs }`；正式运行与修改试跑使用同样的范围限制。接口不提供跨源查询、SQL 或写入权限。ID 不稳定时可以根据 recent 的 URL 等字段制定来源自己的匹配规则，不把匹配策略硬编码进引擎。是否需要继续翻页、从哪里继续、何时停止，由动态代码根据来源响应和历史记录判断；引擎不保存游标。

**抽象边界（用户澄清）**：可移植性要求动态代码不依赖本地平台的主键、凭据、安装路径和管理地址；不要求把网站业务常量全部外置。财联社 A 股完整代码为 `examples/cls-a-shares.ts`，`1003`、栏目名称、请求签名和分页规则直接包含在动态代码中。其他栏目允许复制代码后修改，不建立财联社通用栏目框架。SDK 沉淀 RSS、HTTP、WebSocket、浏览器、抖音等公共技术/平台能力，来源特有业务逻辑留在动态代码。应用包分发设计仍后置。

宿主执行时已持有当前数据源记录，使用该记录的 ID 创建本次任务的 `history.lookup/recent` 闭包；沙箱只发送方法名和参数，不发送数据源 ID。查询条件和结果入库的 sourceId 由宿主绑定，另一安装环境自动使用自己的 ID。同一源码可分别挂在不同本地记录上运行。

### 5.3 开发阶段不承诺兼容（✅ 用户 2026-10-25 明确）

> 当前仍在开发阶段。只要新设计更好，就直接替换旧接口，不为兼容保留坏设计。

- 不为 pre-1.0 维护 `sdkVersion`、N/N-1 双版本执行、能力协商或旧源码回滚。
- 已有动态代码可由用户/技能重新生成；数据库结构变化直接改库，见 §10.5。
- 稳定版发布后再单独定义兼容策略。“兼容性承诺”从稳定版起生效，不作为当前开发的约束。

### 5.4 信源编译器（Source Compiler）📐 架构倾向 / 🔄 prompt 细节

**定位**：AI 当编译器，不当运行时。

```
URL + 意图 → Analyzer → Generator → Validator → Reviewer → Registry(enabled)
                ↑________失败带原因回传（≤3 轮，之后升级模型/转人工）________|
```

| 子模块 | 职责 | 要点 |
|---|---|---|
| Analyzer | 抓样本存 fixture；产出页面情报 | 复杂交互站走**探索-蒸馏**：Agent 挂浏览器+网络观察（同时看 DOM 与 Network——很多"复杂交互"实为简单 API），trace 蒸馏成产物；探索产出即 Oracle/fixture |
| Generator | 产出 Plan（声明式操作计划）或 Code（`collect(ctx)`）| 生成后先自测再提交；douyin-monitor 踩坑记录进 prompt 知识库 |
| Validator | 样本回归（**质量门，永不省略**） | 与 Oracle 比对：URL 100% + 标题/链接 100% + 日期 ≥90%；差异报告回传 |
| Reviewer | **LLM 审核 = 插件准入关卡** | 独立调用、与 Generator **不同模型**；只审产物代码+样本结构化摘要，不喂原始 HTML（防注入攻击审核员）；结构化 rubric |
| Registry | code_artifacts 当前代码仓库 | 验证与审核通过后替换当前内容并启用；失败保留现有内容，不保存历史版本 |

**"合法采集"的形式化定义**：`status = enabled` ∧ `validation.pass` ∧ `review.approve`，缺一不可，全部落库可审计。

**自愈（Healer）**：运行期健康监控（空结果率/schema 违规率/分布偏离）→ 触发重编译 → 修改过审后替换当前代码；验证或审核失败不覆盖现有代码。替换后仍运行异常则停用或继续修复，不提供历史代码回滚。触发保守；单源探索/编译设**预算熔断**，超限告警转人工。

### 5.5 安全模型 📐 倾向（dADR-002）

**2026-10-25 更新**：即使单用户自托管，也按不可信代码考虑生成的采集与处理逻辑。用户要求轻量，并以不能读取宿主文件、环境变量和密钥、不能任意执行系统命令为目标。

- 先验证轻量语言沙箱；QuickJS/WASM 为候选，尚非最终选型。
- 宿主提供受控 SDK，按任务授权网络、数据等能力；不直接暴露 Node、数据库连接或凭据对象。
- 网络边界需同时检查目标权限、DNS 结果与重定向，不能仅靠 URL 域名字符串。浏览器桥接需要单独验证，不能把完整浏览器管理权限默认交给脚本。
- **来源代码不能声明自己的网络白名单**（2026-10-25 删除 `allowedOrigins`）。自声明不是安全边界：作者能写代码，也能改白名单。运行时统一只允许公网 HTTP(S)，拒绝私网/回环/元数据地址和非 HTTP 协议；这降低误连内网风险，但不阻止恶意代码向任意公网地址外传数据。
- 应用包需要的是**安装时权限清单 + 用户批准 + 审核/签名**，不是包内 allowlist。即使只允许公网网络，有网络权限的恶意包仍可外传；真正阻断只能靠无网络模式、人工审核/可信来源，或独立的出网代理策略。
- 代码校验与 AI 审核辅助发现问题，不作为隔离边界。运行时需要资源限额、取消与结果校验。
- 本轮实验只覆盖公开 JSON 来源的 HTTP 采集；登录态、浏览器、npm 依赖和通用分析引擎的边界仍待验证。实验通过不等于已完成安全审计。

### 5.6 反爬选型 ❓ 未定（候选见 §11.3）

反爬本质 = TLS/浏览器指纹 × IP 质量 × 行为拟真，框架只是包装层。已知结论（调研备查）：Crawlee（session 池+指纹注入）框架级最强；Python 暗黑系（curl_cffi/Patchright/Camoufox）是上限牌；Cloudflare 企业级无框架能保证。**方向：反爬层做成可插拔 browser provider，顽固源单独升级**。具体选型待定。

### 5.7 动态认证能力（实施设计，2026-10-29）

站点登录流程与采集器一样是数据库中的动态代码，新增数据源不改宿主 provider、SDK、前端或 MCP 分支。详细契约见[动态认证规范](docs/dynamic-auth-spec.md)，公开交互见[能力规范 §4.7](docs/capability-spec.md#47-统一登录工具契约)。

- login_drivers 保存 definition + TypeScript，auth_bindings 保存 owner 安装授权/参数/凭据映射；来源 config.auth.group 引用绑定。
- 复用 runtime.compile/execute + QuickJS；每次事件执行后释放 VM，宿主保留有界 JSON state 与资源引用。事件覆盖开始、用户动作、定时、回调、协议完成、验证和刷新。
- method 是动态 id，交互由 text/image/code/link、字段和动作组合；QR、Cookie、Token、OTP、OAuth、跳转授权、设备码及多步组合用同一套契约。
- 普通编排/采集 guest 只拿 Cookie/Token/OTP 等引用。特殊加密/签名用同一 driver 的 computations 模块，在无 IO 的独立 QuickJS 中处理指定明文输入，输出再次封存；页面算法通过独立 input 调页面函数，明确与纯计算的隔离差异。
- OAuth state、PKCE、稳定回调、设备码轮询与 refresh 是标准宿主机制，使用成熟库；端点/scope 是配置，站点非标准步骤与算法是动态代码。同身份刷新原子更新所有来源副本。
- 成功提交在宿主统一事务完成；verified 必须有当前候选的验证证据，明确导入可以 unverified。get 只查询，用户动作与后台事件串行化，取消阻止迟到提交。
- 服务端不认识的动态输出是代码/SDK 错误；旧客户端不认识合法显示元素时进入同 session fallback 页面。
- 人工图片验证码复用 image/字段/动作，滑块/点选等复杂交互另评估；不做原生硬件/企业专有认证、通用远程浏览器接管、完整 OIDC 身份平台、插件市场、通用任务队列或站点/算法枚举。纯 JS 算法差异不能作为修改 SDK 的理由。

以上契约已在内核实现：`collector-sdk/auth`、`apps/server/src/auth`、`login_drivers`/`auth_bindings`、MCP 登录工具和 Web 组合交互共用同一服务。原宿主雪球专用 QR 路由已移除；雪球、GitHub、X、Google、抖音等后续站点通过数据库驱动和安装绑定接入，真实联网验收记录另补。

### 5.8 douyin Adapter（🔍 已有 Python 端到端验证原型）

来源：本地 `douyin-monitor/` 原型目录。迁移路径：翻译为 TS 插件 `douyin.ts`，作为"最复杂信源"基准测试样例。

**核心技术事实（实测）**：
- 反爬 = a_bogus 签名（页面 JS 自生成，真实浏览器拦截接口响应即可，无需逆向）+ ttwid 设备指纹 + sessionid
- 数据通道：`aweme/post` 响应拦截（`page.on("response")`，**非** crawl4ai 的 capture_network_requests——后者不稳定有 bug）；一次加载命中多次分页请求，按 aweme_id 去重
- ⚠️ `aweme_list` 非时间序（有置顶），必须按 `create_time` 排序
- 视频下载：`video.play_addr.url_list`（无水印 CDN）+ `Referer: https://www.douyin.com/`；**直链带时效签名（几小时失效），必须抓到当下就下载**
- 字幕/评论接口拿不到 → 内容分析：自建 ASR（火山 Seed-ASR 0.8 元/小时）或 **AI抖音 aisearch 免签名接口**（带 group_id 可获任意视频 AI 总结；非公开接口有风控，作主路线 + ASR 兜底）；火山"视频内容理解"算子**不支持音频**

**Cookie/登录态铁律（五种失效形态实测）**：
- 登录态载体是 Chromium profile 目录（持久化 cookie），非代码变量；重启不丢，前提 `data/` 在持久卷
- `ctx.cookies()` 导出的 `expires=-1` 为会话级不落盘 → **注入前必须补未来时间**；真实扫码的 cookie 自带持久过期
- **会话锚点认 `sid_guard/uid_tt`**，不是 `sessionid`（删 sessionid 会被 sid_guard 重下发）
- **失效判定唯一可靠信号：接口返回非空 body 与否**；cookie 静态体检只作日志；`passport_csrf_token` 匿名也有不能判登录态

**风控处置**：验证码 iframe 是常驻预埋（以"iframe 存在"判断被拦 = 100% 误报）；可靠信号 = SSE `hit_security_check:true` / 真弹层 boundingBox>300×200 / 正文为空。处置：立即停 → 指数退避（30min→2h→6h→24h）走 ASR 兜底 → 人工过验（headful 弹窗，不自动破解）。预防：串行、间隔随机 10-30s、每小时 ≤20 次、固定 profile、±10% 抖动。

### 5.9 插件依赖与运行时模型（📐 dADR-018，2026-10-22 用户思路定稿方向）

> **2026-10-25 状态更新**：以下保留为早期方案备查。后续讨论已转向轻量沙箱验证（§5.5/§13.9）；“纯计算类任意引入”、每插件独立 `node_modules` 及子进程方案不作为本轮实验的已定要求。插件共享依赖还是独立依赖、哪些工具库能运行，均待实际验证；安装脚本和传递依赖不能因“纯计算”标签被视作无副作用。

用户思路：AI 生成的插件就是普通 TS 代码，**可以引入想要的库**；平台注入能力接口（ctx）；抖音、搜索引擎这类硬核源由平台**封装好官方适配**（人人不必逆向一次）；并有 **AI 检测收口**验证代码安全。落地为三个分层决策：

**① 依赖分层**：

| 类别 | 处理 | 理由 |
|---|---|---|
| 纯计算/解析类（dayjs、cheerio、fast-xml-parser 等）| **任意引入** | 无副作用，灵活性的本体 |
| IO/浏览器类（playwright、got、axios 等）| **禁止直接 import，必须走 ctx** | 见下 |
| 新 npm 依赖首次引入 | 审核标记 + 用户确认 | 供应链/typosquatting 风险 |

IO 收口到 ctx 不是安全偏执，而是**资产统一管理**：浏览器生命周期、session 池、代理绑定、指纹选择、LoginBroker、采集审计全是引擎公共资产；插件自起裸浏览器 = 绕过全部，douyin 的会话锚点机制直接失效。
配套安装机制：插件自带 package.json → 引擎为其建**隔离 node_modules**（pnpm deploy 模式）+ lockfile 入库；删插件时目录随删；绝不污染平台主 node_modules。

**② AI 审核收口三层**（定位：风控提示，不是安全边界；目的是让用户敢于点「批准」）：

1. **静态 AST 检查**（确定性/免费/毫秒级）：import 白黑名单、`fs/process/child_process` 禁用、`eval`/动态拼接禁用——Oxlint + tsc（§13.5 已预留）
2. **LLM 语义审核**（Reviewer 阶段，dADR-006 交叉模型）：回答「代码实际干什么、有什么副作用、动了什么凭据」——best-effort
3. **运行时兜底**（与代码审核无关的最后一道）：子进程 + CPU/内存/时间限额 + 出网走代理可审计

自托管信任模型（dADR-002）下到此为止，不再加重。

**③ 官方适配库 `@omniweaver/channels`**（随镜像分发，属平台代码）：

- 价值：把个人逆向劳动变成公共资产（RSSHub 模式的核心价值，AIHOT 未做到）；douyin 适配一次全用户受益
- 腐烂对策（硬核源适配失效快）：**版本化**（独立升级）+ **失效监控**（渠道采集成功率骤降自动告警）+ **用户可覆盖**（编译器现场生成的新版适配优先于官方旧版）
- 两条腿并行：热门源官方维护（平台代码），长尾源 AI 编译（code_artifacts 入库）

### 5.10 错误分类与请求 trace 📐 待实现（2026-10-25）

当前已实现最小日志：`collection_runs.logs` 保存开始/结束和 `ctx.log`，guest 异常消息会带出到运行错误。完整诊断建议分两层：

**错误分类**（落在 `collection_runs` 或独立 `run_errors`）：

```ts
interface RunFailure {
  phase: 'compile' | 'sandbox' | 'network' | 'http' | 'parse' |
         'output' | 'browser' | 'asset' | 'timeout' | 'auth' |
         'antibot' | 'cancelled';
  code: string;          // HTTP_STATUS_403 / NETWORK_DENIED / INVALID_JSON ...
  message: string;       // 截断 + 脱敏
  retryable: boolean;
  httpStatus?: number;
  url?: string;          // 只保留 origin + path，query 脱敏
}
```

映射原则：DNS/私网拒绝 → network/non-retryable；TLS/连接失败 → network/retryable；401/403 → auth/antibot；429 → rate_limit/retryable + Retry-After；5xx → http/retryable；schema 不符 → output/non-retryable；超时 → timeout/retryable；取消/重启 → cancelled。

**请求 trace**（独立表或运行记录内 JSONB，二选一）：

```sql
collection_run_events(
  id, run_id, seq, at, kind, method, url, status,
  bytes, duration_ms, error_code, detail jsonb
)
```

- 捕获点：HTTP broker 每次请求、浏览器 goto/命令/网络响应、资产下载、输出校验。
- 上限：单次运行 100 条 / 1 MiB；不存 Cookie、Authorization、完整响应体；URL query 默认脱敏。
- 用途：前端运行详情时间线、AI 自修复输入、调度器按错误类型退避。
- 反爬信号映射到 `antibot`：403/429/503、Cloudflare challenge 标记、登录重定向、空正文、来源 JSON errno；连续命中触发指数退避/停用告警，不自动破解验证码。

---

## 6. 支柱二：工作流动态引擎

### 6.1 定位 📐 用户定稿（2026-10-22）

引擎能够**生成前后端代码、对数据库进行修改**，因此 AIHOT 那些强有力的数据分析与展示（事件聚簇、热度、时间线、日报）在本平台上**不是写死的功能，而是一组预设工作流**——出厂自带、可删除、可修改、可克隆。最终生成的**页面本身也是动态的**（入库，AI 可修改）。

### 6.2 概念模型：工作流 → 数据集 → 页面

```
工作流（可删改/克隆）
  └─ 以 publish 节点结尾，声明三样东西：
       ① 数据集名（如 "events"、"hot_ranking"、"daily_star_chart"）
       ② 输出 schema（zod：每行字段）
       ③ 索引键（哪些字段要排序/过滤，如 heat、event_time）
     → 运行时行写入 dataset_rows（jsonb + 索引键列，按声明自动维护索引）
     → 每次运行 = workflow_runs 一条记录（溯源到任务、工作流标识和代码哈希；不保存历史源码）

页面（可删改/克隆）
  └─ 页面 = 数据集的视图绑定：
       事件时间线页 = view(events, layout: "timeline", group_by: "story")
       热榜页 = view(hot_ranking, layout: "ranked_list")
     两种页面形态：
       a. schema 页（默认）：组件树 + 数据集绑定（平台组件渲染，安全）
       b. 代码页（escape hatch）：AI 生成的页面代码，入库 + 沙箱 SSR 渲染
     → 改页面 = 改绑定/布局/代码；改数据 = 改工作流。两者解耦
```

**AIHOT 功能 → 预设工作流包**（出厂模板，全部可删改）：

| AIHOT 功能 | 预设工作流 | 产出数据集 |
|---|---|---|
| 事件聚簇 | on_items → 召回 → 批量裁决 → publish | events |
| 热度榜 | cron → 窗口计算 → publish | hot_ranking |
| 每日星图 | cron → 从 events/hot 选取 → 编排 → publish | star_chart |
| 个性化过滤 | on_items → 用户修改的过滤节点 → publish | … |

**修改语义**：改 prompt/阈值/模型 → 下次运行生效；历史数据可跑"重建"重投影；**删除工作流 → 数据集冻结**（页面显示最后状态或清空，不级联摧毁其他数据集）；克隆工作流改造 → 产出新数据集 → 新建页面绑定。

### 6.3 节点模型（❓ 详细设计待定）

```
内置节点（平台提供）：
  触发类：on_items_collected / cron / manual / webhook
  处理类：filter(规则|LLM) / enrich(AI 加工) / transform / dedupe /
         route(分支) / aggregate(事件聚簇★) / notify / store
  代码类：code(TS 片段，AI 可生成，走与采集插件相同的审核/白名单机制)
  agentic 节点（有界）：deepdive(预算内自主调研，输出 schema 约束)

用户扩展：
  自定义节点 = AI 生成的处理函数，与采集插件同套安全模型（域白名单/审核）
```

### 6.4 动态代码执行引擎 ❓ 隔离方案未定（候选见 §11.5）

> **2026-10-25**：当前先验证采集器沙箱，暂不锁定通用执行引擎。下列执行档位是早期候选，不能据此认为有 IO 就必须把用户代码放到完整 Node 环境；IO 可以通过宿主的受控 SDK 桥接。最终分级取决于真实功能与依赖兼容性测试。

**需求**：从 DB 加载代码工件 → 转译 → 沙箱执行 → 产物落库。三种代码类型对应不同执行档位：

| 代码类型 | 能力需求 | 执行档位 |
|---|---|---|
| 纯函数（抽取/变换/评分代码，无 IO）| 只算数 | **密封执行**（进程内沙箱：内存上限 + deadline 中断器，物理上无副作用）|
| 采集插件（浏览器 + 域白名单网络 + 流式产出）| Playwright + 网络 | **子进程池**（域白名单代理 + 超时/内存上限/可杀）|
| 工作流代码节点 | 纯变换居多 | 密封执行（需要 SDK 能力时升子进程）|
| 页面 SSR 代码 | 只读数据集 API | 子进程（ctx 只读、无凭据）|

**效率结论（已论证）**：代码从 DB 加载 + 转译的开销（~1ms 查询 + 5-20ms 转译，按 content_hash 缓存后≈0）相对浏览器渲染（2-10s）和 LLM 调用（1-15s）**忽略不计**。

**候选隔离技术**（❓ 未定，调研备查）：vm2 已废弃勿用；node:vm 非安全边界；Node Permission Model 当座椅belt；**quickjs-emscripten**（WASM 密封执行，最强进程内隔离，~5-15ms/次）；**isolated-vm**（V8 Isolate，最快，维护模式）；**子进程隔离**（最实用，需 IO 时唯一选择）。业界共识：真正的隔离边界 = 引擎分离或进程/OS 级。

**SDK 白名单边界（硬约束）**：生成代码只允许 import 平台 SDK + 白名单库（esbuild 转译时校验）；**缺原语 = 提 SDK issue（改内核），而不是让 AI 引第三方包**。

### 6.5 数据存储 ❓ 未决（核心张力记录）

**张力**：工作流产物是动态的（用户随时加评分/改展示），但事件页、时间线、热度榜需要可查询的强结构（§8 AIHOT 能力基准）。

**候选方案**（❓ 未定）：
- **方案 a：数据集投影模型**——所有工作流产物统一入 `dataset_rows(dataset_id, row_id, data jsonb, sort_keys jsonb)`，按声明自动维护表达式索引；页面查数据集。优点：完全动态；缺点：跨数据集关联查询弱
- **方案 b：预设工作流产强表**——预设工作流（聚簇/热度）的产出写平台定义的强 schema 表（story/fact/signal/heat，AIHOT 已验证），用户自定义工作流产 jsonb。优点：事件页/热度是 SQL 级体验；缺点：预设工作流的结构变更需要平台迁移
- **方案 c：混合**——平台预设的工作流产出走强表（随内核版本演进），用户自建工作流产 jsonb 数据集

❓ 待定。倾向先实现 c（预设工作流包用强表保证开箱体验，用户自定义走 jsonb 数据集），随实际使用再调整。

---

## 7. 支柱三：AI 能力输出

### 7.1 载体 📐 MCP + Skills 互补（❓ 最终组合待定）

- **MCP Server**（能力层）：把平台能力暴露为标准工具。工具集候选：
  `compile_source` / `preview_source` / `commit_source` / `check_login_status` / `update_workflow` / `generate_page` / `diagnose_source` / `query_events` / `suggest_sources` / `trace_origin`
- **Skills**（知识层）：面向特定 Agent 的操作手册包——把"如何给某行业配信源、如何调评分标准"写成 skill，封装行业 KnowHow
- **倾向**：MCP 做能力层，Skills 做知识层，互补非互斥。❓ 待定

### 7.2 行业定制的实现路径 📐

行业差异被编码在三处——①信源清单模板 ②筛选标准 prompt ③工作流模板。AI 控制面的价值 = 用户说"我是做黄金交易的"，AI 产出这三件套并部署。

### 7.3 智能任务层（Agent Task Layer）📐 2026-10-19 新增（dADR-012）

**双平面架构**：确定性内核（Data Plane，故意"死"：每条数据固定路径、零 AI、可审计）+ 智能任务层（Intelligence Plane，活：Agent 任务按需触发）。**关键判据：Agent 永远不生产流向用户的数据，只生产改变内核行为的工件（新信源/新工作流/事件标注），工件必须过验证门才落库。**

**任务类型注册表**（每任务 = 触发器 + 工具集 + 预算 + 提交协议）：

| 任务 | 触发器 | 产物 |
|---|---|---|
| `scout` | 用户指令 / coverage_gap（主题覆盖度巡检）| 候选信源 → 信源编译器 → active/候选池 |
| `trace_origin` | 事件热度超阈值 / 缺一手来源 / 用户点"溯源" | a) 事件标注 origin+代表报道升级；b) 找到值得订阅的源 → 转 scout；c) "来源存疑"标注 |
| `diagnose` | 健康告警 | 诊断报告 → 重编译/配置修正 |
| `evolve_workflow` | 用户行为观察（手动改了 AI 生成的工作流）| workflow 定义更新建议 |
| `coverage_gap` | 周期巡检主题覆盖度 | 盲区报告 → 可触发 scout |

**溯源与信源发现统一**：trace_origin 挖到源头 → 找到值得订阅的源 → 转 scout 编译——追一次新闻，系统永久多一个源。

**三要素**：触发器（用户指令/阈值/健康告警/周期）+ 预算（token/步数/时钟上限，超限降级为报告）+ 提交协议（产物过验证门/审核门才落库）。

**三层活性模型**：① 每条数据：确定性（死，故意）② 每事件/信源：Agent 任务按需（活）③ 整个平台：Agent 持续改写内核配置（活）。

---

## 8. 能力基准：AIHOT 的数据分析与展示（§6 预设工作流要对标的能力）

> 🔍 来源：AIHOT 代码级深读（§13.1）。**这些能力在 OmniWeaver 中全部实现为预设工作流（可删改），而非写死的功能。**

### 8.1 事件模型：story → fact → report（两层）

- 多篇报道判定为「同一事实」（fact）挂到事件（story）下；发展进展只挂故事的**根 fact**（禁止链式生长）；综合稿（roundup）只提及不 founding/joining
- fact 表结构化落库：subject / action / object / conditions / occurred_at（"谁做了什么对什么"）

### 8.2 聚簇算法

- 召回：最近 14 天 live fact 的标题+摘要 embedding + 同 URL + X 回复/引用；无向量服务时降级字符 bigram
- **一次调用判 1:N**：新报道 vs ≤10 个候选 fact 批量裁决（非两两调用）
- **四级关系**：SAME_OCCURRENCE / SAME_STORY / UNRELATED / ROUNDUP（实测优于 yes/no——yes/no 漏一半真合并）
- 分级执行：合并相似度 <0.85 → 第二家 vendor 复核；X 信号 cos≥0.92 直接挂
- **串行执行 + 内存向量缓存**：召回窗口向量常驻 worker 进程，用"串行"换"免向量服务"
- 人工修正永不覆盖；被掏空的故事自动并入迁去处

### 8.3 热度（SQL 级，规则版本化）

```
heat = Σ_participant power(0.5, hours_since_participant_last_report / 24)
-- 窗口 48h；每独立参与者只计一次；heat_prev（6h 前）→ 上升/下降标记
-- 门槛：独立参与者 ≥2 且编辑类 ≥1；behind sources 不计入可比热度（公平性）
-- 规则版本化：heat-v1-48h-halflife24h；热榜预计算存储
```

### 8.4 编辑管线

waitsForPage（只有标题不评分）→ prefilter 宽召回（仅 BLOCK 拦截）→ 双评分串行（第二次命中 provider prompt cache）→ structure 并行 → 写作 → wording mend。

### 8.5 Provider 工程参考

- `chatJson`：zod schema + json_object + fence 剥离 + 控制字符转义 + unparsable 存证
- receipts 会计系统：占位行 + attempt 行 + 预算熔断 + 幂等复用（`reused` 标志）
- 失败分类学：outage / refused / unusable / budget——四类四种处理
- fallbackModel：仅 outage/unknown 切备用

### 8.6 日报（规则化）

每天 08:00 规则汇编（不调模型）：一事一条、最权威报道、近 7 期不重复、进展进正文需"当事方新动作"或"4+ 独立信源"；LLM 只写总述且含条目外名字/数字则弃用。

### 8.7 聚合去重与事件聚簇完整方案 📐 设计已定（2026-10-23，dADR-008 细化）

> 目标两分：**去重**（同一篇文章的多副本，简单且量大）与**聚簇**（不同文章写同一事件，难）。两条线用不同工具，串成一条"从便宜到贵"的漏斗——每关只处理上一关放进来的人。

**五级漏斗（终版）**：

```
新 item 到达
 ① 规范化清洗（纯代码，0 成本）
    URL 去 utm/追踪参数、标题去【】/站点后缀/全半角归一 → 精确哈希比对
    命中 → 丢弃（一字不差转载）
 ② SimHash 指纹（纯代码，0 成本）
    64 位指纹、4×16bit 分段索引（Manku 抽屉原理：距离≤3 必有整段相同）
    候选 = 4 段等值查询 + 汉明距离确认；命中 → 并入原文（搬运/微改转载）
 ③ 向量语义比对（本地嵌入，≈0 成本）
    嵌入表示统一为「标题 + 首段/源摘要，截断 ≤300 字」（新闻倒金字塔，主体/动作/数字在首段）
    pgvector HNSW top-k 近邻（±14 天窗口）：
      ≥0.88 直接并簇 │ <0.75 开新簇 │ 0.75~0.88 模糊带 → ④
 ④ 本地交叉编码器重排（本地模型，0 API 费）
    bge-reranker-base / v2-m3（278M、~1.5GB、多语言、50 候选 ~1.2s，跑在自身 Docker）
    明确像 → 并簇 │ 明确不像 → 开新簇 │ 不确定带 → ⑤
 ⑤ LLM 灰区终裁（唯一花 LLM 钱的关，约占全部 item 的 <2%）
    新 item + ≤10 候选一次调用，四级关系裁决：
    SAME_OCCURRENCE（合并）/ SAME_STORY（关联不合并）/ UNRELATED / ROUNDUP
```

**簇治理三修正**（业界生产经验）：

1. **活跃度窗口**：候选窗挂在簇 `last_updated_at` 而非固定 14 天——持续发酵的故事（战争/庭审）不碎成"第 1 周簇 + 第 5 周簇"，休眠超窗才退出候选池（Bloomberg NSTM / 聚合器系统设计经验）
2. **防桥接合并**：簇变大后质心漂移会越吸越宽，两个不同事件可能经由边缘文章桥接缝合。对策：新成员需同时通过质心 + 最近 k 个成员比对（多数通过）；簇设半径上限（紧致度阈值），禁止无限膨胀（AWS FSI 生产系统教训：全量重算式 DBSCAN 11 万条时 >3 分钟不可用，增量+质心才实时）
3. **结构化信号辅助**：入库时抽取实体/数字/日期做 blocking key——纯语义嵌入会聚出"11 个俄乌战争变体"（StoryChase 实测教训），结构化信号同时是对冲 ④ 重排器实体交换盲区的手段（实体不一致 → 强制进 ⑤）

**簇代表与纠错**：代表（时间线头条）按启发式选——权威源 > 原创非转载 > 内容完整 > 新鲜度，随簇增长重评（早期快讯被后续权威全文顶替）。阈值总原则：**偏向精度**（两个事件缝成一个比一个事件显示两条更尴尬）；用户手动合并/拆分是最终纠错路径，人工修正永不被自动覆盖（承 AIHOT）。

**存量回填**：SimHash 计算毫秒级/条、10 万条回填分钟级（哈希 → 建 4 段索引 → 按段分组成对确认 → 并查集成簇）；真正的成本在 embedding 回填（一次性）；之后全增量，单条判重毫秒级。

**嵌入与召回双路径**（❗否决"LLM 概要前置"：需全文 → 循环依赖 + 为 60% 转载逐条抓页 + 成本前置。免费提取式做判重，付费 LLM 摘要做检索，各取所长）：

- 入库判重 = 提取式表示（标题+首段，免费）；抓到全文后**渐进式升级**：全文重嵌 + tsvector 全文索引（检索表示）
- 事后相关内容查询三路：**簇成员主键关联（主路径，入库时归属已定，100% 召回）** + BM25 全文（捞实体/数字漏网）+ 全文向量（捞措辞完全不同的深度报道），RRF 融合

**成本模型（日增 1 万 item）**：

| 环节 | 手段 | 月成本 |
|---|---|---|
| ①② | 纯代码 + PG 索引 | 0 |
| ③④ | 本地 bge-m3 / bge-reranker | 0（吃自身 Docker CPU/内存）|
| ⑤ | 小模型（Gemini Flash-Lite 级）+ Batch API（-50%）+ prompt 缓存 + 判定记忆化（pair-hash 永不重复裁决）| **¥1~5** |
| 降级开关 | LLM 层可整体关闭 → 纯向量聚簇（粒度粗但可用）；双嵌入交叉验证可再砍一半灰区进 ⑤ | 0 |

> 每删一层的代价：删②→转载全堆语义层、LLM 费 ×10；删④→模糊带全进 LLM、费 ×10；删③→措辞不同的报道永远聚不拢（RSSHub/AIHOT 天花板）；删⑤→误判率升但可接受（降级模式）。**LLM 是可选项不是依赖。**

**数据模型（概念 4 表）**：`articles`（含 SimHash、语义向量、实体标注）/ `events`（代表、质心、活跃时间、半径）/ `event_members`（归属 + 判定方式：精确/指纹/语义/重排/LLM）/ `judgments`（pair-hash 裁决缓存）。

**与 AIHOT 的差异**：AIHOT 全量嵌入（它反正要嵌入聚簇）+ 内存暴力余弦 + 串行——规模可控下成立；OmniWeaver 信源开放、量不可控 → 用分段索引/重排层/并发放弃其串行瓶颈（AIHOT 自认 grouping 单机瓶颈），但**沿用其批量 1:N 四级裁决**（实测有效）与 content_hash→revision 修订追踪（"文章更新"与"又来一篇一样的"天然分开）。

### 8.8 时间轴（📐 对标 AIHOT 第二能力，2026-10-23 设计定稿）

**时间语义（照抄 AIHOT，源码证实 materials.ts `TimelineDecision`）**：

- 三原始时间戳：`published_at`（源声称发布时间）/ `discovered_at`（平台发现时间）/ `source_updated_at`
- **`timeline_at` 是决策值不是原始值**：正常直播文章 = discovered_at（位置 = 平台看到它的时间，直播流不被扰动）；backfill 老文（发现时已过期或源无时间）= published_at（老文回到历史位置而不冒充最新）
- backfill 标记隔离：补采文章不参与热度、不触发推送（"not live"）
- content_hash → revision：文章更新与重复条目天然分开（§8.7 已采用）

**渲染规则**：

- **折叠成事件卡，锚定首次出现**：事件簇 → 一张卡，锚点 = 簇内最早成员时间；后续跟进不顶位（✅ 用户确认 2026-10-23：首次出现更重要，后续变化少且不重要——不做双锚点排序、不做卡片动态增量徽标）
- 卡片 = 代表文章（§8.7 启发式）+ 聚合信息（报道数、"另外 N 家也报道了"，event_members 一次 GROUP BY）
- **故事线程化**：同一 story 的事件卡用线程线连接（连续剧可视化）——story 不只在事件页存在，时间轴上看得出脉络
- **个人视角优先**：默认过滤集 = 用户订阅信源 + 追踪故事（watchlist）；全网公共流为第二 tab——与 AIHOT 编辑视角公报的本质差异
- 工程细节（AIHOT 实测照抄）：cursor 分页 (anchor, gk) 复合键、日分组二分计数（北京时区）、结果 5s 缓存、下架召回后重算

### 8.9 实体与关联图谱层（📐 2026-10-23 设计定稿，dADR-019）

**动机（用户需求）**：横向关联（同期相似事件："Claude 发布新模型" ↔ "OpenAI 发布新模型"——不能聚成一簇但要互相找到）+ 纵向关联（同实体历史链："OpenAI 之前发了什么模型"——实体时间线天然成链）。

**关键认知**：聚簇偏精度（错合并很尴尬），**关联偏召回**（不合并内容，错边无害只是推荐不准）→ 关联层可以做得激进。

**两档实体抽取**：

| 档 | 时机 | 手段 | 产出 |
|---|---|---|---|
| 1 | 入库（免费）| 正则 + 词典 + 轻量 NER 扫标题/首段 | blocking key + 粗实体（§8.7 已有）|
| 2 | 聚簇后（LLM，LightRAG 式）| 在**事件级摘要**上抽实体+关系 | 规范实体表（别名归一）+ 实体关系边 + 摘要 |

- 第 2 档便宜的原因：聚簇是分水岭——❌ 每篇文章抽一次（10 篇同事件 = 10 次重复）；✅ 每个事件摘要抽一次（去重后的产物，量小密度高）
- 事件摘要一鱼三吃：嵌入升级（§8.7）/ 实体关系抽取（本节）/ AI 筛选日报（原有工作流）
- 别名归一是难点（"GPT-5"/"OpenAI 新模型"/"奥特曼宣布" → OpenAI + 模型发布）：嵌入相似度聚别名 + LLM 裁决新别名
- 抽取 prompt/schema 直接参考 LightRAG 开源实现（MIT，经大量使用验证）

**关联边两步走**：

1. **确定性边打底（免费）**：新事件入库后，近 30 天内共享关键主体实体的其他事件 + 事件代表向量相似 0.65~0.85 中段（低于聚簇线——太像的已被聚簇处理，该区间正是"相关但不同"）→ 写入 `event_relations` 候选边
2. **LLM 语义标注按需（付费但极小）**：用户打开事件页时对 ~10 条候选边一次批量标注（竞品同类动态 / 同主题不同侧面 / 前序事件 / 后续进展 / 因果关联）→ 缓存；夜间批处理只算高热事件

**展示**：事件页「相关事件」（横向）+「该主体此前/此后」（纵向）+ 实体页（该主体全部事件时间线）；**时间轴不塞关联**（保持简洁，✅ 用户确认）。

**LightRAG 定位结论（❗2026-10-23 定稿）**：

- ❌ **不作数据层/骨架**——三重错位：①成本模型相反（它每文档过 LLM + gleaning，我们每事件摘要一次）②存储主权冲突（自带 KV/图存储，违反 dADR-014 资产必须在 DB、工作流需 SQL 可查）③查询模式错位（它擅长开放多跳问答，我们 80% 关联需求 = SQL join 精确回答）
- ✅ **数据主权在 DB**（entities / event_relations / 事件摘要），LightRAG = 按需从 DB 重建的**只读检索索引副本**（MCP 工具或工作流可选节点）——不想用就删，资产无损
- ✅ **Phase 2 触发判据**：MCP 工具调用回答用户问题经常 >5~6 轮时引入图 RAG。届时消费侧功能：对话式问情报库 / 溯源与传播链分析（trace_origin）/ 专题深度报告 / 筛选标准接地（用户显式规则引用历史事件时召回参照簇——服务显式标准，符合 dADR-013）
- 白嫖点：抽取 prompt/schema（MIT）+ 增量更新（不全量重建）思路

**数据模型**：§8.7 四表 + `entities`（实体+别名）/ `event_entities`（事件↔实体）/ `event_relations`（from/to/类型/分数/来源：确定性 or LLM）。隐藏收益：这张关联图 = 将来"话题完整脉络"专题页的原料（工作流直接消费，如"2026 大模型发布竞赛"）。

---

## 9. 数据模型（未决）❓

**张力**：工作流产物是动态的（用户随时加评分/改展示），但事件页、时间线、热度榜需要可查询的强结构（§8）。

**候选方案**（❓ 待定，见 §6.5）：
- **a：数据集投影模型**——统一 `dataset_rows`，jsonb + 声明索引；页面查数据集
- **b：预设工作流产强表**——story/fact/signal/heat 强表（AIHOT 已验证），用户自定义工作流产 jsonb
- **c：混合**——预设工作流产出走强表，用户自定义走 jsonb 数据集

倾向 **c**（预设工作流包用强表保证开箱体验，用户自定义走 jsonb 数据集），随实际使用调整。核心不变式：**采集锚点 `items` 恒定强 schema**——它是所有溯源的起点。

---

## 10. 部署与演进运行模型 ✅ 方向已定（dADR-014/016）/ 🔄 细节待定

### 10.1 核心原则：自进化的对象必须是「数据」，不是「代码」

不可变基础设施：镜像里的东西永远不变，所有会变化的东西外置到持久层。**OmniWeaver 的自进化产物（插件/工作流/页面/评分标准）作为当前内容保存在 DB，不依赖镜像里的代码文件——所以「Docker 里代码改不了、重启就丢」的矛盾在本架构下不存在。** 历史代码版本管理已取消（§4.1）。

三类「会变的东西」分层存放：

| 会变的东西 | 存放位置 | 重启/升级后 |
|---|---|---|
| 进化产物（插件/工作流/页面/评分标准，仅当前内容）| Postgres（`code_artifacts` 等）| ✅ 无损。worker 每任务从 DB 加载当前内容；修改后续任务生效 |
| 运行状态（浏览器 profile/cookie/下载视频）| 持久卷 | ✅ 无损（douyin-monitor 教训：data/ 必须挂载）|
| 内核代码（SDK/节点实现/聚合算法）| 镜像，只经 CI/CD 构建 | 唯一"改代码"通道，应该慢、应该过人工 review——内核变更 ≠ 自进化 |

### 10.2 成熟度分层（外行只感知第 0 层）

| 层 | 内容 | 谁感知 |
|---|---|---|
| **第 0 层（默认，全自动）** | `docker compose pull && up -d` 一条命令；平台初始化当前 schema + 全量插件 fixture 回归；失败插件**自动禁用（降级运行）**后台红绿灯提示；当前状态备份（开发期 schema 为手工执行） | 所有人 |
| 第 1 层（可选）| 当前状态导出备份，用于部署恢复 | 进阶用户 |
| 第 2 层 | 构建新镜像 | 项目维护者 |

**设计原则：复杂度从用户面前挪进平台内部。** 外行不需要会部署，只需要会看红绿灯。

### 10.3 反模式清单

1. AI 写 `/app` 目录（重启丢失 + 破坏不可变 + 无法审计 + 多机不同步）
2. 无卷的 SQLite/Redis（状态蒸发）
3. prompt/评分标准硬编码进镜像（自进化瘫痪）
4. 依赖容器可写层存状态（`compose down/up` 即丢失）
5. 要求外行搭 GitOps/CI 流水线（门槛过高，dADR-016 否决）

### 10.4 注意事项（douyin-monitor 实测）

Playwright persistent context 排他（单 worker）；`data/` 必须持久卷；官方 Docker 镜像无 Chrome；服务必须加反代鉴权（登录二维码接口不能裸奔）。

---

### 10.5 当前项目模块结构（2026-10-25）

采用 npm workspaces，模块独立、初期一个后端服务。workspace 包是开发组织单元，不等于用户应用包或独立微服务。

- `packages/runtime`：通用 TS 编译、QuickJS/WASM、能力消息桥接、限额和取消；不依赖采集 SDK、业务 schema 或数据库。
- `packages/collector-sdk`：`contracts` 采集契约，`guest` 沙箱调用接口，`host` HTTP/HTML/媒体/浏览器/RSS/日志实现。与 runtime 通过采集引擎组合，不相互导入。
- `packages/collector-engine`：统一数据源、执行协调、输出校验、调度和存储接口；依赖 runtime 与 collector-sdk。
- `apps/server`：HTTP API、PostgreSQL 持久化、schema 校验和启动组装；同时承担当前调度器宿主。
- `apps/web`：采集工作台，提供数据源、内容、运行记录及手动运行/启停；本地 Vite 代理连接 API。

跨模块使用公开 exports；`npm run check` 验证类型和导入边界。PostgreSQL 表为 `sources`、`collection_runs`、`collected_items`、`source_secrets`；`collection_runs.logs` 保存运行日志，代码只保留当前内容。**数据库没有迁移链**：`apps/server/schema.sql` 是当前结构，`npm run db:schema` 只用于空库/测试初始化，开发期表结构变化直接改库；服务启动只校验表是否存在。采集/编辑的互斥放在单进程内存中；启动时将遗留 running 日志标为 interrupted，不依赖数据库租约；失败等下个周期。新建源默认关闭自动调度，可手动运行；修改代码/配置/权限先试跑再替换。

运行和 API 说明见 [docs/development.md](./docs/development.md)。集成测试使用 PGlite 执行同一套 PostgreSQL SQL；Docker 服务未启动，真实容器构建和 PostgreSQL 驱动连接仍待部署验证。DNS/Fake-IP 兼容问题按用户指示暂缓。

---

## 11. 候选选型记录（❓ 全部未定案）

> 状态约定：本节仅记录调研结论与当前倾向，**一律未定案**；定案后移入 dADR。

### 11.1 语言 📐 倾向 TS 全栈（未定案）

倾向理由：① schema 单一来源（zod 贯穿 LLM 结构化输出/后端校验/MCP/前端表单）② 采集层 Crawlee 成熟 ③ LLM 编排甜蜜区（Vercel AI SDK generateObject）④ 前端必为 TS。保留：Python（本地 ML/量化侧独立项目）；Rust（采集内核重写备选）。
未定案因素：工作流引擎若需重度 ML 节点可能引入 Python sidecar。

**加强论据（2026-10-22）**：TS 工具链正在经历性能军备竞赛——微软 TS 7.0（Go 重写，快 10x）→ TS 7.1 beta（再快 2.5x）→ Cloudflare+VoidZero 发布 **tsrs**（TS 编译器 Rust 移植，比 TS 7.0 快 8x/省 70% 内存，与 TS 官方团队协作非 fork）。背后的投入方向正是「AI 大量生成 TS 代码 → 快速校验 → 沙箱运行」——与本平台信源编译器的场景完全一致。选 TS 作为「被生成代码的语言」站在了生态投入的主航道上。

### 11.2 采集引擎与浏览器栈候选（❓ 未定）

> **勘误（2026-10-22）**：早前「Patchright/Camoufox 仅 Python、TS 无等价物」的结论**有误**——两者均有官方 JS 客户端，TS 侧反爬能力无降级（调研详见 §13.6）。

| 组件 | 语言 | 定位 | 备注 |
|---|---|---|---|
| Playwright（Node 版）| TS | 浏览器驱动主力 | **参考实现本体**（Python 版是其包装，跨进程序列化开销）|
| Crawlee | TS | 爬取编排层：RequestQueue / SessionPool / 指纹轮换 / 自动扩缩 | 引擎底座候选（dADR-004），不自研 |
| Patchright | TS/Py 双 | Playwright 隐身补丁（运行时加固）| npm 官方版，活跃维护 |
| camoufox-js | TS | C++ 引擎级指纹拦截的 Firefox 构建；`Camoufox()` 直接返回 Playwright 实例（Juggler 全量 API）| 内置人类鼠标轨迹 + BrowserForge 指纹轮换 |
| Obscura | Rust | ~30MB 无头引擎，内置 stealth，CDP 接入（`connectOverCDP`）| 大批量轻量抓取档；CDP 兼容模式下部分 Playwright 高级 API 降级 |
| got-scraping | TS | HTTP 层 TLS 指纹模拟（curl_cffi 对位，Crawlee 团队出品）| 静态/接口采集主力 |
| crawl4ai | Python | — | douyin 实测捕获不稳定（§5.8）|
| spider-rs | Rust | 高性能抓取（Phase 2 采集内核重写备选）| dADR-001 保留路径 |
| playwright-extra | TS | ❌ 勿用 | 2023-03 起失修 |
| pydoll / Botright / Scrapling | Python | 行为模拟 dark-art | 无 TS 对等；经 browser-provider 侧车道兜底（§5.5）|

**browser provider 三档梯队**（热插拔，统一由 `ctx.browser` 注入）：**Obscura（轻量高并发）→ Patchright（常规隐身）→ camoufox（高对抗）**。

### 11.3 反爬与验证码策略 📐 分层防御已定（2026-10-22）

不单点依赖，四层：

1. **让挑战不发生**（性价比最高）：持久化 session profile（回访老用户 vs 每次裸奔）+ BrowserForge 指纹一致性 + 住宅代理 + 节奏控制；优先静态/接口采集，不跑 JS 的页面没有行为分
2. **行为模拟按需启用**：采集多为只读浏览、无行为序列可言；仅交互重场景（登录后翻页/搜索/滑动加载）开 `humanize: true`（**默认关**，避免拖慢全部采集）——camoufox 内置人类鼠标轨迹；Chromium 侧 ghost-cursor（贝塞尔鼠标）+ 打字抖动 + 滚动节奏
3. **验证码检测 → 分流**（**引擎级机制，非插件职责**）：
   - 检测：URL/DOM 特征（实测信号见 §5.8 风控处置）
   - 登录类 → **LoginBroker 人工通道**（扫码/验证码推送到 Web + MCP 图像块），不破解
   - 数据访问类（Cloudflare Turnstile 等）→ **可插拔 solver 接口**接第三方打码服务（CapSolver/2Captcha 等，用户自选，不硬编码）
4. **不做**：OCR/ML 自研破解、账号矩阵养号——维护成本高且封号风险转嫁部署者，违背 dADR-002 自托管信任模型

### 11.4 LLM 编排候选（❓ 未定）

- Vercel AI SDK（generateObject + zod，12.6M 周下载）
- LangGraph.js / Mastra（重量级编排）
- 直接 API + 自研薄层
倾向：Vercel AI SDK 或自研薄层（本项目 LLM 调用模式固定：schema 化 JSON 输出，不需要重框架）。

### 11.5 动态执行隔离候选（❓ 未定）

| 候选 | 隔离强度 | 性能 | 适用档位 |
|---|---|---|---|
| quickjs-emscripten | 最强（WASM 封死）| ~5-15ms/次 | 密封执行（纯函数）|
| isolated-vm | 强（V8 Isolate）| ~2-5ms | 高频热点（维护模式，慎用）|
| 子进程（Node + Permission Model + 代理）| 进程级 | ~50-150ms 冷启 | IO 型（采集/SSR）|
| Piston / e2b | 容器级 | 重 | 多语言/多租户才需要 |

### 11.6 队列 / Embedding / Web 框架（❓ 未定）

- 队列：BullMQ（+Redis）vs pg-boss（复用 PG）——倾向 pg-boss 减组件
- Embedding：API 型 vs 本地 bge-m3（影响部署规格）
- Web：Next.js 一体 vs Hono + React 分离 vs 沿用现有 Vite 脚手架

---

## 12. 倾向性决策记录（dADR）索引

> ⚠️ dADR 表示**当前倾向**而非定案，均可推翻；推翻时更新本表并在 §14 记录。

| dADR | 当前倾向 | 状态 | 落选/备选 |
|---|---|---|---|
| dADR-001 | 第一阶段采用 TypeScript + Node，后续专用组件按需选择语言 | 第一版已使用（2026-10-25） | Python（schema 双写）、Rust（生态薄，保留为采集内核重写备选）|
| dADR-002 | 安全模型 = 不可信生成代码 + 受控 SDK；先以采集器验证轻量沙箱（§5.5/§13.9） | 📐 路线已认可，具体沙箱待验证（2026-10-25 更新） | 原“自托管信任 + 域白名单 + 凭据加密”不足以覆盖第三方恶意代码；虚拟机方案部署偏重 |
| dADR-003 | 域名注册暂缓 | 📐 倾向 | NovaFeed（查重最优未选）|
| dADR-004 | 采集引擎倾向 Crawlee（候选未定案，§11.2）| 📐 倾向 | crawl4ai（douyin 实测捕获不稳定）；自建四件套（长尾维护成本高）|
| dADR-005 | 采集模式 = AI 编译期产物 + 确定性运行时 | 📐 倾向 | AI 运行时抽取（贵）；人工 selector（无法 100% 无代码）|
| dADR-006 | 插件准入 = 样本回归 + 独立 LLM 审核（交叉模型）| 📐 倾向 | 仅人工审核；仅自动验证 |
| dADR-007 | 动态认证 = DB 驱动 + 通用宿主 SDK + 组合交互双通道 | 📐 实施设计（2026-10-29，见 §5.7） | 站点宿主 provider、逐登录方式改 SDK |
| dADR-008 | 聚合去重 = 五级漏斗（规范化→SimHash 分段索引→向量→**本地重排**→LLM 灰区终裁）+ 簇治理（活跃窗/防桥接/半径上限）+ 簇成员召回（§8.7）| 📐 倾向 | 纯 LLM 聚类；纯向量；纯标题匹配；指纹-only |
| dADR-009 | 工作流引擎 = 自研轻量 DAG 解释器 | 📐 倾向 | 嵌入 n8n、Temporal |
| dADR-010 | AI 控制面 = MCP（能力层）+ Skills（知识层）互补 | ❓ 未定 | 仅 MCP / 仅 Skills |
| dADR-011 | 工作流编辑 = Workflow as Code, AI as Builder（不做拖拽画布）| 📐 倾向（2026-10-19，Flowise EOL 触发）| 拖拽画布为主编辑 UX（Flowise 形态，已证伪）；纯 Agent 运行时 |
| dADR-012 | 双平面架构 = 确定性内核 + 智能任务层（Agent 只产工件不产数据流）| 📐 倾向 | 纯 Agent 运行时；固定管线塞 LLM 节点 |
| dADR-013 | 个性化 = 用户显式修改筛选标准（AI 辅助），不做行为画像/隐式反馈 | 📐 倾向（2026-10-22）| auto-news 式 user_rating 行为闭环 |
| dADR-014 | 部署 = 不可变镜像 + 进化状态外置（产物进 DB/卷）| 📐 倾向 | AI 写容器内代码文件；有状态镜像 |
| dADR-015 | 用户自定义评分 = 注册表 + 度量结果表（指标即数据，非 DDL）| 📐 倾向 | 每评分一列；换 NoSQL |
| dADR-016 | 部署复杂度 = 平台自动化优先，GitOps 降级为可选备份 | 📐 倾向 | 要求用户搭 GitOps/CI 流水线 |
| dADR-017 | 页面 = 数据集视图绑定 + 代码页 escape hatch（页面入库，AI 可改）| 📐 倾向（2026-10-22）| 拖拽建站；硬编码页面 |
| dADR-018 | IO 收口 ctx；工具库兼容性、共享或独立依赖环境随沙箱实验验证（§5.9）| ❓ 运行时与依赖模型重新待定（2026-10-25）| 早期“纯计算任意引入 + 每插件独立依赖”不作为当前实验前提；不开放任意宿主 IO |
| dADR-019 | 事件关联与图谱 = DB 结构化资产（确定性边打底 + LLM 按需标注，两档实体抽取）；LightRAG 类图 RAG = Phase 2 消费侧可选索引副本，数据主权在 DB（§8.9）| 📐 倾向（2026-10-23）| LightRAG 整体作数据层（成本/存储/查询三重错位）；预装图 RAG（过早设计）|
| dADR-020 | 生成代码仅保存当前内容；修改验证通过后替换；取消历史版本、版本切换和代码回滚（§4.1/§5.4）| 用户 2026-10-24 明确 | 每段代码维护完整版本历史及可回滚执行环境（复杂度过高）|
| dADR-021 | npm workspaces 模块化后端：runtime + collector-sdk + collector-engine，apps/server 组装；统一数据源模型（§5.1/§10.5） | 用户认可，第一版实现（2026-10-25） | 单一大模块；提前拆微服务；按渠道建立不同数据源结构 |

---

## 13. 外部参考与已验证原型

### 13.1 AIHOT 代码级深读（🔍 2026-10-22，克隆于 refs/AIHOT）

**技术栈（代码证实）**：Node 24 直跑 TS + Fastify + PostgreSQL + pg-boss；monorepo（apps/web + packages/backend 领域模块 + industry 行业包 + site 品牌包）；64 个迁移、28 个 prompt。

**事件模型：story → fact → report（两层）**——发展只挂根 fact（禁链式）；综合稿只提及不 founding/joining；fact 结构化落库（subject/action/object/conditions/occurred_at）。

**聚簇（events/group.ts，串行 concurrency=1）**：14 天向量召回（无向量服务降级 bigram）→ **一次调用批量裁决 1:N**（≤10 候选）→ **四级关系** SAME_OCCURRENCE/SAME_STORY/UNRELATED/ROUNDUP（实测优于 yes/no）→ 相似度 <0.85 第二家 vendor 复核 → 人工修正永不覆盖；**向量常驻 worker 内存**（用串行换免向量服务）。

**热度（events/hot.ts，SQL 级）**：`heat = Σ_participant 0.5^(hours/24)`，48h 窗口，独立参与者只计一次，heat_prev(6h 前) → 上升标记；behind sources 不计可比热度；规则版本化 + 热榜预计算存储；门槛独立参与者 ≥2 且编辑类 ≥1。

**编辑管线（editorial/analyze.ts）**：waitsForPage → prefilter 宽召回 → 双评分**串行**（第二次命中 provider prompt cache）→ structure 并行 → 写作 → wording mend。

**Provider 工程（providers/llm.ts + receipts.ts，最值得抄）**：`chatJson`（zod + json_object + fence 剥离 + 控制字符转义 + unparsable 存证）；解析失败 `rejectReceivedResponse` 落库并区分 finish_reason=length；**fallbackModel 仅 outage/unknown 切换**（refused 不切）；熔断器按 provider 记健康；**receipts 会计系统**（占位行 + attempt 行 + 预算熔断 + 幂等复用 `reused` 标志）；失败分类学 outage/refused/unusable/budget。

**任务编排（jobs/content.ts，pg-boss）**：extract→analyze→group 状态机；singletonKey=articleId 防重复；priority live>history；sweep 兜底重排；deploy 重启不算文章失败（复用已结算 receipt）；并发 analyze 6 / extract 4 / group 1。

**prompt 工程**：28 文件按职责命名；**promptVersion = 内容哈希**（改后新资料按新版判断，已判不重算）。

**弱点**：grouping 串行单机瓶颈；无声明式采集（手写 selector，信源固定）；双评分依赖 provider prompt cache；付费依赖（SocialData/Dajiala）。

### 13.2 auto-news 源码深读（🔍 2026-10-19，refs/auto-news）

架构：Airflow DAG + run_id 目录 JSON 文件为步骤间接口；Operator 抽象（pull/dedup/score/summarize/rank/push/createStats）。

- **双层评分漏斗**：Milvus 向量相似度初筛（对用户历史高评分 item，免 LLM）→ ≥4 才进 LLM 排名
- **user_rating 反馈闭环**（⚠️ OmniWeaver 不采纳，dADR-013）：Notion 打分 → embedding 入 Milvus → 影响未来评分
- LLM 结果 Redis 缓存（7 天 TTL）；per-item 容错；createStats 漏斗计数；embedding 集合按天分片；长文 map-reduce 摘要
- 局限：dedup 仅 URL/ID 级；无事件聚簇/热度；绑定 Notion；LLM 输出无 schema 强制；Airflow 依赖重

### 13.3 douyin-monitor 原型（🔍 端到端已验证）

位置：本地 `douyin-monitor/` 原型目录。完整踩坑与技术事实见 §5.8；旧服务跑在 127.0.0.1:8000（无鉴权，注意处置，见 §15.10）。

### 13.4 沙箱执行调研（🔍 2026-10-22）

vm2 已废弃勿用；node:vm 非安全边界；Node Permission Model 当座椅belt；quickjs-emscripten 最强进程内隔离（WASM 封死，~5-15ms/次，手动 handle 管理）；isolated-vm 最快（V8 Isolate，维护模式）；业界共识：真隔离 = 引擎分离或进程/OS 级。

---

### 13.5 工具链 watchlist（🔍 2026-10-22）

- **tsrs**（Cloudflare + VoidZero + Oxc，2026-10-20 发布）：TS 编译器的 Rust 移植，比 TS 7.0 快 8x / 省 70% 内存（官方早期基准），与 TS 官方团队协作非 fork；npm `install tsrs`，实验性状态（诊断顺序与官方有差异，独立基准未验证）
- **TS 7.1 beta**（微软 Go 版）：已吸收 tsrs 优化，比 7.0 快 2.5x
- **用途映射到 OmniWeaver**：信源编译器验证门的「AI 生成代码 → 类型检查 → 报错回传 → 自我修正」循环，M1 阶段用 **tsc 7.1**（稳定且已很快），tsrs 稳定后切换；Oxlint（可用 TS 类型信息的 lint）可作为 Reviewer 之前的静态检查层
- 观察点：tsrs 诊断输出与官方差异收敛情况、独立基准、稳定版发布

### 13.6 TS 浏览器采集生态调研（🔍 2026-10-22，方案已认可 / 待实测）

**结论：TS 采集能力不降级，反爬与浏览器操作丰富度在关键维度是生态最强档。**

- **Playwright 本体即 TS**：Python 版是官方 Node 驱动之上的包装（每次调用跨进程序列化到 Node driver，实测 50 URL 280s vs 200s）；新特性 npm 先发；能力完全对齐（同内核/auto-waiting/tracing/accessibility tree/网络拦截）
- **camoufox-js**：纯 JS 移植（不调 Python），`npx camoufox-js fetch` 自带浏览器下载至缓存目录；stealth 在**浏览器二进制**里（C++ 引擎级拦截 navigator/WebGL/字体/WebRTC，非 JS 注入），客户端可换——`launchServer()` 可起远程 WS 服务供其他机器/语言连接；指纹一致性靠 BrowserForge 按真实流量分布轮换设备特征
- **Obscura**（29k stars，GitHub anti-detect 类目第一）：Rust 自研引擎 + 内嵌 V8，内存 ~30MB（Chrome 的 1/7）、启动即时、静态页加载 10x；完整 CDP → Playwright `chromium.connectOverCDP` 直连；`--stealth` 引擎级隐藏 webdriver + TLS 指纹模拟 + `isTrusted=true` + 3520 域名跟踪拦截；内置 MCP server
- **协议精度差异**：Firefox 系（camoufox）走 Juggler——Playwright 全量 API 保真；Obscura 走 CDP——兼容模式，goto/evaluate/截图/拦截正常，部分高级 API（完整 tracing 等）降级
- **行业共识**：现代风控（Cloudflare/Akamai/PerimeterX）看 TLS 指纹 + 行为序列 + IP 信誉组合分，**不关心客户端用什么语言**——语言层差异已被抹平
- **避坑**：playwright-extra 失修勿用；vm2 废弃（§13.4）
- **待实测**：三档 provider 基准（内存/并发/隐身效果）、camoufox 在国内高对抗站点的实际表现

### 13.7 聚合去重业界调研（🔍 2026-10-23，支撑 §8.7）

生产系统验证（骨架被证实）：

- **Bloomberg NSTM**（WRSC）：入库在线增量聚簇 + 查询时 HAC 精炼两段式；NVDM 嵌入 + 余弦；亚秒级服务数十万用户——"入库粗聚 + 查询精修"与我们的"簇成员召回"路径兼容，做主题聚合/日报工作流时再借鉴
- **AWS 金融服务新闻聚产**（production blog）：增量式 + 质心表示才实时（全量重算 DBSCAN 11 万条 >3 分钟不可用）；20 篇/秒流式下稳定运行，8.2 万簇池
- **新闻聚合器系统设计**（scaleinterview）：指纹先杀转载洪水、语义层只处理真正独立措辞的少数派 = "the standard design"；SimHash-only 被判"naive aggregator 最常见的失败"（措辞独立→同事件显示两次）；活跃度窗口（`last_updated_at`）、多成员比对防质心漂移桥接、簇半径上限、代表启发式（权威>原创>完整>新鲜，随簇增长重评）、偏向精度原则均出自此
- **交叉编码器系统评估**（2026，clawRxiv 2604.00985/986）：训练目标决定成败——判重目标训练的重排器对否定/数字/时间倒置近零失败；BGE-reranker 对否定(0%)/时间(2.9%)/数字(5.4%)敏锐但**实体交换泄露 33%**、hedging 92% 失败 → ④ 只做子区间裁决，不确定带进 ⑤，实体信号对冲；MS-MARCO 式相关性重排器不可用于判重（topic classifier 陷阱）
- **StoryChase**（工程实录）：纯语义嵌入聚出 11 个"俄乌战争"变体 → 语义+结构化标签（实体/事件类型/时间）多信号聚簇；"该聚的是叙事不是实体"；LLM 分配主题前先 RAG 现有层级（防重复造主题）
- **SCStory（2026 论文）**：通用文章嵌入不含"故事指示性语义"，需自监督持续自适应表示——学术前沿印证"表示质量决定聚簇上限"，等开源实现成熟，watchlist

技术基础：

- **SimHash 分段索引**：Manku et al. (Google) *Detecting Near-Duplicates for Web Crawling*——64 位切 4×16bit，抽屉原理保证距离 ≤3 必有整段相同，查询 O(候选数) 而非 O(n²)
- **成本基准**（2026-10 实价）：Gemini 2.5 Flash-Lite $0.10/$0.40 per 1M、DeepSeek V4 Flash $0.14/$0.28（缓存命中输入 2% 折扣）；Batch API 三家统一 -50%，与 prompt 缓存叠加实测 70-95% 降幅

## References（§13.7/§8.7 来源）

- [NSTM: Real-Time Query-Driven News Overview Composition at Bloomberg](https://lacuna.tiptreesystems.com/work/nstm-real-time-query-driven-news-overview-composition-at-bloomberg/wrk_27a219ef09b553fc414639a9f56bbb05)
- [Near Real-time News Clustering and Summarization for FSI (AWS)](https://aws.amazon.com/blogs/industries/near-real-time-news-clustering-and-summarization-for-fsi/)
- [Design a News Aggregator (system design)](https://scaleinterview.ai/learn/system-design/news-aggregator)
- [When Cosine Similarity Lies: Systematic Failure Modes in Production Embedding Models](https://clawrxiv.io/abs/2604.00986)
- [Do Cross-Encoders Fix What Cosine Similarity Breaks?](https://clawrxiv.io/abs/2604.00985)
- [Teaching AI to See News: From Chaos to Events to Storylines (StoryChase)](https://storychase.co/blog/teaching-ai-to-see-news-from-chaos-to-events-to-storylines/)
- [SCStory: Self-supervised and Continual Online Story Discovery](https://www.nobleid.org/work/w1/20260523/4EE4D999)
- [Cheapest LLM API in 2026: Lowest Cost per Token, Ranked](https://www.linkmodel.ai/blog/cheapest-llm-api)
- [LLM batch API cost in 2026: OpenAI vs Anthropic vs Google](https://llmtest.io/blog/llm-batch-api-cost-2026)

### 13.8 竞品资料（公开能力核对：2026-10-23～24）

以下为本次查阅的官方产品页、文档或公开仓库，支持 §1.3 的比较。公开文档核对不等于实际部署评测；能力可能受版本、套餐和数据访问条件限制。AIHOT 沿用 §13.1 的既有调研。

- **Folo**：[官方仓库 README](https://github.com/RSSNext/Folo)。记录多种内容阅读、RSSHub 接入、AI 摘要、Timeline Summary、AI Tasks 和 Actions 的过滤、通知等能力。
- **Inoreader**：[功能及套餐页](https://www.inoreader.com/pricing)。记录 Web feeds、Track changes、Rules、Filters（含重复内容过滤）、Intelligence 报告等能力。
- **Feedly Market Intelligence**：[产品页](https://feedly.com/market-intelligence) / [套餐页](https://feedly.com/market-intelligence/pricing)。记录 AI Feeds、公司与趋势 Insights Cards、带引用的综合分析、数据提取与自动简报。
- **n8n**：[官方 MCP 文档](https://docs.n8n.io/advanced-ai/accessing-n8n-mcp-server/) / [AI Workflow Builder](https://docs.n8n.io/build/ways-of-building-workflows/ai-workflow-builder)。已支持 AI 创建、修改、调试工作流；不能再将“AI 操作平台”列为 n8n 缺失的能力。本次未单独核对 Coze，不将 n8n 的结论合并推及 Coze。
- **TrendRadar**：[官方仓库 README](https://github.com/sansan0/TrendRadar)。已支持 RSS、MCP、AI 分析和推送，修正此前只按热榜工具理解的比较。
- **changedetection.io**：[官方仓库 README](https://github.com/dgtlmoon/changedetection.io)。记录网页变化监测、Browser Steps、条件通知、AI 变化规则和摘要。
- **RSSHub**：[官方路由开发文档](https://docs.rsshub.app/joinus/)。社区路由维护与信源覆盖可作为采集底座参考。

**产品判断（待实践验证）**：AI 摘要、监测、工作流和 MCP 已有广泛产品供给。OmniWeaver 的预期竞争力是让 AI 动态修改采集、处理和展示，并将这些改动持续运行。功能可编程并不直接证明来源覆盖、可靠性或交付质量已达到现有产品水平，需要实际运行验证。场景方案的分享安装属于远期方向，按 §1.4 后置。

### 13.9 采集沙箱最小实验（2026-10-25，代码已移除）

历史实验项目已删除，保留结论备查。实验曾为单独 npm 项目，不改变现有前端脚手架；QuickJS/WASM 不因此成为最终选型。

- **已实现**：SDK 类型契约、TS 类型检查与构建、独立 Worker 中的 QuickJS/WASM、受控 HTTP、输出校验、当前代码替换及本地文件持久化。Worker 用于终止阻塞任务，安全边界来自客体运行环境和受控桥接，不把 Worker 当 OS 权限沙箱。
- **已验证**：21 项自动检查通过，覆盖宿主 API 不可见、模块加载阻断、内网/DNS/重定向策略、请求与输出限额、死循环/异步挂起/内存耗尽、执行间状态隔离、当前代码更新与失败保护。公开 GitHub release 响应回放产出 3 条记录，重复运行仍为 3 条。
- **联网限制**：本机将 GitHub 域名解析到保留地址段，真实网络尝试被策略拒绝。未放宽公网地址要求；真实 HTTPS transport 的完整成功路径仍待其他网络环境验证。回放不计作真实联网成功。
- **后续验证**：正常公网解析环境、受控浏览器操作与登录态、工具库兼容性；再决定是否采用此运行时。当前不支持任意 npm 包，也未实现完整调度、并发存储和数据库。

### 13.10 财联社真实采集与工作台（2026-10-25）

- 用户要求查看所有数据源及采集内容，并将财联社 A 股栏目 `https://www.cls.cn/depth?id=1003` 每 20 分钟采集一次。
- 实现本地前端工作台：数据源概览、累计/新增量、运行状态与时间、文章详情、摘要/原文区分、运行日志、手动采集与启停、筛选与分页。前端每 15 秒读取状态；凭据留在本地开发代理，不注入网页。
- 来源代码保存在统一数据源的当前 code 字段；财联社 A 股的完整代码为 `examples/cls-a-shares.ts`，包含网站栏目编号 `1003`、名称、请求和分页规则。经受控 `ctx.crypto.digest` 计算请求签名。协议实现不依赖本地数据库 ID，不抽取财联社通用栏目层。
- 初次和后续均默认扫描最近最多三页，遇空页或不前进的分页游标停止；去除广告、按文章 ID 幂等写入。每轮都按代码指定页数扫描，不保存跨轮游标；运行日志记录页数和条数，不再把最新时间或旧条目重叠误当作完整覆盖。保存标题、摘要、来源发布时间、作者与原文链接；未抓全文，不保证超出分页预算的历史覆盖。
- 本地 PostgreSQL 真实首轮入库 90 条，重复采集验证无重复插入；启用 1200 秒调度，页面实测可查看。运行记录、暂停/开启及修改间隔保留明确的调度语义。
- 为本次真实采集配置可选服务端 DoH：`NETWORK_DNS=doh` + `NETWORK_DOH_URL` + `NETWORK_DOH_BOOTSTRAP`。没有硬编码 DNS 服务商；连接固定到公网 bootstrap IP，TLS 验证 DoH 域名；来源 DNS 答案和重定向继续做公网限制。不修改系统网络，不放行 Fake-IP 地址段。系统 DNS 仍为默认选项。
- 本轮后端/SDK 33 项检查、前端 5 项 Playwright 检查，覆盖来源协议、分页去重、概览、网络授权、列表/详情/运行记录及手机布局；最终结果见开发说明。Docker 部署继续暂缓。

### 13.11 历史查询 SDK 与通用采集代码（2026-10-25）

- 新增 `history.lookup/recent`、已有来源预览 API。宿主按当前来源限定 SQL 查询并投影返回字段；运行代码不接收本地 ID、数据库连接或 SQL。
- 自动测试覆盖跨源隔离、配置伪造 sourceId 无效、参数与结果限额、SQL 参数化、错误脱敏、首次发现排序、预览无写入副作用，以及同一代码在不同来源/栏目复用。
- 示例 `examples/history-aware-api.ts` 使用 recent 和 lookup 处理稳定 URL、缺失/变化的来源 ID，重复读取更新内容而不重复入库；仅作为来源特定身份策略示例。
- 财联社按用户后续澄清保留完整 A 股业务代码，网站参数可以直接写入源码；本地主键由引擎绑定。首版采用有限范围扫描，不实现未验证的“重叠即完整追平”。每轮独立扫描代码指定页数，不依赖跨轮游标。
- 41 项后端/SDK 检查、5 项浏览器检查和构建通过。真实 PostgreSQL 上两个历史接口预览均返回正确字段且没有插入运行记录；财联社当前代码更新后真实采集 90 条，仍保留 90 条记录，1200 秒调度启用。

### 13.12 单点采集简化、通用字段与数据源技能

- sources 新增必填入口 `url`；ctx.sourceUrl 提供给代码，前端用该列跳转源站。去掉 running_run_id/lease_until，单进程内存集合防重入，启动时将遗留日志标为 interrupted。nextRunAt 保留为调度计划。当前不保存跨轮采集游标。
- 内容标准字段为 externalId/title/author/publishedAt/url/summary/content/updatedAt/extra；平台补 sourceId、ID、采集时间、runId 和内容哈希。数据库改为显式列，extra 保持 JSONB；无来源事实不强填，不新增复杂关系模型。
- 旧迁移保留原始条目并区分已有摘要/正文、提取作者。财联社输出 summary、author，RSS 同样区分来源摘要与可获取的正文。迁移体系已于 2026-10-25 删除，仅保留当前 schema。
- `.agents/skills/omniweaver-add-source` 包含指令、契约语义、RSS 模板及 Python API 工具；认证接口 `/api/collector/contract` 从代码生成实时声明/schema，避免文档漂移。技能不替代沙箱/校验约束，不预设当前不存在的浏览器、WebSocket、MCP 能力。
- 45 项后端/SDK/迁移/技能工具测试、5 项浏览器测试及构建通过；本地 PostgreSQL 迁移保留 90 条记录，财联社真实采集成功，概述与作者进入独立列，正文保持为空，1200 秒调度仍启用。技能通过结构校验并以工具和模板做端到端验证，其他模型独立试用仍待用户开展。

### 13.13 SDK 扩展、运行日志与采集游标移除（2026-10-25）

- **采集进度回归代码**：删除 `sources.checkpoint`、`ctx.checkpoint` 和 `CollectionResult`。代码返回 `CollectedItem[]`；是否继续翻页、从哪里开始、何时停止，由动态代码读取 `ctx.history` 后按来源规则判断。引擎不再保存跨轮游标，避免把来源排序/置顶/修正的复杂性藏进一个不透明字段。
- **HTTP 扩展**：SDK 只保留一个 `ctx.http.request`，支持 GET/POST/PUT/PATCH/DELETE/HEAD、自定义 headers、`body`/`json`/`form`，返回 `{status, headers, url, text}`；不再提供 getText/getJson/postJson 等便捷包装。保留 DNS 固定、逐跳重定向检查、公网地址检查、字节/时间限额；支持非默认端口（origin 显式带端口）。
- **Cookie 与编码**：宿主用 `tough-cookie` 按来源维护进程内 CookieJar，自动应用 `Set-Cookie`，guest 看不到内容，重启清空；`iconv-lite` 按 BOM/Content-Type/meta/UTF-8 解码，支持 GBK/GB2312；支持 gzip/deflate/br/zstd 解压。
- **HTML**：仅 `ctx.html.query`，使用宿主侧 Cheerio + CSS 选择器，返回结构化行/文本/属性，`href`/`src` 可转绝对 URL；HTML 输入 8 MiB，查询输出 4 MiB。不再提供 text/attr 便捷方法。
- **媒体资产**：`ctx.assets.download` 按 SHA-256 存入 `ASSETS_DIR`（默认工作目录下 `.data/assets`），返回 `assetId/contentType/bytes/sha256`；`GET /api/assets/:id` 读取。单文件 64 MiB，单轮 512 MiB。
- **日志**：`collection_runs.logs` 保存文本日志；引擎写开始/结束，动态代码用 `ctx.log(...)` 追加，最多 200 行 / 64 KiB。预览返回 `{ items, logs }`；运行记录 API 返回 `logs`。未实现完整错误分类/请求 trace/结构化诊断。
- **限额**：60 秒、64 MiB QuickJS 内存、200 次能力调用、8 MiB 单条桥接消息、1000 条输出；HTTP 文本 8 MiB、请求体 1 MiB、媒体 64 MiB/文件。
- **数据库**：删除迁移链，只保留 `apps/server/schema.sql` 与 `npm run db:schema`；服务启动只校验表存在，不自动建表/改表。
- **内容哈希**：`content_hash` 改为 revision 指纹（固定字段顺序、递归排序 extra）；内容未变化时只更新 `last_seen_at/run_id`，不重写标题/正文。条目身份仍是 `(sourceId, externalId)`，不用 contentHash 做身份或跨源去重。
- **内部清理**：`CompileContract.modules` 简化为单个 `moduleName + declarations`；移除 `/api/collector/contract` 的静态 `unsupported` 数组，能力以 `capabilities` 为准。
- **验证**：`npm run check`、`npm test`（58 项）、`npm run demo`、`npm run build` 通过；真实网络完成 GET/POST 冒烟；Playwright Chromium 与 Obscura 0.2.5 完成导航/提取/沙箱桥接冒烟。
- **浏览器第一版**：实现宿主侧有状态会话 `ctx.browser.open()`，方法为 `goto/click/fill/press/scroll/waitFor/extract/evaluate/network/download/screenshot/close`；guest 用普通 `if/for/try` 控制流程，不暴露 Playwright 对象。导航/子资源只允许公网 HTTP(S)，私网/回环/元数据地址被拒绝；最多 3 个会话。没有来源级 origin 白名单。默认 Playwright Chromium；`BROWSER_PROVIDER=obscura` 时由应用按需 spawn 本地 Obscura，最后一个浏览器 scope 关闭后按 `BROWSER_IDLE_MS` 停止（0 立即），不常驻；设置 `BROWSER_CDP_URL` 则为外部 CDP，应用只连接不管理生命周期。Docker server 镜像内置 Obscura 二进制，不再使用独立 sidecar。本机 Obscura 0.2.5 已验证 managed spawn/stop、财联社导航、`evaluate`、`extract`、`click`、`screenshot`、`network` 和沙箱桥接；`fill/press/networkidle/元素截图/下载` 待测。Obscura 的 Playwright `page.route` 覆盖不完整（脚本可拦，部分图片仍加载），严格私网/子资源控制优先 Chromium。Fake-IP 网络需要 `BROWSER_ALLOW_PRIVATE_NETWORK=true` 放行 198.18.x，同时会关闭 Obscura 自身私网拦截，仅限可信本机。

## 14. 演进日志

- **2026-10-14 ~ 10-15**：开源项目调研（AIHOT/TrendRadar/Infinitum/Crawl4AI/Firecrawl/Crawlee/Spider）；命名流程；采集层选型讨论
- **2026-10-15**：Python/Rust/TS 语言对比第一轮；聚合引擎初版；AIHOT 聚合机制文档级分析
- **2026-10-17**（另一会话）：douyin-monitor 原型端到端验证；Crawl4AI 专项评测；登录态失效五形态实测；aisearch 接口发现
- **2026-10-18**：douyin-monitor 成果纳入；语言对比（倾向 TS）；编译器/登录仪式/安全模型设计；项目仓库创建 + README/DESIGN 初版
- **2026-10-18（晚）**：定位修正——取消全部"已定"表述；确立三大支柱；新增工作流引擎与 AI 控制面章节
- **2026-10-19**：§7 方向修正（Flowise EOL 触发）——确立「Workflow as Code, AI as Builder」（dADR-011）；§8.1 新增智能任务层（dADR-012 双平面架构）
- **2026-10-19（深夜）**：auto-news 源码深读（§13.2）——双层评分漏斗、user_rating 反馈闭环、LLM 缓存、漏斗 Stats
- **2026-10-22**：dADR-013 不采纳行为画像；OmniWeaver 定位升级为「AI 时代的信息中心」；三大支柱按用户表述重写（采集引擎基建 / 工作流动态引擎 / AI 能力输出）；确立「平台代码固定 + 扩展全入库 + 不重部署」关键原则（§4.1）；新增动态代码执行引擎设计（§6.4，候选未定）；数据模型张力记录（§9 未决）；**具体选型全部退回候选状态（§11）**
- **2026-10-22（晚）**：回滚上一轮未经批准的文档改动
- **2026-10-22（深夜）**：§11.1/§13.5 补充 TS 工具链军备竞赛论据与 watchlist（tsrs/TS7.1/Oxlint）——AI 生成代码的验证闭环正被全行业优化，强化 dADR-001 的 TS 决策（§15/dADR-015/016/scorings 表）；确立文档修改流程（提案→认可→落盘）
- **2026-10-22（深夜 II）**：TS 浏览器采集生态勘误与调研落盘（§11.2/§11.3/§13.6）——修正「反爬工具 Python 独占」错误结论（Patchright npm / camoufox-js / got-scraping 均有 TS 客户端），采集能力不降级；确立 browser provider 三档梯队与验证码三层分流（§11.3）；新增 §5.9 插件依赖与运行时模型（dADR-018：依赖分层 + IO 收口 ctx + 三层审核收口 + 官方适配库 @omniweaver/channels 及腐烂对策）；明确文档即项目记忆（README/DESIGN 为准，助手侧独立记忆仅作过程备份）
- **2026-10-22（深夜 III）**：按用户指正删除 §11.3 验证码策略中的「过验 cookie 入库摊销复用」条目（该说法有误）
- **2026-10-23**：聚合去重与事件聚簇完整设计定稿落盘（§8.7，dADR-008 细化）——五级漏斗（新增**本地交叉编码器重排层** bge-reranker，LLM 降为 <2% 灰区终裁，月成本 ¥1~5）；簇治理三修正（活跃度窗口/防桥接合并/结构化信号 blocking）；嵌入与召回双路径（否决"LLM 概要前置"：循环依赖+抓取量放大；渐进式升级：提取式判重→全文重嵌检索）；业界调研入 §13.7（Bloomberg NSTM / AWS FSI / clawRxiv 重排器失败模式 / SCStory 等，含 References）
- **2026-10-23（续）**：时间轴与关联事件设计定稿落盘（§8.8/§8.9，dADR-019）——时间轴：AIHOT 三时间戳+timeline_at 决策+backfill 照抄，折叠锚定首次出现（✅ 用户确认不做双锚点/动态增量），故事线程化+个人视角优先（对 AIHOT 公共编辑流的定位差异）；实体与关联图谱：两档实体抽取（入库免费 NER blocking / 聚簇后 LLM 在事件摘要上 LightRAG 式抽取+别名归一）、关联边两步走（确定性边打底免费 + LLM 按需标注）、聚簇偏精度而**关联偏召回**的对称原则；LightRAG 定稿=❌数据层（成本/存储/查询三重错位）✅Phase 2 消费侧可选索引副本（触发判据：MCP 调用 >5~6 轮）——时间链与相关新闻功能确认后续必须有
- **2026-10-24**：按用户此前授权持久化竞品资料（§1.3/§13.8），修正 Folo、n8n、TrendRadar 的能力比较，补充 Inoreader、Feedly Market Intelligence、changedetection.io。记录用户明确的开发优先级（§1.2/§1.4）：初期面向开发者和自托管爱好者，先开发采集与动态执行两大引擎；去重、评分等是可替换的执行逻辑；应用包仅保留远期愿景，具体设计后置。README 同步更新。
- **2026-10-24（续）**：按用户要求取消生成代码的历史版本功能（dADR-020）。当前内容通过验证后替换，不再提供历史版本切换和代码回滚；同步修正 §4.1/§5.3/§5.4/§6.2/§10 与 README，覆盖早期讨论中的代码版本化设想。保留运行日志和必要的代码哈希。共享依赖环境、独立虚拟机运行仍在讨论，未定案。
- **2026-10-25**：用户认可先以采集器验证轻量受限执行环境，再按真实需求决定通用分析引擎的路线。更新 §1.4/§5.5/§5.9/§6.4 与 dADR-002/018，明确不可信代码与受控 SDK 边界；实现独立实验项目（§13.9），21 项检查及公开数据回放通过。真实联网因本机保留地址 DNS 返回被策略拒绝，浏览器与工具库兼容性仍待验证，具体沙箱未定案。
- **2026-10-25（开发）**：用户确认模块拆分并开始开发。建立 runtime、collector-sdk、collector-engine 与 server/web workspaces；落实统一数据源（type 仅分类、不记录后续流程）、通用输出、RSS SDK 复用、代码当前值替换、手动/定时运行、PostgreSQL 幂等持久化与 HTTP API。30 项自动检查通过，两个 RSS fixture 数据源重复采集各保留两条；前端构建和 Compose 配置检查通过。Docker 服务未启动，真实容器/数据库连接未验证；DNS 问题按用户要求暂缓。

- **2026-10-25（工作台）**：按用户请求实现数据源/内容/运行状态前端；实现财联社 A 股公开列表采集并启用每 1200 秒调度。首轮真实入库 90 条、重复采集保持 90 条；新增通用摘要 SDK 与可选服务端加密 DNS，保留网络安全检查。测试与实现范围见 §13.10。
- **2026-10-25（历史查询）**：按用户要求增加当前来源的 `history.lookup/recent` SDK，明确本地 ID 由引擎绑定、来源参数与采集代码分离。财联社迁至通用栏目代码和独立 A 股配置，有限范围重复扫描取代未经验证的追平判断。补齐隔离/参数/排序/预览/可移植性测试并完成本地真实更新；实现与验证见 §5.2/§13.11。

- **2026-10-25（抽象边界纠正）**：用户明确需避免的是动态代码硬编码本地平台 ID，网站栏目编号 `1003` 可直接写入。撤销财联社通用栏目代码与独立 A 股参数文件，恢复完整 `cls-a-shares.ts`，站点业务逻辑全部留在动态代码；SDK 仅按公共技术/大平台能力沉淀。历史接口继续由引擎按每次任务绑定当前来源；测试验证同一代码适配不同本地数据源 ID。

- **2026-10-25（结构与技能）**：按用户要求新增独立来源入口 URL，简化为内存互斥的单点执行；采集内容增加 author/summary 并迁移为标准列，保留可选进度与原子写入。编写可分享的数据源扩充技能和实时契约接口，完成技能工具流程与迁移验证。见 §13.12。

- **2026-10-25（SDK 扩展与日志）**：用户确认删除 `checkpoint`（采集进度由代码根据已有数据判断）、开发阶段直接替换旧设计、保留 `schema.sql` 但删除迁移链。新增 HTTP 方法/headers/body/CookieJar/字符集/压缩、HTML CSS 选择器、媒体资产下载、`ctx.sleep` 和 `ctx.log`；每次运行记录开始/结束/代码日志。HTTP 最终收敛为单一 `ctx.http.request`，HTML 收敛为单一 `ctx.html.query`。新增 Playwright/Obscura CDP 有状态浏览器第一版；后续改为应用按需启停本地 Obscura/Chromium，Docker server 内置 Obscura 二进制、不再常驻 sidecar。详见 §13.13，兼容策略见 §5.3。

- **2026-10-25（平台 SDK 与凭据）**：新增数据库动态平台 SDK（后续已迁移为 `platform_adapters`；`ctx.platform` 已移除）（GitHub、Reddit、Google News、GDELT、OSS Insight），不创建预置来源包；单站 Hacker News 改为普通采集示例。新增 `source_secrets` 加密存储、Web/API 凭据输入、同源 HTTP 头注入、GitHub 默认 `github_token`、浏览器 `browser_cookies` 临时上下文注入；动态代码仍不能读取明文。新增全局代理（Web 系统设置/API + `app_settings` 加密存储，`PROXY_URL` 回退）和来源级 `useProxy` 开关，统一作用于 HTTP、RSS、文章正文、平台 SDK 和浏览器，支持 HTTP/HTTPS/SOCKS5。RSS 92 个来源保留并改用站点自身名称。凭据二维码登录、Twitter/X、Telegram、OpenBB 及更多平台后置。

---

## 15. 未决问题

1. ❓ **定位术语最终措辞**（§1.1 双层策略下，外行版/内行版各自定稿）
2. ❓ 语言与框架：TS 倾向但未定案；Web 框架（Next.js vs Hono+React vs 沿用 Vite 脚手架）
3. ❓ 采集引擎：Crawlee vs 自研 vs 其他（§11.2 候选对比后定）
4. ❓ 支柱二数据存储：数据集投影模型 vs 预设工作流产强表 vs 混合（§6.5/§9）
5. ❓ 动态执行隔离：基于采集器实验验证 QuickJS/WASM 与受控 SDK，补齐真实公网、浏览器及工具库兼容性验证；通用分析引擎暂不定案（§5.5/§6.4/§13.9）
6. ❓ 队列：pg-boss vs BullMQ
7. ❓ Embedding：API vs 本地（影响部署规格）
8. ❓ 支柱三：MCP vs Skills 最终组合（§7.1）
9. ❓ 稳定版发布后的兼容策略：SDK 版本策略、能力协商与回归机制（开发阶段不承诺兼容，见 §5.3）
10. ❓ 智能任务层触发器参数：coverage_gap 量化定义、trace_origin 热度阈值
11. ❓ Scout 自动发现晋升/淘汰阈值（依赖标注样本）
12. ❓ douyin-monitor 旧服务处置（迁移后下线 or 并行）
13. ❓ 域名与开源发布时间
14. ❓ 浏览器 provider 三档（Obscura / Patchright / camoufox-js）实测基准：内存、并发、对国内高对抗站点的隐身效果（§13.6 方案已认可、待测）
15. ❓ 官方适配库 @omniweaver/channels 首批渠道清单与优先级（douyin 已有原型，候选：搜索引擎 / X / 微博）
16. ❓ 聚簇阈值评测集：标注样本（同事件/同故事/无关三分类）+ 各级阈值调优（§8.7 的 0.75/0.88、重排器子区间、簇半径均为经验值，需用自家数据校准）
17. ❓ 实体抽取与归一质量评测（§8.9 第 2 档）：LLM 抽取的实体别名归一准确率、实体消歧（同名不同主体）策略
18. ❓ 浏览器会话 API 第一版已实现；Obscura 0.2.5 已验证 goto/evaluate/extract/managed 启停，仍需验证 click/fill/networkidle/下载、登录态生命周期与并发/超时边界（§13.13）
