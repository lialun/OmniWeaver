# 加工任务

工作流可以发布为业务服务、内置对话与 MCP 工具，还可以绑定用户自定义页面、助手方法和业务事件。见[从零创建可调用的业务能力](business-services.md)。


采集/表变化订阅不会因为保存说明、重新启用、手动或自动运行而等待固定间隔；`intervalSeconds` 仅用于固定间隔任务。事件订阅的 `nextRunAt` 是宿主检查资格，空输入/配置门控仍会短暂让出检查。重启会重新检查被旧版本放到未来的事件订阅，不推进游标、不清空优先回执，也不提前失败输入的重试。日历与固定间隔任务的下次时间保持原规则。

进度存储失败时，平台对同一份幂等快照重试一次；不会因此重新执行业务步骤或发送远端请求。一次失败不会阻断后续终态写入。持续存储故障仍需在存储恢复后核对未完成记录，服务启动时保留中断及重试证据。

执行容量包含正在准备启动的任务和已运行任务，标准部署允许两个任务生命周期共存，每个工作流执行器一次只接收一份代码。增强部署按内存和 CPU 确定名额，最多四个；同一个提交仍可幂等查询。自动调度分批检查任务，空的或暂时不满足配置的事件订阅会让出检查位置，保留待处理输入和游标。到期的日历任务优先，其余任务按最近自动启动及让出检查位置的时间轮转；有待重试输入不意味着永久优先，避免一个任务的重试积压占满执行名额。重试不会改变日历的下次正常出刊时间。

不再使用的空数据表可通过 Chat/MCP 的 `tables_delete` 或 `DELETE /api/tables/{id}`（请求体 `{revision}`）删除。操作要求当前版本，且没有发布任务、工作流、活动运行、来源发现或专题引用；暂停的工作流也算引用。表内有数据时会拒绝删除，不自动级联清理。

被内容翻译设置选中的工作流，即使翻译开关关闭也仍被引用，删除前应更换翻译任务或显式清空绑定。删除与绑定并发时会返回忙碌状态，不能留下指向已删除任务的设置。

跨工作流读取的结果集同样保留引用保护。移除其声明或删除生产工作流前，先迁移需要保留的数据、解除当前引用，并等待仍在读取旧输入的活动运行结束。修改说明或未被引用的结果集声明仍可正常保存；解除当前配置不会提前撤销已开始运行的输入。

在「AI 对话」中描述需要重复执行或在后台处理的目标，例如「为这个来源的最新 20 条内容生成中文摘要，保留原文链接并保存」。AI 通过平台工具创建任务，回复中显示可操作的任务卡片。单个模型就能解决的问题可以只有一个 AI 步骤；明确的读取、加工、保存过程可以拆成多个步骤。

## 直接模型步骤

只需要模型处理一份输入时可以省去工作流子进程。每个节点必须选择 code 或 modelCall 中的一种。现有代码步骤不自动重写。直接步骤用相同的模型选择、超时、工具授权、证据和取消机制。

```json
{
  "name": "整理反馈",
  "input": {"feedback": "导出后找不到下载的文件"},
  "nodes": [{
    "id": "summary",
    "name": "归纳问题",
    "bindings": {"text": {"source": "input", "path": "feedback"}},
    "modelCall": {"prompt": "用一句话归纳使用者遇到的问题。", "includeInput": true}
  }]
}
```

默认只发 prompt。打开 includeInput 发送解析过的步骤输入。只需部分字段时应显式绑定，依赖边本身不会把上游所有输出发送给模型。模型工具调用默认关闭，启用 useTools 后仍须声明 tools。需要调用外部 MCP、访问任务数据或做任意控制流时使用代码节点。responseFormat=json_object 要求模型返回可解析的对象，再按 outputSchema 验证。历史记录保留本次指令快照。工作台选中步骤后可直接编辑指令，无须修改 JSON。

## 查看、修改与调试

- 「任务管理」先打开全局关系图。选择工作流后进入详情，首屏展示用途、运行状态和「触发 → 处理 → 输出」步骤图。「切换工作流」可展开搜索、分类、范围和运行筛选，筛选不会关闭当前详情。数据表、组件能力和外部 MCP 连接位于「资源与工具」。
- 「工作流程」显示当前步骤和输出去向。点击输出表查看表数据。声明了结果集时，也可从输出去向查看跨多次运行保存的内容，并追溯生成记录。旧结果集入口位于「输入与发布连接」。
- 「运行记录」列出实际执行。选择一条后查看当时的步骤图、输入输出与该次保存的结果。输入与发布连接、工作流模型设置和步骤模型设置可按需展开。
- 「提出工作流调整需求」打开 AI 助手。描述期望结果后，AI 读取整条工作流，检查触发、依赖、输入与输出，并把整体调整分解到相关步骤。正在查看的运行可作为排查依据。「在 AI 对话中继续」保留同一段会话。
- 工作流编排从 AI 对话开始，描述目标、输入和期望结果。关系图和详情页不提供添加或新建工作流按钮；普通 AI 对话中的任务卡片可以打开工作流详情。
- 不同任务的会话关联保存在当前浏览器，聊天记录仍由平台持久化。切换任务保留各自的输入草稿和未保存代码，后台 AI 回复留在原任务。跨浏览器不会自动关联任务会话；普通 AI 对话中仍可读取和修改同一任务。
- 采集入口明确区分“指定渠道”和“全部渠道”。指定渠道在入口下方显示名称（超过五个时提示展开），点击触发入口可查看完整名单；渠道名称加载失败或渠道已不存在时明确显示标识，不会把未知范围显示成全部渠道。
- 详情首次加载时只显示读取状态和刷新入口；读取失败后可立即刷新重试。成功前不展示运行、步骤、历史、对象模型设置及助手等依赖内容的操作。已打开的工作流读取失败时保留编辑与草稿；恢复后清除读取错误，保存冲突等操作提示仍保留。
- 没有节点的关系图隐藏无效的数据去向开关和图例；空实例只保留刷新与创建入口，筛选后为空时仍可切回其他范围。
- 关系图默认展示执行主线，连线文字在选中、悬停或键盘聚焦时展示。“显示数据去向”只在同一范围内增加保存表、写入和页面读取关系；虚线表示数据关系，不是额外执行步骤。处理步骤用矩形、数据表用圆柱形、内容展示用页面形状区分；连线优先显示已保存的输入输出说明的首句，详细说明在点击详情中保留。启用自动运行的工作流展示实际自动入口或上游触发边。只有未启用自动运行的工作流才绘制「手动触发」节点，并与其工作流放在自动主线下方。所有工作流仍可从详情手动运行。开关前后保留相同的工作流和采集起点，不扩展到专题外读取方，也不拆分共享采集入口。输入范围、输入表、渠道名单和触发时间统一在触发入口查看，表变化触发的输入说明也可从对应连线详情查看。工作流节点右侧只展示用途、输出保存和操作入口，不重复展示输入与触发区块；调用参数在工作流编辑器中查看。阅读视图、其他读取关联和技术配置按需展开。失败原因、重试计划与操作统一在运行记录中查看，关系图保留通用的运行记录入口；自动运行开关与单次运行结果分开展示，同一节点状态刷新会保留已展开的栏目和滚动位置，选择新节点时恢复默认层次并回到顶部。
- 工作流详情和历史运行具有可复制的地址，刷新或从设置返回时仍打开同一对象与快照。从专题进入的地址保留原专题和筛选，“返回专题”回到原页签。无法读取工作流时明确显示恢复入口，不停留在加载标题。
- 工作流卡片在名称下展示简短用途说明，步骤卡片也直接展示保存的步骤描述。长说明可悬停或打开详情阅读；缺失说明会明确提示，不会根据标题猜测业务含义。
- 全局关系图按独立链路分区，顶部链路导航可以直接定位。画布内右上角提供数据去向开关和刷新，全局关系图也在这里提供范围筛选。同一数据表的直连写入和上下绕行从不同位置入表，按需回补支路靠近其写入目标。宽画布上的单条链路打开时自动适应画布。检查器按实际可用宽度在画布右侧或下方展开。普通滚动用于浏览页面，拖动和缩放控件用于操作画布。专题外工作流使用虚线边框与归属标记，仍保留正常文字及异常状态的可读性。
- 选中节点会突出完整上游和下游；“聚焦链路”暂时隐藏无关节点并显示隐藏数量，“返回全部”恢复进入前的视角。“重新整理”恢复自动布局。拖动位置仅用于当前画布查看，不修改任务定义。
- 点击连线标签可查看交接说明。同一对工作流的表变化触发与数据读取分别列出；读取关系不表示自动运行。步骤图明确展示条件、逐条处理与全部/任一依赖成功的汇合规则；分叉不表示并行执行。运行状态刷新保留画布视角和拖动位置。
- 流程图来自可执行任务定义。节点对应代码，连线对应输入依赖，实际执行使用这份定义。满足条件的节点按依赖顺序逐个执行；分支跳过会记录原因，逐条执行会记录每个条目的结果。
- 流程第一个节点展示真实触发方式。选择后可设置采集事件、表变化、固定日历时间或固定间隔，以及内容类型、数据源范围和批次大小；只选择文章类文档时，不接收即时消息和结构化记录。更细的文章形态由后续动态步骤识别。
- 数据源范围明确区分“全部数据源（含以后新增）”与“指定数据源”。指定范围支持按名称搜索和复选，搜索不会清空已选来源；键盘可用上下键移动、空格勾选、Home/End 到达首尾，Tab 直接继续其他设置；打开或保存后已选来源排在前面，勾选过程中保持顺序；未选择任何来源时不能保存为指定范围。读取失败可在原地重试，已有绑定和其他草稿会保留。已移除的来源会显示不可用，需明确选择替换。指定范围最多选择 200 个来源，需要完整范围时可明确选择“全部数据源”。
- “处理顺序”统一选择按入库顺序、近期内容优先或指定来源优先，只展示当前模式的设置。切换模式保留本地未保存输入；保存只采用当前选择，不叠加另一种优先级。近期模式须填写窗口，来源优先须选择至少一个来源。指定来源优先只提供当前订阅范围内的选项；缩小范围后，超出范围的已有优先项会保留并标明，需取消这些选择、扩大范围或明确改用其他排序后再保存。搜索不会隐藏待处理项。单来源范围尚无优先项时不提供无效的来源优先设置，已有选择仍可查看和取消；在单来源范围取消最后一项后，恢复按入库顺序并聚焦排序选择。优先来源最多指定 200 个。
- 点击处理步骤，桌面端在右侧查看详情，窄屏在流程图下展开可关闭的详情。详情随页面滚动，宽屏流程图保持在侧边；代码框高度随窗口调整。关闭详情或按 Escape 返回原流程节点，未保存草稿保留。横竖屏或窗口尺寸变化时保留当前阅读段落；只有原本可见的输入焦点才会跟随重排，已滚出视野的标签按钮不会把阅读位置拉回顶部。“概览”说明作用、依赖、状态、耗时和真实处理数量；“输入”“输出”“调用记录”分别查看运行证据，“代码与设置”用于高级编辑。
- 在「工作流程」中可以编辑步骤名称、依赖和代码，保存前自动检查并编译。节点选择用于查看流程与运行证据。
- 「运行当前版本」启动后台运行。关闭页面或中断对话不会停止任务。每次运行保存当时的任务版本；之后修改当前任务，旧流程图与运行记录仍保持一致。
- 有未保存的代码时，先保存步骤或选择「放弃更改」，再让 AI 修改。刷新会保留步骤与触发配置草稿。保存期间字段与编辑目标保持锁定；失败后可继续修改，版本冲突会保留草稿并说明恢复方式。高级 JSON 有误时会展开并定位对应字段。
- 打开「查看最近运行」或从「运行记录」选择一次执行，流程会定位到失败步骤或最后有运行数据的步骤，并直接打开「输入与输出」。查看当时传入的参数、上游返回值、触发表记录、本步返回值与本步保存的结果。步骤声明的输出字段优先显示，其他已保存字段仍可查看。逐条运行可展开每条输入、输出和错误。采集事件保留条目标识与版本。可按需打开版本一致的采集内容，版本已变更时会明确提示。取消后需等待状态结束；已保存结果和外部调用已经产生的效果会保留。重启后未完成的任务标记为中断；符合有限重试规则的运行会延后补跑，不从任意断点续跑。
- 在工作流触发方式中保存「启用工作流自动触发」，设置作用于整条工作流。固定日历时间支持每天、每周或每月的具体时刻与时区，并显示下次计划；固定间隔用于需要按间隔检查的任务。手动运行是独立操作，不会推迟日历计划。
- 采集触发任务可按来源、内容类型和「仅新增内容」选择输入。在触发步骤的概览中可见当前范围内等待处理的数量和最早等待时间，超过 1,000 条显示为 1,000+。新建订阅及变更范围从保存位置开始。关闭自动运行或修改批量大小时保留当前范围内的积压。
- 每批输入在创建运行的同一事务中领取，成功、失败、取消或中断只结束这次运行，后续内容继续处理。失败输入保留在运行记录中，可点击“重跑这次输入”；传入明确输入的手动调试及重跑不改变自动处理进度。
- 删除来源会移除它尚待处理的采集事件。工作流保留原有配置、自动运行开关和历史；指定来源全部删除后，它会等待重新配置输入。重跑跨来源的历史批次时，仍存在的来源可以继续处理；整批来源均已删除时会提示没有可处理的输入。

已经确认消费的条目，可由 AI 或 MCP 显式调用 `tasks_run`，传入 `collectionItemIds` 和 `replayAcknowledged:true` 重跑。它执行当前任务版本，仍检查当前订阅的来源、内容类型、仅新增条件与时间范围，并保留真实事件证据；不推进或回退自动消费位置，也不确认其他待办。默认选择仍只处理尚未消费的事件。变化队列清理后，可回溯同一任务保留的真实运行快照，并重新校验当前范围；不借用其他任务的历史。如果快照不足以核实提交时间限制，或原事件与可核实快照都已不可用，仍会明确报错。显式重跑可能重复工作流中的写入或外部操作，运行记录会保留标记。绑定的内容翻译流程可由此重试失败译文，新内容调度不重放旧事件；自动补跑使用失败运行的原输入，也不覆盖已经成功或已跳过的译文。
绑定的内容翻译流程还支持显式手动输入 `input:{itemIds:[...]}`，用于翻译已入库、但原变化事件与快照都已不可用的文档。工作流代码需要在没有 `ctx.event` 时读取该输入；宿主仍校验当前来源、文档类型、激活时间与批次上限，仅向选中的条目开放译文工具。这类运行记录为“手动”，不伪造采集事件、不改变自动消费位置。首次入库专用任务继续遵守翻译开启时间。

- 从输出去向打开「已保存内容」，可浏览结果集跨运行累计的数据。任务声明的结果集直接显示为“文章库”等中文名称，记录以摘要、主题等可读字段展示；可搜索正文，展开完整内容并追溯生成记录。原始数据保留在高级展开项中；浏览已保存内容时会保留步骤草稿。

同一任务只能有一个活动运行，平台同时最多执行四个加工任务。失败后的再次运行会创建新记录；有外部写入的任务应先确认已经发生的效果。图中未执行的后续节点会明确显示「未执行」。

模型设置中的“请求超时”限制每次模型请求；内部对话另有十分钟整轮上限，宿主工具执行不占用单次模型请求时限。后台任务按自己的任务及节点时限运行，节点内的模型请求同时受配置时限约束。工具中的默认输入和运行输入应直接传 JSON 数组或对象，不要再编码成字符串。

## 内容翻译任务

新实例可以[安装官方翻译工作流](applications.md#安装官方翻译工作流)，也可在内置 AI 对话中创建采集触发的文章处理任务。保存后在「任务管理」启用，再到「应用 → 已安装 → 内容翻译」绑定并开启。译文使用平台默认语言。独立首次翻译任务在关闭自动翻译后停止派发。订阅文章更新的通用加工任务仍可生成摘要和标签，译文状态为不适用。

文档的首次入库或更新可以触发文章处理，`onCollection.onlyNew` 仅订阅首次入库。任务通过 `task_article_translation_input` 获取获准读取的文章版本和语言识别结果，再用 `task_article_translation_save` 保存译文、跳过原因或失败原因。已完成的同版本、同目标语言译文可以复用。长文处理应明确完整覆盖或节选范围，并核对节点、模型请求和整次运行预算。文章详情支持切换纯文本译文和原文排版。详见[任务规范](../skills/operator/omniweaver-overview/references/tasks.md#bound-model-work-before-consolidating-nodes)。

## 按内容类型衔接平台与专题

通用文章加工流程在最终节点发布版本化结果，专题按需读取或订阅。结果包含采集条目和版本、内容指纹、来源、体裁、摘要、主题、主体、标签、材料覆盖和译文状态。若业务交接要求译文就绪，只发布对应版本已译、同语复用或明确不适用的结果。部分失败时可以提交同批其他已就绪的文章，再从运行记录重试未就绪的文章。重复原文共享内容指纹，各来源的引用仍可查询。

平台需要按事件交接时，可先用主体名称、标题词和时间范围召回候选，再核对主体、行动、对象、时间等事实，给不同措辞的同一事件分配共同标识。通用逻辑表可用 `table_rows_text_search` 在指定字段按多组线索排序，同一名称的译名与别名在一组内只计一次，并可按事件去掉重复候选。用已知同事件与不同事件样本分别检验候选召回和最终归组。每篇报道独立保留。用 `table_rows_counts` 按事件统计全部报道及不同网站、来源频道的数量，避免用分页样本推算总数。展示采集范围内已知最早的报道及链接；日期精度、缺失时间和并列会影响首发判断。

流程图以数据交接点为边界。平台处理图的终点可以是文章库，专题图从自己的文章库变化入口开始。同一表的实际订阅按业务定义触发，图上的分离仅用于浏览。

平台前置处理可以由多个独立工作流组成。文档、公开发布的消息和其他记录按各自条件加工，完成后通过稳定的发布表交给专题；专题继续执行自己的判断、评分和展示流程。原始消息保持 message 类型，生成标题或翻译不会把它伪装成文档。

平台可以输出来源信息、采集的是全文还是摘要、以及译文的覆盖范围等可核对信号。专题依据用途定义相关性、可靠性、新颖性或重要度的评分，并保存评分依据和规则版本。

### 向量检索接口

本地 text_embed 仍只使用显式启用的本地模型。另一条独立路径通过 settings_llm_profiles 的 embedding 操作绑定已有连接、模型、维度与权重版本。先确认文本能否发送到该目标，再给节点授予 text_model_embedding_info 和 text_model_embed。获得的 embeddingSpace 与连接、模型、版本、维度和适配器修订关联。空间变化后必须重新计算，不得沿用其他空间的旧向量。

管理员选择本地 embedding 部署后，工作流可在相关节点声明 `text_embed`，使用 BGE-small-zh v1.5 对中文标题和短摘要生成 512 维向量。工具返回 `embedding` 和 `embeddingSpace`，供同空间检索。外文报道使用平台已有的中文加工结果。相似事件可结合向量及时间、主体、地点、数字等线索召回，再由已配置的通用模型核对事件事实。向量相似度本身不足以确认同一事件。

`table_rows_vector_search` 只读比较调用方提供的查询向量与已保存向量，按余弦相似度返回记录键和分数，并支持来源等字段筛选。检索覆盖当前表内符合筛选、模型空间和维度条件的全部有效向量，数据库完成比较，仅返回排名结果。安装 pgvector 时使用同一数据行的原生向量投影，普通 PostgreSQL 保留等价精确计算。相似度可用来提出检索、专题匹配和近似转载候选，由使用它的专题或流程做复核。

哪些来源或消息可以送入模型、需要哪些前置处理，由数据库中的工作流定义。例如公开消息流程可先检查来源提供的公开发布事实，在调用模型前跳过普通私聊，再完整读取、分段翻译和加工。声明哪些事实、如何识别、处理结果怎样展示均可调整；宿主负责版本、权限、表结构和订阅生命周期。当前文档翻译绑定的专用工具与消息流程自己的译文结果是不同产物，不应宣称消息已获得文档阅读器的原文/译文切换能力。

## 加工结果的版本、缓存与原子交接

文章加工、标签维度、事件事实和聚类规则保存在动态工作流定义中。平台提供读取、受控模型、局部缓存身份、精确检索和提交工具。原始 document、公开发布的 message 和 record 保留各自类型；IM 在模型调用前由动态规则跳过。没有正文、转写或可读材料时保存等待状态，输入更新后继续处理。

工作流可以把领域、主题、技术方法、行动、应用场景和地理范围保存为 facets，并给出扁平 tags。实体原名与明确别名、关键事实证据、文章体裁和事件关系作为结构化字段保留。文章正文和完整译文通过版本化引用读取，处理节点之间只传条目标识和状态。

`settings_model_context` 使用与 `ctx.ai.run` 相同的用途和语义键解析模型路由，返回不包含凭据的稳定配置指纹、平台语言及翻译开关。该指纹也包含宿主普通数据表示的内部修订，避免把旧版改写过的输出认作当前数据。语义分析缓存应绑定实际正文、必要的标题与时间上下文、规则版本及模型指纹。译文片段缓存另加目标语言。向量缓存使用实际输入及 `text_embedding_info` 返回的模型空间标识。相同输入的重跑复用完成结果，每个阶段独立校验并保存检查点。

普通任务输入、输出、私有数据、结果和表行按其声明的 JSON 保存，不根据 `token`、`secret` 等业务字段名或普通正文猜测凭据并改写数据。不要把明文凭据放入这些对象；认证仍使用既有加密连接和密封引用，诊断、对话文本及实际已知秘密的保护保持独立。出站 MCP 也保留普通结构数据，同时隐藏该连接实际配置令牌的原文及 URI/表单表示。

旧版已写入的受损缓存或运行输入不会被猜测还原。准备缓存应重新核对原始采集材料及实际内容指纹，语义/译文缓存按当前上下文重新判断，已证实相同输入的向量可继续复用。历史运行记录保留当时内容；需要重建时使用权威原始输入和明确的重算范围，不通过改写历史或重放游标伪造恢复。

`table_rows_list/get` 的 `select` 读取指定顶层字段，list 的 `keys` 可一次查询一批行。`onTable.select` 控制订阅快照字段，适合让专题接收摘要和事实而不重复接收向量。未指定投影的调用保持完整值。

`table_rows_commit` 在一次数据库事务里提交最多八张表的行操作，检查每张表的写入授权和发布者身份。`ifVersion:null` 要求目标行不存在，字符串版本要求目标行保持原版本。`sourceVersions` 核对采集输入版本。`table_rows_revision` 返回包括删除在内的数据修订，`tableVersions` 可拒绝基于过期多行快照计算的结果。任一校验失败时，行写入和订阅事件一起回滚。模型请求期间不持有提交锁，发生冲突后重新读取并重试。

长文可以按完整字符边界读取并分段加工。节点默认最多 64 次能力调用，可声明 `maxCalls`（1–512），总时限、单请求和沙箱预算仍生效。每个已完成译文片段先存进本工作流数据集，再用 `task_article_translation_save.parts` 按字段顺序引用它们。宿主在数据库快照中核对去重引用及实际 UTF-16 展开长度，通过后读取文本，最终仍检查原文版本。显式 `replaceCompleted:true` 可在原绑定和输入权限下更新已完成译文；普通重试优先复用既有结果。

## 外部模型和 MCP

Codex、Claude Code、OpenCode 等客户端连接平台 MCP 后，可以通过 `tasks_*`、`task_runs_*` 完成创建、验证、修改、执行、查询和取消。先读取 `tasks_contract` 及 overview 的 `references/tasks.md`。客户端无需显示图形卡片即可完成操作；本版本尚未提供嵌入外部客户端的 MCP Apps 界面。外部聊天记录不会自动同步回平台。

任务也能调用第三方 MCP。在「任务管理 → 资源与工具 → 外部 MCP 连接」保存 Streamable HTTP 地址及可选 Bearer Token；凭据加密保存。检查工具后，让 AI 在相应节点声明连接和工具。只有声明过的工具可以调用，任务代码拿不到连接凭据。工具目录最多返回 200 项、512 KiB 并读取 200 页；`truncated:true` 表示未读完整。AI/MCP 可用 `task_mcp_tools({connectionId,toolName})` 精确读取目录上限之外的工具；HTTP 使用 `/api/task-mcp/:id/tools?toolName=...`，已配置的检索工具同样按确切名称核验。连接、分页或调用共用 60 秒时限并跟随请求取消，已发生的远端操作不能因此回滚。更改连接 URL 会清除原凭据。密钥提交同时携带该表单的目标 URL，服务端在同一次写入中核对；地址已变化时拒绝保存或清除旧表单凭据，需要重新读取当前连接后再填写。直接调用密钥 HTTP 接口时，正文须包含 `{token,url}`。

这版支持有依赖关系的代码流程、声明式条件分支、输入输出约束、数据绑定、逐条执行、单节点 AI 自主工具调用、结果入库、表变化触发、间隔调度和调试记录。并行执行、任意断点续跑、第三方 MCP OAuth/stdio 和沙箱挂起等待人工回复尚未实现；持久问题与后续回复通过下文的工作流提问工具处理。所有动态代码仍使用现有 gVisor 沙箱；不会降级到宿主直接执行。

任务业务逻辑全部保存在数据库的步骤代码中，包括内容筛选、去重、标签和 Prompt。平台只提供通用触发、模型、受控工具及数据存储，不从项目文件自动安装固定任务。动态订阅可以覆盖 document、公开发布的 message 和 record，在模型调用前排除 IM。专题任务读取已提交的文章库，再按自己的标准收录；标签可辅助筛选，正文检索独立可用。数据查询支持全文/字面匹配和同空间向量召回；带引用问答需要具体工作流组织检索证据并单独验证。

大正文可通过 `items_read_text` 分段读取，每次最多 32,000 个 UTF-16 字符；沿 `nextOffset` 读取到 null，后续读取携带首次返回的 `contentHash`，防止拼接不同版本。它只返回所选文字和简明来源信息，不会把其他 HTML、译文等大字段一起送入流程。完整性检查、分段理解及整篇归纳由动态代码决定。原文仍保存在采集条目中，分段结果可独立保存和检索，避免仅靠标签或前半篇内容筛选文章。若来源仅提供日期，简明信息中的 `publishedAtPrecision: "day"` 会保留该声明；动态发布任务可投影为 `YYYY-MM-DD`，阅读视图显示原生日期，不补造钟点。

浏览器长页面可用 `browser_snapshot` 的 `selector` 选择当前回答，再用 `offset`、`limit` 分段读取，直到 `nextOffset` 为 null。每段最多 20,000 字符，元素不存在时返回 `found:false`。对话历史可能超过第一页，任务需要核对回答对应的条目，并等待流式回答完整后再读取；读取期间文本发生变化时重新读取。快照还返回有限数量的按钮标签及禁用状态，用于识别不可点击的操作。`frameUrlIncludes` 可定位唯一的嵌入式面板；账号浏览器需要先在步骤的 `browserFrameOrigins` 声明明确的来源域，再通过会话的 `frameOrigins` 授权其中的子集。带有采集事件的运行只可使用该批次中实际出现的来源，包括手动领取、历史重放和手动或自动补跑；不能仅凭整个订阅的来源清单打开其他账号。无采集事件的显式手动输入仍按步骤声明授权。顶层页面仍限制在来源域内，脚本执行和网络数据仍不开放。

任务数据默认按结果集和记录键排序。读取“最近评审”等样本时，`task_data_list` 或任务内的 `ctx.data.list` 可指定 `orderBy:{field:'updatedAt',direction:'desc'}`，结合已有筛选和条数限制读取近期更新，避免把前若干个键误当作最新记录。相同时间以结果集和键排序；分页期间仍可有新写入，不是冻结快照。HTTP 查询使用 JSON 编码的 `orderBy` 参数。

## 数据表、组件与跨任务衔接

「任务管理 → 资源与工具 → 数据表」可查看、新建结构化表、修改结构、查询和编辑记录。内部 AI 与外部 MCP 使用 tables_contract、tables_* 和 table_rows_* 完成相同操作。表是 PostgreSQL 上的逻辑结构化数据资源，有 JSON Schema、稳定记录标识及结构版本，独立于任何一个任务保存。修改结构会校验已有数据，不能静默删除或转换记录。

流程节点除了声明工具，还需要声明每张表的 read/write/manage 权限；createTables 显式允许在运行中创建表。对话式创建时，AI 可以先创建和验证资源，再保存使用这些资源的任务。业务表结构与具体处理代码均入库，无需为每个场景修改项目 schema.sql。

在「数据表 → 表结构与设置」中可为逻辑表指定发布工作流。该表只接受此工作流写入和撤回，仍须声明表权限。已发布表使用固定结构，结构升级以新表 ID 发布。启用的表订阅要求发布工作流保持启用，平台拒绝由发布表形成的循环。更换同一张表的发布工作流会保留既有订阅位置。更换订阅表或范围时，按现有订阅方式从当前提交位置开始，历史数据需明确回填。

显式恢复可在保存工作流时指定 `resumeFromRunId`，使用此工作流历史采集事件运行的起点恢复消费位置。恢复保留优先回执，不允许向前跳过待办；可能重做已处理事件，已清理的事件不会被重建。需要先等待当前运行结束，并核对恢复后的积压与缺失范围。

扩展现有采集订阅的来源、内容类型，或由仅新增扩展为新增与更新时，会保留消费位置和优先消费回执；需要先等待当前运行结束。新范围内仍保留的事件会进入待办，已清理事件不会被重建。缩小或替换订阅范围仍从当前提交位置开始。整合工作流前应核对各自消费位置和生效时间，确保保留的订阅覆盖旧待办。

## 工作流全局关系与专题

「任务管理」默认展示全平台所有工作流及已声明的连接，也可按专题选择范围。专题图显示关联工作流及必需的真实触发上游；读取共享数据的其他专题或下游流程只在节点详情中列出，查看详情不会自动扩大图的范围。每个工作流是独立卡片，主图保留名称和简短用途，输入和触发条件在入口或触发连线详情中查看，输出和运行状态在工作流节点详情中查看。采集、表变化、日历计划、间隔运行以及未启用自动运行的流程都会保留，不按是否直接向视图发布来隐藏或合并。

数据表始终可在卡片详情查看；打开“显示数据去向”后，以独立保存节点连接写入方与页面展示。多个展示视图共用一个内容终点，点击后逐个进入。图只连接已声明的发布方、表订阅与视图绑定，独立流程紧凑排列，未声明的跨任务读取和外部投递不猜测为连线。启用自动运行且无已声明上游的流程以独立实心圆点开始，旁边说明采集变化、固定日历时刻或运行间隔等触发条件；默认末端保留专题展示入口，保存去向通过数据开关或节点详情查看。自动运行关闭的流程保留卡片、已保存的条件和产出，但不额外绘制自动起点；手动运行是操作入口，运行历史中的“手动”记录保持真实语义。关闭自动运行不表示流程废弃。明确废弃的流程应先迁移仍需复用的数据、解除引用，再通过管理接口删除。点击工作流可查看用途、状态、输出与保存位置，再进入步骤详情或运行记录。读取授权与实际发布订阅分开呈现，授权不代表已发生调用。产出声明读取失败会显示未知状态。关系图与步骤图共用 React Flow 画布和 Dagre 自动布局，支持空白处自由平移、节点拖动、滚轮/触控缩放、可拖动缩略导航和适应画布；位置调整只影响当前画布，不修改工作流定义。运行状态刷新保留画布位置。

「工作流详情」保留搜索、分类和运行方式筛选，画布横向呈现触发、处理步骤、分支和最终输出。连线来自真实 dependsOn，步骤显示声明的输出字段，点击输出节点直接查看结果。步骤检查器按需打开，不占用初始画布。展开「输入与发布连接」可打开表记录或下游流程。历史运行继续使用当时的步骤、代码和输入输出快照；当前发布连接会明确标注，不能作为历史写入证据。

平台侧栏直接列出专题；每个专题提供「内容、概览、数据来源、来源发现、工作流、运行记录」六个入口。「编辑专题」配置关联工作流、独立来源发现和结果视图。来源、表订阅、调度和自动运行仍由各自工作流负责；保存专题不会执行或启用这些流程。专题的工作流页使用同一关系图，进入流程后可返回原来的专题页签。在工作流页签返回时保留画布视角、选中节点和浏览焦点。来源发现继续使用独立服务。

结果视图可通过阅读页配置中的 `reader.catalog` 开启目录。每个目录沿用视图的表和固定筛选范围，可配置清单列、额外筛选、排序和说明表记录。目录默认提供紧凑的正文预览列表；点击记录进入正文页，提供上一篇、下一篇，并在返回时保留来源、检索条件和列表位置。宽屏把本地媒体放在正文侧边，窄屏使用紧凑播放器。`reader.summary` 指定预览字段，`reader.note` 可提供带字段标签的备用预览，`columns` 提供概要信息，长文本和 Markdown 字段组成正文切换页签；表格模式用于密集检索。目录视图作为主要入口，其他视图收在「更多视图」。配置 `itemField` 可在详情中播放已归档的视频、查看图片附件。设置 `exportName` 后可将当前筛选结果和说明导出为 XLSX。需要逐条重跑时，`action` 可将关联条目 ID 传给专题已关联的工作流，使用现有执行权限和运行记录。

在触发方式选择“数据表变化后触发”，指定表标识、写入/删除操作和批次；配置从保存时开始接收后续变化。生产任务写入表，下游任务订阅同一张表，即可连接独立处理阶段。历史回填需要传入明确输入；失败记录与单独重跑的规则与采集变化一致。

节点“代码与设置”中的协议配置可编辑 inputSchema/outputSchema、bindings、when、forEach、join 和资源权限。“概览”显示条件、逐条处理策略与表权限，“输出”显示每条实际执行证据。“调用记录”按最新优先展示，运行中自动刷新时，新调用出现在列表顶部；任务完成后保持同一顺序。逐条处理选择继续时，任务可能完成但仍有失败条目；运行记录会明确标出失败数量，需检查并按业务规则处理。

「资源与工具 → 组件能力」列出管理侧与流水线侧的真实能力和限制。任务可使用已声明的受控 HTTP、匿名浏览器、外部 MCP 和已启用的本地向量生成。凭据、网络边界和资源生命周期由宿主控制。动态页面等尚未接入的组件会明确显示可用状态。完整盘点见 [能力核查](workflow-capabilities.md)。

AI 节点中的 `ctx.ai.run` 可显式设置 `responseFormat: "json_object"` 和正整数 `maxTokens`（默认 8,192）。框架不再以固定的 32,768 代替模型输出能力；实际支持范围由接入渠道决定，调用仍服从节点、请求时限和沙箱资源预算。JSON 模式的返回文本仍需校验业务结构；输出达到模型或请求预算上限时明确失败，不把残缺结果交给后续步骤。

内容翻译输入工具支持 `maxCharacters`：默认读取前 120,000 个 Unicode 字符，最大 200,000，并服从任务工具结果大小预算。超长输入在附近的段落或句子边界截断，返回 `truncated`、`sourceCharacters` 和 `includedCharacters`，不再因原先固定的 60,000 字符门槛直接拒绝文章。这个参数是任务选择的处理范围，不代表模型上下文上限。短文阈值、输出预算和 Prompt 保存在数据库任务定义中；短文可以保存 `too_short` 跳过原因。节选译文须保存 `translation.truncation` 覆盖信息，文章阅读页和专题原文阅读区会提示查看完整原文。

图片理解可传 `imageAssetIds`，按顺序引用最多 16 张已保存的图片，总计不超过 16 MiB；节点须声明 `assets_get`。宿主读取资源并传给模型，任务代码和运行快照不接收图片字节。不能传远程地址或任意 base64，缺失、非图片或超限会明确失败。可用 `modelProfileId` 选择已有模型配置，不切换全局模型。需要用真实图片检查模型能否理解；接口成功不代表内容完整或理解正确。历史回放只传当时已收到的材料，不提供未来图片或事后解释。

模型报告输出达到上限时，调用明确失败为 `TASK_AI_LIMIT`，不会把半份回答或工具调用交给后续处理。推理模型的思考也可能占用输出预算，需要增加有界预算或拆小材料。

采集触发可设置“近期内容优先”窗口（1–10,080 分钟）。窗口内先取首次入库的新条目，再取更新，各自按最新提交优先选择，批内按入库顺序交付；连续三批后处理一批最早历史待办；使用原有持久确认记录，不推进游标跳过旧数据，重启后也保留轮次。它与指定来源优先互斥，已有指定来源模式的行为不变。修改排序不重置订阅范围。该模式改善积压时的时效性，处理能力仍取决于任务耗时与模型容量；不能用一次手动验证替代自动处理延迟的观测。

发布流程可用 `items_translation_statuses({items:[{itemId,contentHash},...]})` 一次检查最多 100 个精确版本的翻译状态，结果与输入顺序一致，缺失或已变化的版本为 stale。它与单条查询使用相同规则，不翻译内容、不放宽发布条件。批量只读查询可以减少候选轮询的工具调用开销；扫描页数、待处理位置与发布策略仍由工作流配置。

逻辑表查询可用 `orderBy:{scope:"row",field:"updatedAt",direction:"desc"}` 按最近写入或更新排序；`scope:"row"` 也支持 `field:"key"`。不指定 scope 时仍按业务字段排序，同名业务字段不会与行元数据混淆。近期候选优先和历史补扫可以组合在动态工作流中，无需新增队列。

For bounded bulk publication, `table_rows_apply({tableId,operations})` atomically applies 1–100 unique-key puts/deletes in one table. Each row is limited to 256 KiB and the normalized batch to 4 MiB. The same schema, publisher ownership and task table grants apply; invalid batches write nothing. Results contain ordered key/operation/changed metadata. Unchanged puts and missing-key deletes emit no events. Separate calls/tables are separate transactions: persist outputs before deleting pending inputs and use stable keys so interruption retries do not duplicate output events. HTTP exposes the same operation through `POST /api/tables/:id/rows` with `{operations}`. This capability changes neither workflow ordering nor publication policy; those remain dynamic definitions.

Batch operations may set `ifVersion` to the observed row version. A missing or changed row then rejects the entire batch with `DATA_ROW_VERSION_CONFLICT` before any mutation. Use this when removing processed pending inputs: publishing an older snapshot must not delete a concurrently updated input. Task calls retain their normal argument-size limit; split batches by serialized size as well as row count.

Table subscriptions also support `onTable.recentWindowSeconds` (60–604800). With this optional ordering, prefer newest committed changes within the window for three batches, then serve one oldest pending batch. Priority acknowledgements are durable per-event receipts; they never move the cursor past unprocessed older work. Every claimed batch leaves the pending queue even when its run fails. Run snapshots own up to two delayed automatic retries while later batches continue. Ordering edits preserve cursors/receipts; changing table ID or operation scope starts at the current change watermark and clears only that subscription’s old receipts. Existing subscriptions without this option retain commit order. `tasks_get.tableBacklog` reports matching unacknowledged event count, an explicit more-than-1000 flag and oldest time; priority receipts are excluded. This is execution ordering, independent of topic meaning or publication/scoring policy.

Recent priority changes order across batches while retaining commit order within each selected batch. Use it only for order-independent processing or revision-aware/current-state projections. A latest-state reader can resolve the changed key through `table_rows_get` and process the current published value (or current absence); an old put/delete snapshot must not overwrite or remove a newer projection. The host retains all original snapshots and does not coalesce them on the consumer’s behalf. Workflows that require every transition in commit order should omit recent priority.

Managed authenticated HTTP: a code node declares `httpAuthConnectionIds` plus `http_request`; calls select `auth: {connectionId, grant, secretName}`. The host resolves and refreshes the stored credential, checks the connection network policy, refuses redirects and returns only approved public JSON fields keyed by JSON Pointer. External effects need stable idempotency keys and an explicit delivery ledger; ambiguous failures require reconciliation before retry.

External MCP grants and saved search selection retain the complete native tool name, using the same 200-character host bound as exact inspection. A similarly prefixed name is a different tool. Task runs preserve safe MCP denial/business error codes while private transport details remain hidden. Removing a connection deliberately revokes its configuration/credential; dependent calls fail explicitly rather than silently switching connections.

## Business inputs, outputs and automatic evidence

### Trigger entry points

The host admits each run before any processing node executes. The workflow editor connects the effective entry to every root node (a node with no `dependsOn`). The entry represents the enabled automatic trigger, or manual launch when automation is disabled. Manual launch remains available from the run action in both cases.

- **Collection changes** use `onCollection`. The host selects committed changes by source, content kind and subscription rules.
- **Manual runs** use the workbench's Run button, HTTP or `tasks_run`. The host can use saved input, validated explicit input, or an eligible subscription batch. Supported collection selections and historical replay use the same admission checks.
- **Upstream workflow results** use a committed write to a shared table and a downstream `onTable` subscription. To hand off a completed business result, publish it from the last step that produces it. An early write can trigger the subscriber before the upstream run finishes. There is no standalone upstream-run-completed event.
- **Time** uses `onSchedule` for calendar times and `intervalSeconds` for elapsed intervals.

Admission commits the run snapshot, event acknowledgement and next scheduled check in one database transaction. If that transaction fails, the input remains pending and no running record is left without an executor. At admission the host supplies the run input and any event snapshot. Nodes handle business validation and processing of that input. Keep polling, schedule checks and trigger-source selection at the host entry. Event-specific workflows can declare required input, and manual backfills can supply equivalent input through the supported contract. A display-only table or dataset association does not trigger anything.

A workflow can declare `dataFlow: { inputs: ["observations"], outputs: ["reports"], inputDescription: "…", outputDescription: "…" }`. This is its intended business handoff, separate from table access grants and trigger configuration. A cross-workflow dataset input uses `datasetInputs: [{taskId, dataset, title?}]` in the same declaration. The host validates the existing producer/dataset and read tool; deleting a referenced producer is rejected until the consumer detaches. Shared tables can have multiple writers; an exclusive publisher is optional. The host requires corresponding table/tool grants. Declarations do not execute writes, grant access or create a subscription.

The default map prioritizes execution order. Topic scopes keep linked workflows and required trigger ancestors; read-only and external downstream associations stay in workflow details. Showing data destinations keeps the same workflows and entry points, adding storage, writes and reading-view presentation as dashed data links. These links are not extra execution steps. Captions use the opening action or condition in saved input/output descriptions; a title or generic write label does not explain business responsibility. Initial content may be readable before optional analysis finishes, according to the actual view configuration. Discovery readers remain listed in output details with links to their owning topic; this does not imply change-triggered discovery. Unassigned workflows retain their association state without an inferred platform-wide purpose. The same declarations are editable in trigger settings and shown above the executable step graph.

Topic data sources follow declared upstream handoffs back to collection workflows; an upstream collection scope does not mean every collected item enters the topic. Topic-specific selection remains dynamic code. `tasks_list` includes the latest automatic run separately from the latest run, so a manual diagnostic success does not hide an automatic failure. Automation remains controlled by enabled, independently of either run result.

## 固定日历时间

自动触发类型选择「固定日历时间」，填写每天、每周几或每月几日的执行时间，以及 `Asia/Shanghai` 等时区。例：每天 08:00、每周一 10:00、每月 1 日 10:30。数据到达应使用采集或表变化事件；固定时刻出刊不需要每几分钟启动一次再判断是否到点。

`onSchedule` 保存日历计划：`{frequency:"weekly",weekday:1,time:"10:00",timeZone:"Asia/Shanghai"}`。每周的 weekday 为 1–7（周一至周日）；每月使用 day（1–31）。与 onCollection、onTable 互斥。没有这些配置时，仍可使用 intervalSeconds 做固定间隔任务。

日历调度保存下次时间，修改其他说明或手动运行不会推迟它。停用后重新启用从下一个未来时刻开始。停机错过多期时只补最近一期，不集中重放所有历史刊期。不存在的月内日期跳过，夏令时缺失时刻顺延，重复时刻每日只执行一次。已领取的刊期不会因调度重启再次领取；失败或中断的自动运行仍按下文的有限重试规则补跑，保留原定刊期且不推迟下次日历时间。输出须使用稳定键，自动补跑和显式重跑都要核对已完成的写入。

自动运行的历史记录和 `ctx.scheduleEvent` 包含原定的 scheduledAt 与 timeZone，供工作流确定统计窗口；手动调试不伪造该事件。通用事件绑定也可读取它。调度时区决定何时执行，统计窗口和出刊规则由动态工作流定义。

跨工作流需要先后顺序时，前序任务应先提交产物，再通过表变化触发后序任务；两个任务同时订阅采集事件不保证串行。后序任务会回写展示表时，使用独立交接表作为输入，避免自己的结果再次触发自己。表订阅中的账号浏览器仍需显式来源授权，来源白名单、同源和嵌入页面限制继续生效。切换触发方式前要暂停并核对运行和待办，保留处理范围与历史记录；通过真实表事件验证交接，不能只用手动输入样例证明自动流程。

新建和编排工作流通过 AI 对话完成，描述目标后发送；专题管理中可从「让 AI 调整」携带当前专题上下文继续讨论。AI 先检查已有任务与数据表，再决定复用或新增，并通过实际工具调用展示研究、保存与验证状态。生成的工作流仍使用对话中的原生任务卡片查看结构、编辑和调试。保存成功不等于运行验证成功。

### 模型分配

每次 `ctx.ai.run` 可以传 `modelPurpose: "general" | "advanced" | "decision"` 和 `modelUsage: "translation"` 等稳定用途标识。常规调用默认使用日常模型；复杂推理、代码生成或综合分析应声明 advanced。按每一步实际需要判断，不能仅凭任务名称或是否后台执行判断。高能力模型未配置时跟随日常模型。决策模型是可选分配，仅配置后才会在工作流与节点中提供选择；未配置时直接调用 decision 会明确失败，不回退到其他模型。各类模型的默认推理强度在模型分配设置中统一选择，默认跟随模型；具体支持的强度取决于模型与连接。

用户在 AI 模型设置选择两种模型，在任务详情或通过 AI 对话保存任务／步骤例外；全局设置仅汇总已有例外。规则按步骤、任务、用途、task 的顺序精确匹配，优先于代码的复杂度声明；用户的任务／步骤规则优先于代码中的 `modelProfileId`；其他显式 profile 绑定优先于用途规则，仅用于用户要求固定模型或已验证的特殊能力需要。用途可以自由扩展，无需新增宿主功能分类。现有未声明的工作流仍使用日常模型，不自动重写数据库代码。模型能力、质量和费用需要单独验证。

## Retiring disposable topics and discovery tasks

Deleting a workflow requires its reviewed revision. Use `tasks_delete({taskId, revision})` or send a JSON body such as `{"revision":3}` with `DELETE /api/tasks/:id`. Clients that formerly sent only an ID must read the definition and pass that revision. On conflict review the changes before deciding again. Detach page actions even when they point to an older service release.

`topics_delete({id,revision})` removes the current topic and its links, retaining workflows, discovery tasks and tables. `research_tasks_delete({taskId,revision})` removes an inactive discovery task with its candidate ledger and run history; linked topics block deletion. Integrated sources remain independent. HTTP exposes the same operations through `DELETE /api/topics/:id?revision=N` and `DELETE /api/research/tasks/:id`. Inspect exclusive ownership before separately deleting related artifacts. Retiring a disposable test is incomplete until its authorized related objects are removed or explicitly identified as shared.

工作流详情提供“使用模型”：自动、日常、高能力；高级选项可覆盖具体步骤。步骤覆盖优先于任务覆盖，用户保存的任务／步骤偏好优先于代码中的旧模型固定配置；用途规则与其他显式绑定仍沿用既有优先级。设置影响后续调用，不改写历史。最近使用的模型取自近 30 天真实请求记录，不等同于任务成功。scope:"example" 用于已核实的示例与验收流程，默认收起但保留查询入口，不按名字推断。scope:"platform" 明确声明共享能力；没有声明的任务按实际专题关联或归入其他任务。

先区分业务结论与执行故障。上游已经完整回答“无法提供”、查询没有匹配项、输入不适用，均可作为正常业务结论：节点返回带原因的 JSON，需要时保存该状态，并通过条件分支或检查输出停止依赖正文的后续处理。这类运行正常结束，不触发失败重试；正常结束不代表生成了内容。超时、服务繁忙、连接中断、回答未完成和无效输出仍是执行故障，不能把它们保存为永久无结果。完整拒绝也只说明当前途径不可用，不能据此断定原始材料不存在。共用判定方法见 [业务结果与执行失败](../skills/operator/omniweaver-overview/references/error-codes.md#decide-whether-execution-failed)。

工作流执行故障处理：启动时，将本批输入与运行记录一起保存，并从待处理队列中领取。成功、失败、取消或中断只结束这次运行，后续内容继续自动处理；只有关闭自动运行开关才停止自动调度。同一次输入中依赖失败步骤的后续步骤不执行。自动触发的失败默认在 5 分钟、25 分钟后各补跑一次（分别从前一次失败结束时算起），最多两次，补跑与新输入交替处理。补跑按当前工作流完整执行，失败节点成功后继续后续依赖节点、结果保存和下游订阅，不继承上次未执行的节点状态。计划与次数保存在运行记录中，重启后仍可继续。主动取消不自动补跑，关闭自动运行时不再调度。普通手动调试不自动重试；主动重跑失败记录后仍失败时，按相同规则补跑。运行记录展示等待时间、尝试次数、原因和后续结果，平台自动处理期间无需点击重试。仍可从记录单独重跑，使用当前配置和原输入，不改变自动处理进度；已保存结果不会回滚。通过 `tasks_run` 的 `retryRunId` 使用同一能力，继续复用现有调度和运行记录，不另设暂停开关、重试队列或错误分类配置。工作流可通过 ctx.retryOfRunId 识别重试，复用已完成结果并绕过旧的执行失败标记；已核实的终态业务结论仍按正常结果处理，不能把未完成的执行直接跳过后当成处理成功。

## 工作流向用户提问

工作流可以通过 `task_questions_ask` 保存待确认问题并建立普通 AI 对话。相同工作流和问题键只创建一次；问题可以包含已经提取的文字证据、原图链接和后续处理所需的上下文。通知发送由工作流沿用已配置的渠道及回执机制，通知链接使用返回的 `conversationHref`。

用户在对应对话中直接回复。平台先保存真实回复，再请求聊天模型；模型不可用也不会丢掉已经保存的回答。工作流在自己的下一轮运行用 `task_questions_get/list` 读取回复，并只继续受影响的材料。回复可能是澄清、不知道或纠正，`replied` 不代表已确认身份。等待时正常结束运行，不占用模型或沙箱，也不以执行失败触发重试。后续关联优先使用已经识别的文字和特征。删除对话后问题及回答作为独立业务证据保留，对话链接清空。

## 在采集失败后运行独立工作流

使用 `onSourceFailure: { sourceIds: [...] }`，或在触发设置里选择「采集失败后触发」。空列表接收所有来源。只能选择一种自动触发方式。启用后，新失败会通过 ctx.input 提供 sourceId、sourceRunId 和 failureCode，不传递原始错误信息、登录数据或额外权限。

工作流以来源运行标识去重，已领取的输入保存在任务快照中。已提交但尚未处理的失败可以在服务重启后继续。更换订阅范围、暂停后恢复或重新启用时只接收此后的新失败。普通名称、说明和节点修改保留原订阅。需要重试时沿用工作流现有的重试规则。自动处理与 AI 修复应用相互独立。

### 跨实例绑定外部 MCP

节点的 mcp 数组中，connectionId 指定本机连接，bindingId 可选，指定代码调用的原始 UUID。省略时仍按 connectionId 调用。绑定后只接受原调用编号和声明的工具名。一个节点内的同一调用编号不能指向多个本机连接。不同节点独立授权。使用 services_package_preview 或 services_bundle_preview 重新核对绑定和权限，更换目标后重新预览。导出时将授权中的 connectionId 还原为调用编号并去除 bindingId。代码正文保持原样。

### 设置自动重试

工作流的触发设置中可以填写失败后重试的间隔。填 15 表示失败 15 分钟后只补跑一次，填 10, 60 表示第二次失败再等 60 分钟。留空关闭自动重试，后续新输入仍照常处理。对可能重复发消息或写入外部业务的任务，先确认接收方能否识别重复请求。

通过 AI 或 MCP 编辑时使用 retryMinutes，每项为 5 到 1440 的整数，最多两项。省略时沿用默认 [5,25]，空数组关闭。保存时减少重试次数会取消超过上限的待重试任务。未超过上限的原有到期时间保持不变。更换应用包的重试设置前先暂停。普通手动调试不触发自动补跑。

内容翻译工作流可以通过 task_article_translation_input 的 fieldOrder 指定长文截取顺序。默认先标题、再正文、最后摘要。三个字段 title、content、summary 各出现一次。字段顺序只影响限额内的选择，不改变原文和访问权限。
