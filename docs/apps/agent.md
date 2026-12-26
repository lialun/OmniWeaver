# AI 智能体（`agent`）

`agent` 是整个平台统一的大模型与语义向量网关及内置 AI 助手。所有上层应用与工作流均通过虚拟 `import { complete, embed, model_info } from '@omniweaver/apps/agent'` 调用 `smart / fast / embedding` 抽象逻辑槽位，无需各自维护 API Key（外部客户端 MCP 网关统一由微内核底座 `/mcp` 承载）。

## 核心能力

1. **物理类型与能力槽位正交解耦 + 应用级默认档位路由**
   - 模型物理类型仅区分 `chat`（对话与推理模型）与 `embedding`（语义向量模型）；全局能力槽位 `smart`（主力深度推理）与 `fast`（轻量高频批处理，默认可跟随 `smart`）通过独立槽位表 `agent_slots` 绑定，任意对话模型均可自由指派或复用；
   - 各消费 AI 的应用与流水线通过 `agent.ai_consumer` 自声明默认复杂度档位（`smart` 或 `fast`），用户亦可在「系统设置 → AI 模型 → 功能路由」中按需单独覆盖。
   - 支持 OpenAI / Anthropic / Gemini / DeepSeek / OpenRouter / 硅基流动 / 本地 Ollama 等兼容协议，API Key 加密存放在 Vault（`agent_*`）。
2. **四级非阻塞模型窗口识别与在线模型发现（`agent.model_info` / `agent.discover_models`）**
   - 按「P1 用户手动覆写 → P2 所连服务端点 `GET /models` 原生参数落库 → P3 落盘持久化的公开模型目录缓存 `data/files/apps/agent/model_catalog.json`（后台异步静默刷新，读接口零外网阻塞）→ P4 稳健基线 + 调用期 `max_tokens` 超限自适应收敛」四级顺序解析上下文与最大输出上限，对外提供毫秒级 `agent.model_info`。
   - 支持同一服务商连接与加密密钥一键复用，并在线拉取可选模型列表点选分配。
3. **双模跨语言语义向量网关与向量空间自动基准校准（`agent.embedding_info` / `agent.embed` / `agent.calibrate_embedding` / `agent.select_slot`）**
   - **可选内置跨语言长窗口本地向量服务**：`compose.yaml` 内置本地 `llama.cpp` 向量容器（`Qwen/Qwen3-Embedding-0.6B-GGUF` `Q8_0`，`1024` 维，`4096 Tokens` 运行窗口，`--pooling last`，Apache-2.0 协议，常驻内存 ~870 MiB），原生支持中、英、日、韩、法、德、西、俄、阿等 **100+ 语种高精度跨语言对齐**；
   - **自动部署探测与勾选联动**：平台自动检测内置 `embedding` 容器是否实际部署在线（`builtinDeployed`）——**已部署时**默认勾选启用内置模型；**未部署时**（如低配机器跳过 `embedding` 容器）绝不默认勾选，引导用户在设置页添加并勾选外部 OpenAI `/embeddings` 兼容向量服务（如硅基流动 `Qwen/Qwen3-Embedding-0.6B` / `BAAI/bge-m3`、OpenAI `text-embedding-3`、Ollama 等），也可在内置与外部模型间一键勾选切换；
   - **向量空间自动基准校准（零手工调参）**：不同向量模型的余弦分数刻度差异极大（例如有的模型无关文本底噪 `0.25`，有的对比学习模型底噪高达 `0.85`）。平台对每个 `embeddingSpace` 自动运行一次仅 10 句话的多语种探针（测量「完全无关底噪 `noise_mean`」「同行业不同主体干扰 `hard_neg_mean`」「同语种同事件峰值 `same_event_mean`」「跨语种同事件峰值 `cross_lang_mean`」），自动推导出专属的高置信阈值、灰区下界与跨语种补偿量并持久化到 `embedding_calibrations`，无论切换何种模型均开箱即达最佳聚类精度。
4. **按端点可调并发舱壁、`429` 自动退避重试与动态应用名 Token 账单**
   - **按模型端点独立并发信号量与 `429` 重试**：每个外部模型档案可单独配置最大并发度（`max_concurrency`，默认 `32`；内置本地 CPU 向量默认 `4`），遇到上游 `HTTP 429` 或瞬态 `5xx` 时优先遵循 `Retry-After` 响应头执行带随机抖动的指数退避重试；
   - **零硬编码动态应用拆账**：`agent_usage` 记录全链路 `trace_id`，`agent.usage_summary` 动态从应用注册表读取应用实时展示名称，新增任何应用无需修改 `agent` 代码。
5. **内置 AI 助手渐进式工具编排与声明式卡片扩展**
   - 左侧边栏「工作台」分组下的 **AI 助手**（`ui/assistant.html`）通过三层渐进式工具发现与调用所有应用的 `public: true` 领域方法：
     - `discover`：不传参返回应用目录；传 `appId` 或 `query` 展开公开 Actions（含 `requiresSkills`）与 Skills 摘要；
     - `read_skill`：按需加载指定 Skill 的完整 Markdown 规范，并在当前会话标记已读；
     - `invoke`：执行任意 `public: true` 业务方法（若带有未读的 `requiresSkills` 则拦截返回 `SKILL_REQUIRED`）。
   - 执行步骤标题自动读取各应用 `manifest.json` 声明的多语言 `action.title`（零跨应用硬编码，所有内置及第三方应用完全平权），并支持上层应用贡献 **`agent.channel`** 与 **`agent.tool_ui`** 声明式扩展点：
     - **`agent.channel`（动态会话分类频道）**：纯后台/工具型自动化应用（如 `repair` 自动修复、`discover` 信源发现）无需自建独立工作台页面，通过该扩展点即可在 AI 助手左侧会话栏动态呈现 **`全部 | 💬 对话 | 📦 应用管家 | 🛠️ 自动修复 | 🔭 信源发现`** 分类筛选；
     - **`agent.tool_ui`（数据与视图解耦的分步轨迹与交互卡片）**：所有业务 Action 始终返回全量自包含的纯语义 JSON（含 `steps[]` 执行轨迹与 `nextActions[]`，保证外部 `/mcp` 客户端无损读取与操作）；内部 AI 助手在执行中通过会话级 `agent.stream.<conversationId>` SSE 实时流式展示每一步进度，并在完成后通过确定性 `tool_ui` 映射渲染步骤时间轴、变更对比、真实样本与一键操作按钮（详见随包 Skill `agent/chat-ui-authoring`）；
     - **通用反向控制（IoC）能力扩展（`platform.consumer_controls` / `platform.object_settings` / `platform.package_copilot`）**：`agent` 内部对业务消费端零感知、零硬编码；任何内置或第三方应用只需在界面传入自描述上下文（`consumerKey` 与可选 `assistant` 提示词规约），即可自动获得按消费者粒度的模型档位选择器与上下文 AI 调优入口，卸载 `agent` 时亦零死链、零报错优雅降级。

## 数据表（`app_data`）

- `agent_models`：模型端点配置档案、`kind`（`chat` / `embedding`）、原生探测参数与 `max_concurrency` 并发舱壁上限
- `agent_slots`：全局三大能力槽位（`smart` / `fast` / `embedding`）当前绑定指针
- `agent_routes`：按应用或流水线的模型路由自定义覆写记录
- `agent_usage`：每次调用的应用归属、全链路 `trace_id`、Token（含缓存命中）与耗时记录
- `embedding_calibrations`：各向量空间的多语种余弦刻度自动基准校准参数
- `agent_conversations` / `agent_messages`：内置对话历史、工具轨迹与 UI 卡片块
