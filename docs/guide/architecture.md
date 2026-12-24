# 整体架构与设计哲学

**OmniWeaver 是 AI 时代，数据驱动的个人定制应用工作台。**

平台采用经典的**微内核模式（Microkernel Pattern）+ 对象能力安全模型（Object-Capability Model）+ 类 Linux `apt` 单一软件包有向无环图（DAG）**：底座微内核零业务代码、近乎不可变；账号、浏览器、采集、AI、工作流、结构化数据仓库、消息推送、独立站点页面、纯无状态公共库、纯 Skill 扩展包与用户专题全部作为平权的一等**应用（App）**运行在微内核之上，由 AI 通过双 MCP 网关一站式构建与演进。

---

## 一、七大核心设计原则与经典设计模式

1. **KISS、SOLID 与奥卡姆剃刀**：
   - 同一类职责全平台只保留**唯一一套正交机制**，历史遗留的双轨接口或兼容垫片彻底清零；
   - 单一非特权 Docker 容器 + 原生 PostgreSQL + 内存 `esbuild` 热编译 + 真实操作系统文件目录树，绝不引入 ORM、外部消息队列（Kafka/Redis）、重型嵌套容器沙箱或死板的前端共享组件库。
2. **微内核模式（Microkernel Pattern，同 VS Code / Linux）**：
   - 底座微内核（`apps/server/src/kernel/`）只负责主体身份（`principal`）、统一依赖图（`graph`）、配置指针与修订回滚（`records`）、所有者隔离文件树（`files`）、变更审计（`audit`）、标准事件总线与双 MCP 网关（研发态 `/mcp` + 业务态 `/api/mcp`）。
3. **对象能力模式（Object-Capability Model：虚拟 `import` 三位一体）**：
   - **虚拟 `import` 同时完成「代码调用 + 依赖图建边 + 运行时/独立页权限授予」三件事**：
     - 调应用：`import { query, upsert } from '@omniweaver/apps/datasets'`
     - 引配置：`import intelDs from '@omniweaver/records/datasets/dataset/ai_intel_items'`（返回只读内存指针句柄 `RecordHandle`，无需先冗余导入宿主应用）
   - 彻底取消应用自声明的 `manifest.permissions`；没有虚拟 `import`，代码在物理上就拿不到目标应用代理或配置句柄。
4. **声明式单一事实来源（Declarative SSOT）与定义/状态分离**：
   - 应用固定表唯一在 `manifest.tables` 声明并幂等演进；动态专题业务表唯一通过 `datasets` 配置记录托管；
   - 配置定义表（如 `ingest_sources`、`pipelines`）与高频运行态游标表（`ingest_source_states`、`pipeline_states`）物理分离，使任何配置记录（含 `childTables` 子表如 `pipeline_nodes`）均支持**整行快照回滚与整行导出**；
   - 运行时依赖图以保存时实时扫描的代码虚拟 `import`、表单 `ref` 与 Pub/Sub 固定外层订阅头为唯一真相；归属边（`uses` / `contains`）与自指边不视为依赖环。
5. **类 `apt` / `yum` 单一软件包有向无环图（DAG & 两步卸载守卫）**：
   - 分发、运行、归属、安装与卸载的唯一单元都是**应用（Application）**；全平台只有**「依赖 / 归属」**一类统一有向边（存于 `public.platform_edges`，含 `应用 → 数据表` 单一所有权边）；
   - 应用**没有停用（disabled）状态**——要么已安装可用，要么卸载；受保护的系统内置应用与默认「自定义应用（`workspace`）」不提供卸载；任何外部被依赖入度 `> 0` 的应用或配置均禁止删除并列出完整阻塞链；所有卸载与删除强制执行「影响预览 → 一次性 `confirmToken` 确认」两步流程。
6. **开闭原则与依赖倒置（OCP & DIP）**：
   - 新增应用、采集适配器、推送渠道或 UI 扩展积木（`contributes` → `extensionPoints`，如向 `ingest.item_card` 贡献译文、标签与聚类卡片）对底座与宿主应用**零代码侵入**；
   - 上层逻辑仅依赖 `agent` 的 `smart / fast / embedding` 抽象槽位，不耦合具体厂商模型。
7. **契约语义化版本与上架安全双审**：
   - 内部实现一步到位重构、零兼容代码；对外公开契约遵循语义化版本号（`manifest.version`）；
   - 本地自建自由敏捷，社区/应用商店发布经 `platform/security-review` 执行「6 项强制基线清单 + 开放式意图一致性深度审计」。

---

## 二、极简两层模型：应用 → 配置记录

| 概念 | 定义 | 拥有什么 | 典型实例 |
| --- | --- | --- | --- |
| **应用（Application）** | 平台唯一的一等资产、运行、隔离、安装与卸载单元（类比 `apt` 软件包） | 可选代码 + `manifest.tables` 专属表 + `skills/*.md` 规范 + 关联配置记录 + 独立文件目录 `data/files/apps/<appId>/` + `<appId>:*` 密钥空间 + `<appId>.*` 事件空间 + UI / 专题页面 | 内置系统引擎（`accounts`、`browser`、`ingest`、`agent`、`pipeline`、`datasets`、`notify`、`pages`）、纯无状态库（`ingest_sdk`，`library: true`）、纯 Skill 扩展包、用户专题应用（`topic_ai_intel`）、默认保护容器「自定义应用（`workspace`）」 |
| **配置记录（Record）** | 宿主应用受控表中的一行定义数据（`platform_records` 仅存纯指针） | 不直接建裸表（结构化沉淀统一用 `datasets`），支持修订历史一键回滚与多应用共享引用 | 站点登录驱动、采集协议适配器、数据源、发现任务、数据工作流（含节点）、数据集、推送渠道、专题页面 |

- **不设应用 `kind` 字段、不做按名称前缀拦截**：应用在侧边栏与详情弹窗中的呈现完全由它实际包含的资产（数据表、Skills、关联配置与页面、依赖应用）自然决定；一切架构边界按结构与对象能力校验（如 `library: true` 严禁声明表、视图或写操作）。

---

## 三、两大协作支柱

### 1. 主动调用：前后端统一的虚拟 `import`

无论是后端应用 `.ts`、工作流节点代码，还是前端页面 `<script type="module">`，均使用完全一致的虚拟 `import` 语法：

```ts
import { query, upsert } from '@omniweaver/apps/datasets';
import signalsDs from '@omniweaver/records/datasets/dataset/ai_signals';

const { items } = await query({ dataset: signalsDs, limit: 20 });
```

底座 `esbuild` 编译器在后端将其绑定为进程内跨应用受控上下文切换，在前端页面自动编译为受控 RPC 桩并自动生成 `/p/<appId>/<pageId>` 独立站的服务端最小权限白名单。

### 2. 异步流转：8 字段标准信封 Pub/Sub + 类连接池高并发缓冲池

所有事件固定采用**外层 7 个框架必填身份头 + 内层唯一自由字段 `data`** 的两层结构：

```json
{
  "id": "019beb42-...",
  "time": "2026-12-23T08:00:00.000Z",
  "type": "pipeline.completed",
  "app": "pipeline",
  "record": "pipeline:pipeline:base_ingest",
  "origin": "ingest:source:feishu_group_9",
  "trace": ["trace:019beb41-...", "ingest:source:feishu_group_9", "pipeline:pipeline:base_ingest"],
  "data": {
    "items": [{ "title": "...", "category": "AI", "tags": ["Qwen3", "开源"] }]
  }
}
```

- **外层固定头算硬依赖，`data.*` 算动态过滤**：工作流订阅具体 `record` 或 `origin` 时自动在 `platform_edges` 建立依赖保护边；订阅 `data.category === "AI"` 或 `data.tags` 包含某标签时做逐条消息级过滤，不与单个数据源死绑。
- **按订阅者独立的连接池式并发槽 + 有界内存缓冲池**：每条工作流默认拥有 `concurrency: 32` 独立并发槽 + `bufferSize: 4096` 内存 FIFO 缓冲池（不做微批聚合、不落库排队），高吞吐且慢下游互不阻塞。
