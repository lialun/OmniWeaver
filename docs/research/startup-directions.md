# 创业方向持续采集：命名、范围与增量修正

原始需求是持续发现创业方向、未解决问题和创业命题，YC 的 11 个方向是起点。首次实现过度扩展到行业日常动态；第一次纠正又把 a16z 的栏目内系列当作来源名称，并过度强调历史正文补采。本文按后续反馈记录最终行为。

来源及研究配置保存在实例数据库，不绑定年份，也不随仓库分发。[首次报告](yc-winter-2027.md)保留历史事实，其名称、条数和状态不代表当前配置。

## 当前来源与范围

| 来源名称 | 实际采集范围 | 状态 |
| --- | --- | --- |
| YC · 创业方向 | RFS 页面当前批次全部方向；不冻结年份或数量 | 每日 |
| a16z · Special Reports | 入口 HTML 中全部报告卡片，含预载隐藏条目；`maxItems: 100` | 每日 |
| Government Technology · GovTech Biz | 当前 Biz RSS 全部条目，不设额外条数限制 | 每 6 小时 |
| Hugging Face · Blog | 后续配置为最新 30 条 RSS，不再按 YC 标题正则过滤 | 暂停 |
| Hacker News · Search | 保留原专题搜索配置与历史数据 | 暂停 |
| Google News · Search | 保留原专题搜索配置与历史数据 | 暂停 |
| NASA · Commercial Space | 保留原频道与历史数据 | 暂停 |

来源名称对应发布者与真实栏目。a16z 的实际栏目是 [Special Reports](https://a16z.com/category/special-reports/)，Big Ideas 是其中一个系列；Hugging Face 的入口是 [Blog](https://huggingface.co/blog)，“模型技术实践”属于研究者的主题判断。GovTech 对应 [GovTech Biz](https://www.govtech.com/biz)，不是单独的“政务采购”频道。没有以改名为由删除重建来源或改动条目身份。

来源范围与专题分析分开：Special Reports 中既有创业命题，也有市场报告和播客，不能将全部条目都称为新的创业方向。专题分析可以优先选择其中的 Big Ideas。NASA/Hugging Face 等行业或技术资料仍作为具体问题的辅助候选，保持暂停，避免以行业新闻替代机会来源。

后续用户进一步明确：搜索引擎/平台搜索允许明确的关键词查询；普通列表和 RSS 不由 Agent 添加主题过滤。多保留频道内容用于认识来源，分析时再判断用途。此要求及此前纠错对应的规则、模板和验证证据记录在 [Skills 沉淀清单](collection-skill-evolution.md)。

YC 从页面识别当前批次，条目身份使用 `批次:官网锚点`。当前官网是 Winter 2027，共 11 项；fixture 验证了模拟新批次和数量变化，不代表下一批已真实发布。

## 正确的增量规则

先确定频道范围和本次列表窗口，再检查哪些条目已在数据库中。所有未入库条目都应该采集，包括文章正文。已有条目复用已保存字段，避免重复请求详情；日常仍需要读取列表才能发现新数据。

GovTech 原来“10 条变成 1 条”的原因，是 `topic-feed.ts` 的 YC 市政方向关键词过滤，并且当时没有调用正文提取。它不是历史去重的结果，也不是只需要补采旧正文的问题。旧条目缺正文的单次修复此前已完成；本次移除普通 RSS 模板里的临时修复开关，把日常行为明确为采集全部新条目。

通用 RSS collector 与 Skill starter 支持可选 `maxItems`：不配置时读取整个当前 feed，配置时只取列表前 N 条，再对这批条目查历史。GovTech 不配置上限，当前 10 条全部纳入；Hugging Face 配置 30 条窗口并保持暂停。列表窗口不是“最多抓一个新条目”的配额。

真正有分页的渠道可以实现 `maxPages`，例如最多三页，但必须确认分页请求、第一页是否计入以及停止条件。本次没有给 RSS 或 a16z 添加无效的分页配置：a16z 的 24 条已经在入口 HTML 中，未验证更早页面的有效接口。浏览器调查详见[实测记录](browser-mcp-smoke.md)。

## 实际验证

- GovTech：当前列表 10 条、库中 10 条、正文 10 条；两次运行均复用历史正文，详情请求数为 0。
- a16z：目录 24 条，原来只有 4 条。正式运行识别 20 条新数据、保留 4 条旧数据，20 条新正文均取得；库中现有 24 条及正文。第二次运行新条目/正文请求数均为 0。
- YC：11 条及正文保持不变；暂停来源保留历史数据和暂停状态。Hugging Face 的 27 条历史元数据没有被当成新数据重复抓取。
- 真实正文抽查包含 Top 100 报告、Marketplace 报告和创业命题正文。摘要保留在 `summary`，没有冒充正文。
- 原有来源 ID、原条目 ID、首次发现时间均保留；最终代码、配置、名称与来源包逐项核对。

空历史的“10 条全部是新数据”通过 RSS collector 和 Skill starter 的行为测试验证；重复运行不再抓详情；已知条目后仍出现新条目时，新条目也会抓取。没有清空真实数据库来制造这项验证。

## 已沉淀的 Skills

- [共同规范](../../skills/operator/omniweaver-overview/references/source-standard.md)：按真实栏目命名；频道范围、列表窗口、历史去重分别处理；窗口内所有新文章默认采正文。
- [研究参考](../../skills/operator/omniweaver-overview/references/research.md)：优先使用项目浏览器能力调查；区分预载隐藏条目与真实分页；记录浏览器及网络缓冲限制。
- [专题研究](../../skills/operator/omniweaver-topic-research/SKILL.md)：优先扩展创业命题来源；栏目内系列不自动成为来源身份；相关性筛选放到专题分析中。
- [新增来源](../../skills/operator/omniweaver-add-source/SKILL.md)及 RSS starter：可配置列表窗口，验证全新、重复和新旧混合三种情况。
- [来源修复](../../skills/operator/omniweaver-repair-source/SKILL.md)：不能用历史去重解释数据库中尚不存在的条目被漏采。

复用既有规则归属，未增加重叠 Skill。定时器仍执行确定性采集；AI 自主扩源没有后台触发器，后续迭代以保存的研究记录为依据。

本机来源/运行引用、条目快照和验证索引位于忽略目录 `data/research/startup-directions/`，不在本文嵌入部署专属 ID。`npm run check`、`npm test`（179 项全部通过，无跳过）与 `npm run build` 均通过；4 个相关 Skill 结构校验通过，两个生成入口与 9 个规范 Skill 一致。
