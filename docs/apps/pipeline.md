# 数据流水线与数据编织（`pipeline`）

`pipeline` 是 OmniWeaver **100% 业务无关的通用数据编织与工作流引擎**（`library: false` 系统应用）。引擎与前端界面不包含任何特定业务表单或数据表硬编码；一切数据处理逻辑与可调参数均内聚在**各个步骤节点自身的 TypeScript 代码（`code`）与自声明参数 Schema（`config_schema_json`）**中。

## 核心架构设计

1. **流水线内内存流转 + 流水线间 8 字段 Pub/Sub 连接池并发**：
   - **流水线内部**：触发事件（如 `ingest.item.ready`）携带完整条目 JSON 直接作为初始 `items[]` 按 `step_order` 在内存中顺序流转，末节点产出的 `items[]` 即为整条工作流的最终输出；
   - **流水线之间**：上游完成后发布 8 字段标准信封事件 `{ type: "pipeline.completed", app: "pipeline", record: "pipeline:pipeline:<id>", origin, trace, data: { items, ... } }`；
   - **按工作流独立的连接池式高并发与内存缓冲池**：`pipeline:bus_supervisor` 常驻协程为每条启用的工作流维护独立的订阅通道（默认 **`concurrency: 32` 并发槽 + `bufferSize: 4096` 内存 FIFO 缓冲池**，可按工作流单独配置），不做微批聚合、不在 `pipeline_runs` 中写排队状态，高吞吐且慢工作流互不阻塞。
2. **外层订阅头自动建依赖边，`data.*` 动态过滤**：
   - 工作流通过 `subscription_json` 指定具体 `record: "ingest:source:<id>"` 或承接 `upstreamPipelineId` 时，自动在 `platform_edges` 建立依赖保护边；
   - 按 `data.category`、`data.tags` 等业务载荷字段过滤时仅做逐条运行态匹配，不与具体数据源耦合。
3. **对象能力虚拟 `import` 与配置/状态分离**：
   - 工作流主表 `pipelines` 与子节点表 `pipeline_nodes` 作为**同一配置记录**（`pipeline:pipeline:<pipelineId>`）整行登记与快照回滚，运行态游标独立存放于 `pipeline_states`；
   - 节点代码作为 `RecordPrincipal` 执行，统一通过虚拟 `import` 调用通用算子（`@omniweaver/apps/op_enrich`、`op_cluster`、`agent`）、结构化数据仓库（`@omniweaver/records/datasets/dataset/<key>`）、推送通道（`@omniweaver/records/notify/channel/<id>`）或跨目录文件复制（`ingest.grant_attachment` + `ctx.files.importFrom` 归档至 `data/files/apps/<appId>/`）；
   - 每个节点的 `enabled` 开关为 `false` 时非侵入式跳过并原样透传 `items[]`。
4. **节点级声明式并发与分区锁（覆盖全开源并发与防抖场景）**：
   - 在整条工作流高并发（如 `32` 并发）下，单个节点无需在 TypeScript 代码内手写锁，可直接声明三个正交并发控制参数（引擎在 `finally` 与超时取消时统一释放，多条目批处理按字典序有序取锁杜绝死锁，空闲分区键自动 0 字节回收）：
     - **`concurrency_key`（锁分区维度）**：`none`（默认不限）| `global`（全局单卡 GPU / 单文件共享锁）| `origin`（按 8 字段标准事件信封 `origin` 同消息源头 / 同数据源串行，跨多级串联工作流依然生效）| 自定义字段路径（如 `item.author`、`item.symbol`、`config.scope`，支持逗号组合键）；
     - **`concurrency_limit`（并发许可数）**：`1` 为严格互斥锁（Mutex），`2~512` 为分区限流信号量（Semaphore）；
     - **`on_conflict`（繁忙冲突策略）**：`queue`（默认 FIFO 排队等待）| `drop`（繁忙时直接防抖丢弃并返回 `[]`）| `passthrough`（繁忙时跳过本节点原样透传 `items[]`）。
5. **可空配置按需懒判定模式（`null → DB 样本充分性检查 → true/false`）**：
   - 新接入数据源在内容处理节点（如智能翻译、增量聚类）上的单信源准入开关初始为 `null`（存放在 `pipeline_source_policies`，未判定前默认关闭不动作）；
   - `base_ingest` 首节点通过 `concurrencyKey: "origin", concurrencyLimit: 1` 按信源串行检查已入库样本是否足以判断该信源常态内容（如区分资讯文章 vs 纯数值股票实时行情表 vs 单字寒暄消息），满足条件后一次性赋值为 `true` 或 `false`，并同步呈现在各数据源「设置 → 内容智能处理」三态分段开关中供用户随时手动覆盖。

## 配套通用算子应用（`op_enrich` & `op_cluster`）

| 算子应用 | 核心能力 | 专属数据表 & 扩展贡献 |
| --- | --- | --- |
| `op_enrich` | **单次大模型调用统一增强 + 顺风车标签（翻译 + 概要 + 标签，`<= 1` 次 `fast` 调用）**：20+ 语种本地 0-Token 探测，三项能力独立开关；同语言且无需补摘要的短快讯直接 0-Token 直通（不单独为打标签发 LLM 请求）；需要翻译或提炼长文概要时在同 1 次调用内顺带产出译文、核心事实概要（区分 `single_event` 与 `digest` 合集）及领域分类 + 3~6 个主题标签 | `translations`、`summaries`、`entity_tags`；向 `ingest.item_card` 贡献译文、概要与分类/标签胶囊 |
| `op_cluster` | **独立于上游翻译/概要的 100+ 语种自适应双层增量聚类 + 三态增量升级门控（`lead / redundant / upgrade`）**：**L1** ICU 词级 MinHash LSH（`GIN` 索引）→ **L2** 宏观概要 + 微观全文分段离散度向量（默认 `Qwen3-Embedding-0.6B` 1024d `HNSW` + 向量空间自动基准校准）→ **L3** 跨语种偏移补偿高置信直通 → **L4** 高于 `hard_neg_mean` 的真灰区大模型骨架精判（未配模型时自动回退本地几何精判）；默认启用 `lead_and_upgrades` 门控：**短快讯首发即出（`lead`）、同质重复转载拦截（`redundant`）、后续深度实质补充长文自动放行升级下游数据（`upgrade`）** | `clusters`、`cluster_members`（自带成员标题与来源快照，零跨应用查表）；向 `ingest.item_card` 贡献同事件多源对比抽屉 |
