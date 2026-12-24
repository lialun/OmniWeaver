# AI 智能体（`agent`）

`agent` 是整个平台统一的大模型与语义向量网关及内置 AI 助手。所有上层应用与工作流均通过虚拟 `import { complete, embed, model_info } from '@omniweaver/apps/agent'` 调用 `smart / fast / embedding` 抽象逻辑槽位，无需各自维护 API Key（业务能力 MCP 网关已下沉至底座 `/api/mcp`）。

## 核心能力

1. **两层智能模型路由（不做价格管理）**
   - `smart`（主力高智能）：用于复杂分析、代码生成、多步工具调用；
   - `fast`（轻量快速）：用于摘要、分类、轻量提取。
   - 支持 OpenAI / Anthropic / Gemini / DeepSeek / OpenRouter / 硅基流动 / 本地 Ollama 等兼容协议，API Key 加密存放在 Vault（`agent_*`）。
2. **模型能力窗口自动识别与在线模型发现（`agent.model_info` / `agent.discover_models`）**
   - 不在代码内硬编码维护易过时的模型列表，优先从用户所连服务端点 `GET /models` 原生读取上下文长度与最大输出上限，其次匹配后台 24h 本地缓存的公开第三方模型元数据目录（支持同时在设置页手动填写数值覆写），对外提供 `agent.model_info` 供翻译、概要等算子自适应模型窗口。
   - 支持同一服务商连接与加密密钥一键复用，并在线拉取可选模型列表点选分配。
3. **双模跨语言语义向量网关与向量空间自动基准校准（`agent.embedding_info` / `agent.embed` / `agent.calibrate_embedding` / `agent.select_slot`）**
   - **可选内置跨语言长窗口本地向量服务**：`compose.yaml` 内置本地 `llama.cpp` 向量容器（`Qwen/Qwen3-Embedding-0.6B-GGUF` `Q8_0`，`1024` 维，`4096 Tokens` 运行窗口，`--pooling last`，Apache-2.0 协议，常驻内存 ~870 MiB），原生支持中、英、日、韩、法、德、西、俄、阿等 **100+ 语种高精度跨语言对齐**；
   - **自动部署探测与勾选联动**：平台自动检测内置 `embedding` 容器是否实际部署在线（`builtinDeployed`）——**已部署时**默认勾选启用内置模型；**未部署时**（如低配机器跳过 `embedding` 容器）绝不默认勾选，引导用户在设置页添加并勾选外部 OpenAI `/embeddings` 兼容向量服务（如硅基流动 `Qwen/Qwen3-Embedding-0.6B` / `BAAI/bge-m3`、OpenAI `text-embedding-3`、Ollama 等），也可在内置与外部模型间一键勾选切换；
   - **向量空间自动基准校准（零手工调参）**：不同向量模型的余弦分数刻度差异极大（例如有的模型无关文本底噪 `0.25`，有的对比学习模型底噪高达 `0.85`）。平台对每个 `embeddingSpace` 自动运行一次仅 10 句话的多语种探针（测量「完全无关底噪 `noise_mean`」「同行业不同主体干扰 `hard_neg_mean`」「同语种同事件峰值 `same_event_mean`」「跨语种同事件峰值 `cross_lang_mean`」），自动推导出专属的高置信阈值、灰区下界与跨语种补偿量并持久化到 `embedding_calibrations`，无论切换何种模型均开箱即达最佳聚类精度。
4. **按端点可调并发舱壁、`429` 自动退避重试与动态应用名 Token 账单**
   - **按模型端点独立并发信号量与 `429` 重试**：每个外部模型档案可单独配置最大并发度（`max_concurrency`，默认 `32`；内置本地 CPU 向量默认 `4`），遇到上游 `HTTP 429` 或瞬态 `5xx` 时优先遵循 `Retry-After` 响应头执行带随机抖动的指数退避重试；
   - **零硬编码动态应用拆账**：`agent_usage` 记录全链路 `trace_id`，`agent.usage_summary` 动态从应用注册表读取应用实时展示名称，新增任何应用无需修改 `agent` 代码。
5. **内置对话与底座 `/api/mcp` 业务网关完全同构**
   - 无论是左侧边栏「工作台」分组下的 **AI 助手**（`ui/assistant.html`），还是底座对外暴露的业务 MCP 网关 **`/api/mcp`**，暴露的都是同一套三层渐进式接口：
     - `discover`：不传参返回应用目录；传 `appId` 或 `query` 展开公开 Actions（含 `requiresSkills`）与 Skills 摘要；
     - `read_skill`：按需加载指定 Skill 的完整 Markdown 规范，并在当前会话标记已读；
     - `invoke`：执行任意 `public: true` 业务方法（若带有未读的 `requiresSkills` 则拦截返回 `SKILL_REQUIRED`）。
   - 内置 AI 助手在此基础上额外支持按 `uiHint`（`table / card / status / timeline / markdown`）以及上层应用贡献的 **`agent.channel`** 与 **`agent.tool_ui`** 声明式扩展点做渐进增强：
     - **`agent.channel`（动态会话分类频道）**：纯后台/工具型自动化应用（如 `repair` 自动修复、`discover` 信源发现）无需自建独立工作台页面，通过该扩展点即可在 AI 助手左侧会话栏动态呈现 **`全部 | 💬 对话 | 🛠️ 自动修复 | 🔭 信源发现`** 分类筛选；
     - **`agent.tool_ui`（数据与视图解耦的分步轨迹与交互卡片 + 内外部 AI 同源）**：所有业务 Action 始终返回全量自包含的纯语义 JSON（含 `steps[]` 执行轨迹与 `nextActions[]`，保证外部 `/api/mcp` 客户端如 Claude Desktop / Cursor 无损读取与操作）；内部 AI 助手在执行中通过 `agent.tool.progress` SSE 实时流式展示每一步进度，并在完成后通过确定性 `tool_ui` 映射渲染步骤时间轴、变更对比、真实样本与一键操作按钮（如一键回滚快照、唤起 `accounts/ui/connect.html` 弹窗重登或一键接入候选源），且系统规则自动提示模型无需重复抄写卡片明细（详见随包 Skill `agent/chat-ui-authoring`）。

## 数据表（`app_data`）

- `agent_models`：本机模型端点配置、`tier`（`smart` / `fast` / `embedding`）、`is_default` 与 `max_concurrency` 并发舱壁上限
- `agent_usage`：每次调用的应用归属、全链路 `trace_id`、Token 与耗时记录
- `embedding_calibrations`：各向量空间的多语种余弦刻度自动基准校准参数
- `agent_conversations` / `agent_messages`：内置对话历史、工具轨迹与 UI 卡片块
