# 数据采集 Skills 沉淀记录

这份记录回答“反馈改变了哪些长期规则，以及怎样证明规则有用”。运行时指令由 `skills/operator/` 中各 Skill 及 overview 共同参考文件持有，本文只记录来由、改动归属和验证事实。YC 专题的词表、数据条数和查询参数保留在专题记录，不作为所有采集任务的固定规则。

本轮新增或收紧的是：共同规范的 Collection fidelity、专题研究的反馈沉淀要求、新增/修复流程中的过滤检查、研究参考的来源类型辨别、RSS starter 的保真注释及专题采集政策。正文采集、历史复用和浏览器修复属于此前已经完成的代码工作；本轮没有把它们重复描述为新实现，也未重新启用暂停来源。

## 本次明确的设计原则

搜索引擎和平台搜索可以使用明确的关键词查询。普通列表、频道、账户时间线和 RSS 保留采集窗口内的全部条目，Agent 不自行用关键词、标题正则、推断主题或相关性评分筛掉数据。看似与当前任务无关的内容也保留，用来准确认识来源；相关性分析放在采集后，不据此删除已采记录。

用户明确要求的窄订阅可以按要求执行。结构解析、稳定身份去重、字段验证与执行窗口不等同于语义过滤。窗口只依据用户范围或真实执行/访问限制设置，记录默认值、停止原因和覆盖缺口；不能为了提高表面相关率或节省存储而任意缩小。有限 RSS 优先采当前完整列表。

这一原则的规范归属是 [source-standard.md](../../skills/operator/omniweaver-overview/references/source-standard.md) 的 Collection fidelity，而不是仅在某个 YC 案例或某一份采集代码里生效。新增、修复和专题研究 Skill 均指向这个归属。

## 已沉淀的工作

| 用户反馈/工作证据 | 沉淀位置 | 后续行为变化 | 已有实现与验证 |
| --- | --- | --- | --- |
| 给方向后需要完成搜索、筛选来源和采集，并逐步改进 | [专题研究 Skill](../../skills/operator/omniweaver-topic-research/SKILL.md) | 解析原始发布、确认要交付的信息类型、选择来源、采集验证、保存缺口和下一步；后续按证据迭代 | 已有来源包、专题记录、真实运行及持久化数据核对；未实现后台 AI 自主扩源循环 |
| 来源名不能包含临时任务、固定年份或推测的主题 | [共同规范](../../skills/operator/omniweaver-overview/references/source-standard.md) | 用实际发布者/栏目名称；批次从当前页面识别，放入条目身份或元数据 | YC、a16z、GovTech、Hugging Face 等名称已校正；YC 新批次/数量变化有行为回归 |
| 想看创业方向，却扩成 NASA 等行业动态 | [专题研究 Skill](../../skills/operator/omniweaver-topic-research/SKILL.md) | 优先找产出同类信息的来源；行业资料用于具体证据问题，不机械按种子名词扩源 | 来源角色、暂停决策、候选及拒绝依据保存在专题记录；不会要求原 11 类平均覆盖 |
| GovTech RSS 有 10 条，却只取 1 条 | [共同规范](../../skills/operator/omniweaver-overview/references/source-standard.md)、[新增来源 Skill](../../skills/operator/omniweaver-add-source/SKILL.md)、[修复来源 Skill](../../skills/operator/omniweaver-repair-source/SKILL.md) | 区分来源范围、执行窗口和历史去重；窗口内所有新条目均采集，不能用“已采过”解释漏掉数据库中没有的数据 | GovTech 已是 10 条及正文；RSS collector 与 starter 测试覆盖空历史 10 条、重复运行、新旧混合 |
| 文章只有标题/摘要，没有正文 | [共同规范](../../skills/operator/omniweaver-overview/references/source-standard.md)、[RSS starter](../../skills/operator/omniweaver-add-source/assets/rss.ts) | 文章类默认取真实正文，复用历史字段；正文失败保留条目并报告缺口 | 正文工作流已进入可执行 starter/collector；真实验证 GovTech 10 篇、a16z 24 篇及正文，重复运行详情请求为 0 |
| 普通列表/RSS 不应自行过滤，避免来源认知偏差 | [共同规范](../../skills/operator/omniweaver-overview/references/source-standard.md)、[专题研究](../../skills/operator/omniweaver-topic-research/SKILL.md)、[新增来源](../../skills/operator/omniweaver-add-source/SKILL.md)、[修复来源](../../skills/operator/omniweaver-repair-source/SKILL.md) | 本轮收紧为明确规则：普通来源不添加 Agent 自选语义过滤；仅解释或记录过滤理由不足以授权过滤；相关性判断在采集后进行 | 核查当前启用的 YC、GovTech、a16z 代码及平台配置；普通采集均无自选主题过滤。a16z 回归保留非 Big Ideas、隐藏预载条目，并排除栏目外导航 |
| 项目自有浏览器能力应实际使用、测试 | [研究参考](../../skills/operator/omniweaver-overview/references/research.md) | 调查优先使用项目浏览器能力；区分预载与分页，记录截图、点击和网络缓冲限制；生产实现仍按数据位置选择 HTTP/API/浏览器 | 真实 MCP/Obscura 测试已完成，研究服务调用问题已修复；限制见 [浏览器实测](browser-mcp-smoke.md) |
| Skills 应随着工作变准确 | [专题研究 Skill 的 Improve from evidence](../../skills/operator/omniweaver-topic-research/SKILL.md) | 每次沉淀记录反馈证据、规则归属、行为变化、验证结果与剩余限制；检查其他 Skill/模板是否矛盾 | 本轮已收紧先前“有意缩窄并说明即可”的表述；规则、模板、运行证据和未实现能力分别报告 |

## 代码与配置核查边界

本轮核对了本专题的启用来源、相关 RSS starter 和暂停来源配置，没有把全平台所有既有来源都宣称成符合新规则。

- YC、GovTech 和 a16z 当前采集器不以本专题关键词删除栏目条目。
- RSS starter 默认读取完整 feed，配置窗口时保留窗口内全部条目；其详情请求筛选是历史复用/内容类型判断，不删除该条目。
- a16z 的 `maxItems: 100` 未截断已验证的 24 条入口卡片；更早分页未确认，不能称为整个历史档案已完整覆盖。
- Hugging Face 仍暂停，已去掉 YC 主题正则；其 30 条配置是显式执行窗口，不是“模型技术实践”主题筛选，也不等于完整历史覆盖。
- NASA 仍暂停。旧实现通过搜索 API 和标题正则近似栏目，不能把 7 条历史数据当作栏目全貌。该问题记入专题记录，重新启用前须换成验证过的真实栏目入口；本轮未重新采集或启用它。

## 如何被后续 Agent 使用

规范文件只保留一份，各任务 Skill 通过 owner ID/相对路径引用。Codex/Claude 通过项目生成入口发现 Skill；平台通过 MCP `skills_list`、`skills_read` 按需读取同一规范。生成入口不作为另一份可独立修改的内容。

已有独立任务由专题研究 Skill 承担；命名、过滤和增量等共同规则改在 overview，新增/修复流程改在各自 Skill，可执行行为进入 starter，案例数据留在研究记录。不会为每次纠错新增一个职责重叠的 Skill。

本轮复用已有采集行为回归，并核验 Skill 结构、项目引用、真实平台可读性及相关采集器/平台配置一致性。

## 验证记录

- `npm run check`、`npm test`（179 项全部通过，无跳过）和 `npm run build` 均通过。
- overview、topic-research、add-source、repair-source 四个 Skill 的结构校验均通过。
- 两个生成入口均与 operator/developer 目录的 9 个 Skill 一致。
- 通过真实 MCP `skills_read` 读取两份共同参考及专题研究、新增来源、修复来源指令，共 5 个文件，均能看到本轮新增规则。
- 本轮核查的相关已注册来源代码与本地采集文件一致；采集行为证据沿用此前真实运行及本轮重跑的行为测试。本轮没有重新运行数据采集。
- 本机详细索引位于忽略目录 `data/research/startup-directions/skill-evolution-verification.json`。
