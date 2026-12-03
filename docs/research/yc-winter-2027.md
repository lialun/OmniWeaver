# YC Winter 2027：首轮历史记录

> 本文记录首次实现，当时的来源命名、扩源范围和正文覆盖已在后续修正；当前状态见 [创业方向采集修正](startup-directions.md)。下文的条数与启用状态均为初轮快照。

已完成首轮研究、筛选、平台入库和一次依据噪声样本的改进。核对日期：2026-11-03。

原始入口：[YC Requests for Startups](https://www.ycombinator.com/rfs)。官网当前批次是 **Winter 2027，共 11 项**；批次名称不是发布日期，页面没有提供本轮准确发布日期。YC 的行业预测、规模数字和政策描述保留为其原文主张，本轮没有逐条独立验证。

专题及来源配置保存在运行实例数据库，不随仓库分发。可复用流程：[专题研究 Skill](../../skills/operator/omniweaver-topic-research/SKILL.md)。

## 已采集结果

共 **191 条入库记录**：包括 YC 的 11 项原文，以及 180 条相关候选材料。每个方向都有原文和扩展线索，但扩展线索经过的是查询和标题规则筛选，不能视为已经核实的商业机会。

| 平台来源                       | 入库条数 | 两次正式运行    | 定时采集  | 数据形态                           |
| ------------------------------ | -------: | --------------- | --------- | ---------------------------------- |
| Winter 2027 官方原文           |       11 | 11 / 11，均成功 | 每日      | 11 项方向正文、作者与锚点          |
| Hacker News 主题讨论           |       80 | 80 / 80，均成功 | 每 6 小时 | 标题、讨论页、原文链接、互动数     |
| Google News 行业动态           |       65 | 65 / 65，均成功 | 每 6 小时 | 标题、源摘要、聚合链接             |
| NASA 商业航天                  |        7 | 7 / 7，均成功   | 每 6 小时 | 官方新闻正文、摘要、原始日期       |
| Hugging Face 技术实践          |       27 | 27 / 27，均成功 | 每 6 小时 | 生产者技术文章标题与链接           |
| Government Technology 政务采购 |        1 | 1 / 1，均成功   | 每 6 小时 | 许可审查产品报道标题、源摘要与链接 |

所有来源均已启用。两次运行后的持久化条数没有翻倍，来源内 `externalId` 唯一。`itemCount` 是本次处理数量，不是新增数量，API 未提供本轮新增计数。

共 18 条记录带正文；其余是线索元数据或源摘要，没有冒充全文。按已知原文 URL（HN 优先使用外链，否则使用条目链接）精确合并得到 188 个 URL 键；Google News 包装链接尚未全部解析，也没有做内容聚簇，因此不是 188 篇互不重复文章。YC 的 11 个片段锚点保留，不能把它们合并为一条主页链接。

## 11 个方向与覆盖缺口

下表不含每方向各 1 条 YC 原文。一个材料可以属于多个方向，各行不能相加作为去重总数。

| 方向                           |  HN | 新闻 | 补充来源  | 下一轮应补的证据                               |
| ------------------------------ | --: | ---: | --------- | ---------------------------------------------- |
| 低成本太空入口与轨道经济       |  10 |    8 | NASA 7    | 商业空间站征询后的真实承包要求、客户和交付计划 |
| AI 辅助普通员工完成专家工作    |   5 |    4 | 待补      | 普通员工使用工具前后的工时、错误率、责任边界   |
| 美国机器人制造及零部件供应链   |   3 |    6 | HF 1      | 美国零部件供应商、产能、交付周期和本土成本结构 |
| 更有文笔的语言模型             |  15 |    1 | 待补      | 写作评测、读者偏好、风格保真与明确付费场景     |
| 福利资格核验与数据连接         |   8 |    8 | 待补      | CMS/州机构原始要求、供应商接口和真实采购材料   |
| 机器人、GPU 与数据中心融资     |   1 |    8 | 待补      | 融资方原始条款、残值、利用率、保险与违约数据   |
| 制造、能源、生物等垂直基础模型 |  11 |    6 | HF 1      | 相对通用模型的准确率、算力及合法数据权利       |
| 市政审批、许可与政务自动化     |   3 |    5 | GovTech 1 | 市县 RFP、合同、许可审查耗时与采购结果         |
| 数据中心电力、冷却及设备供应链 |   2 |    6 | 待补      | 设备厂商交期、变压器/开关柜与液冷项目订单      |
| 隔离网络与本地 AI 部署         |   7 |    5 | HF 5      | 完整断网部署、升级/审计、安全认证的实践证据    |
| 企业自有模型、训练与评测闭环   |  16 |    8 | HF 20     | 企业评测集、训练数据和生产失败反馈的真实闭环   |

## 可继续深挖的样本

下面是每个方向的代表材料与筛选判断；除 NASA 条目外，主要依据标题、源摘要或生产者入口，并非逐篇全文审计。

- **低成本太空入口与轨道经济**：[NASA Seeks US Industry Plans for Commercial Space Stations](https://www.nasa.gov/news-release/nasa-seeks-us-industry-plans-for-commercial-space-stations/)。商业空间站产业征询，比一般发射新闻更接近买方需求。
- **AI 辅助普通员工完成专家工作**：[Cedar launches Kora Platform to build out agentic AI for medical billing - Fierce Healthcare](https://news.google.com/rss/articles/CBMipwFBVV95cUxPQ0VpcTdYNWJDQk4wZU9YeHhEd3o5T1FHZUpyNmZEdFU4QUctLXlub2ZaYnFSaV9YRE94aU04cGVCUFlxejNkREt5RUFETlJZYzhmOUFubG5neExKQm5DQldGYjhYOGd4SjIzZU9Sb1dhU0NaUFB5Sm9DOXJHaTcxLXhhMnlmQVBJWTlsTGl4RWg0RFJjZndnN2Juazg5a2F6aTR6MjBRbw?oc=5)。医疗账单自动化产品线索；尚未核实能否帮助普通员工替代专业资质。
- **美国机器人制造及零部件供应链**：[Amazon Invests $100m in Indiana Robotics Manufacturing - Supply Chain Digital Magazine](https://news.google.com/rss/articles/CBMikwFBVV95cUxOWncwWi1EWkdqTzdmeDRENW91TmFGZVNBbkpyNS1kWjJDSFBVYjJLb3FnNS0wdHdYcVBLX0pXVmdpUEVZTEx5VFRIQlJ4RngteXdqYTlBQXZYaDdldEY2Tm9YZFNaM0NkTnNJVzQxUEE2R1JaRVk4YXd6V0F5NkQ2NUx5SW93S1RKemNKZFFaOGUwanc?oc=5)。美国机器人制造线索；零部件本土占比仍需一手资料。
- **更有文笔的语言模型**：[Making LLMs Better at Creative Writing Using Entropy](https://www.countbayesie.com/blog/2026/7/1/making-llms-better-at-creative-writing-using-entropy)。写作模型优化的技术线索，后续应检查评测集和文风指标。
- **福利资格核验与数据连接**：[Changes coming to Medicaid: what you need to know - City of Philadelphia (.gov)](https://news.google.com/rss/articles/CBMiigFBVV95cUxPWVhEN2JOSUJIc3ZMaTlYSllzWkl4Qm5QZ1h5eF9vQVR1ZWg1MTJId0ZkWXRSYTIyZWJ0VnVodHRWeG1VdjF5T01kbXE1SUotd2FTeGNaV3NkWGtsNTN0M1QzcG5HQ18zek80MXRORzkzelVzcmlGOU1xX1MwemZ4STc5YlZfWE9OeXc?oc=5)。政府网站发布的资格变化说明线索；需要回溯原文并核对州别和生效日期。
- **机器人、GPU 与数据中心融资**：[GPU Financing Filters Into ABS With Stonebriar, Wingspire Deals - Bloomberg.com](https://news.google.com/rss/articles/CBMiswFBVV95cUxPNVI4TVh3aDV3WFZzaGRoMi00SVFobnp6MEh5aURCYW5UcDMzZWZNZDlXM2RxUU1rQUJfVmVQZmxKanp3MGRNSkx4Ym04OVdKTnBpR1FlYnJGeHgtVk02UU5jdDJFdVNwMWYwN1dnczgxZVNaYmFwQWVIVEg4Zi01RVdRR3N2RVlFY0daT2ZpNXJWcFp6NFl2dTluYmR2VnlMQ2ZmcDdCUTZCaUFWVlc3QnJQRQ?oc=5)。GPU 融资工具线索；资产利用率、残值和真实产品条款未核实。
- **制造、能源、生物等垂直基础模型**：[Ensemble forecasting with IBM Granite time-series models](https://huggingface.co/blog/ibm-research/granite-timeseries-ensemble-r1)。时间序列专门模型的一手技术发布；需要评测泛化和成本。
- **市政审批、许可与政务自动化**：[AI Partnership Aims to Automate Parts of Permitting Reviews](https://www.govtech.com/biz/ai-partnership-aims-to-automate-parts-of-permitting-reviews)。直接针对许可审查自动化，比综合政务 IT 新闻更切题。
- **数据中心电力、冷却及设备供应链**：[Brazos: Liquid cooling system for air-cooled data centers](https://cloud.google.com/blog/topics/systems/brazos-liquid-cooling-system-for-air-cooled-data-centers/)。数据中心液冷技术的一手原文入口，避免笔记本液冷噪声。
- **隔离网络与本地 AI 部署**：[Run fast, private agents on-device with LFM2.5-24B-A2B](https://huggingface.co/blog/LiquidAI/lfm25-24b-a2b)。设备本地模型相关；本地运行尚不等同于完整物理隔离部署。
- **企业自有模型、训练与评测闭环**：[Turning Database Grading into RL Rewards: Post-Training Agents with ThinkingBox](https://huggingface.co/blog/microsoft/thinkingbox-training)。训练/奖励实践线索；仍需企业工作流评测与生产闭环案例。

## 实际做过的筛选与改进

- 第一轮 HN 为 112 条，调整后为 80 条：移除 37 个旧候选，新增 5 个候选。剔除了笔记本液冷、普通时间序列基础设施及无关政务视频等样本；航天查询改为商业空间站与业务/合同，减少单纯发射动态。
- 第一轮新闻为 78 条，调整后预览为 65 条：移除 36 个旧候选，新增 23 个候选。改进包括限定问题语境、排除部分社交转载，并在本地再次验证日期窗口。查询返回有排序和时效波动；候选数量变化不能直接当成准确率提升指标。
- NASA RSS 预览触发 `RSS_DTD_DENIED`。官网公开 WordPress 类型接口确认新闻类型为 `press-release`，随后实测 JSON 新闻接口并使用它采集，没有修改 XML 安全策略。普通 `posts` 接口不是实际新闻入口。
- 能源部 `https://www.energy.gov/rss.xml` 能访问，却主要返回历史部长/时间线，因当前相关性不足未接入。
- GovTech 综合 RSS 只有宽泛政务 IT 话题；从页面实际声明的 RSS 入口切换到 `biz.rss`，采到直接针对许可审查自动化的案例。CMS 搜索入口返回 403；没有通过改内核或绕过访问控制处理，目前福利方向的一手规则和买方证据仍是缺口。
- 已有 HN 热榜与 GitHub/Reddit 等来源保持原样。新增 HN 是专题查询通道，与热榜用途不同；Google News 直接复用数据库现有 `google-news` adapter，没有新建同类共享协议。

## 采集边界与后续迭代

当前预算：HN 最近 365 天、每方向 2 条查询、每查询第一页最多 8 条；新闻最近 90 天、每方向 1 条查询、每查询最多 8 条。NASA 扫描最新 10 条匹配 commercial 的新闻再筛标题；HF 扫描 feed 的前 100 条；GovTech 读取 biz feed 当前 10 条。没有承诺历史完整回溯。HN 日期是发帖时间，可能链接到更早的文章。搜索和标题规则仍可能遗漏同义表达、误收邻近话题；聚合新闻中的转载也仍然存在。

已将可复用的方法写入专题研究 Skill：确认原始版本 → 搜索与候选筛选 → 真实预览 → 保存运行 → 读取持久化结果 → 抽查相关性和覆盖 → 根据缺口改查询/扩源 → 记录下一轮动作。专题词表、来源选择和本次统计留在案例记录，不灌入通用 Skill。

下一轮优先补三类缺口：政府福利/市政审批的机构原始文件和采购合同；美国机器人零部件供应商的一手交期与产能；硬件融资产品的官方条款。已有线索可继续追溯，但不会把媒体提及或社区关注量当成付费需求证明。每次调整后保留原查询、变更理由、样本和新运行结果，便于判断是否真正增加了有效覆盖。

**现在已启用的是确定性定时采集。尚未启动后台 AI 自动扩源。** 自动发现与扩源的下一阶段需要在平台内补充触发、专题状态、模型/工具预算、变更校验和停止条件；本轮选择先验证实际工作流，没有增加通用 Agent 编排框架。后续会话可读取本专题配置与报告继续迭代。

## 验证与复现

- 6 个来源均通过真实平台 preview，各完成两次正式运行，再分页读取持久化条目。
- 运行 ID、来源 ID、每方向计数和条目快照位于本机生成目录 `data/research/yc-winter-2027/`；目录被 gitignore 排除。`verification.json` 保存核验索引，`items.jsonl` 保存本轮公开数据快照，`sample-reviews.json` 保存逐方向抽查判断。可用已认证 API 查询对应 `/api/runs/:id` 和 `/api/sources/:id/items`。
- `npm run check`、`npm test`（169 项）和 `npm run build` 通过。新增 Skill 的目录发现与按需加载已覆盖回归；未声称已经验证内置模型在无人值守环境的自主扩源质量。
- 在其他实例接入时，通过平台工具按当前证据编写和保存动态代码，先读 live contract 并 preview，不能拿本次结果替代新环境验证。
- Skill 入口已执行 `npm run skills:sync` 并对照两个规范目录核对。新会话可以自动发现；本轮直接读取规范文件完成工作。
