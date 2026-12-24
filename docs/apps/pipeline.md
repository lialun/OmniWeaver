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

## 配套通用算子应用（`op_enrich` & `op_cluster`）

| 算子应用 | 核心能力 | 专属数据表 & 扩展贡献 |
| --- | --- | --- |
| `op_enrich` | **单次大模型调用统一增强（翻译 + 概要 + 标签，`<= 1` 次 `fast` 调用）**：20+ 语种本地 0-Token 探测，三项能力独立开关，全部已满足或未配模型时 0-Token 直通；需要增强时在 1 次调用内同时产出译文、核心事实概要（区分 `single_event` 与 `digest` 合集）及领域分类 + 3~6 个主题标签 | `translations`、`summaries`、`entity_tags`；向 `ingest.item_card` 贡献译文、概要与分类/标签胶囊 |
| `op_cluster` | **独立于上游翻译/概要的 100+ 语种自适应双层增量聚类**：**L1** ICU 词级 MinHash LSH（`GIN` 索引）→ **L2** 宏观概要 + 微观全文分段离散度向量（默认 `Qwen3-Embedding-0.6B` 1024d `HNSW` + 向量空间自动基准校准）与动态 IDF 主角词召回 → **L3** 跨语种偏移补偿 + 对称焦点融合 → **L4** 双模灰区精判（已配 `fast` 模型走跨语种骨架精判，未配模型走本地几何离散度精判），物理隔离综述合集黑洞 | `clusters`、`cluster_members`（自带成员标题与来源快照，零跨应用查表）；向 `ingest.item_card` 贡献同事件多源对比抽屉 |
