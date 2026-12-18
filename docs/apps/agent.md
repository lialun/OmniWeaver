# AI 智能体（`agent`）

`agent` 是整个平台统一的大模型网关、内置 AI 助手与业务能力 MCP 网关，所有上层模块需要调用大模型时均通过 `agent.complete` 路由，无需各自维护 API Key。

## 核心能力

1. **两层智能模型路由（不做价格管理）**
   - `smart`（主力高智能）：用于复杂分析、代码生成、多步工具调用；
   - `fast`（轻量快速）：用于摘要、分类、轻量提取。
   - 支持 OpenAI / Anthropic / Gemini / DeepSeek / OpenRouter / 硅基流动 / 本地 Ollama 等兼容协议，API Key 加密存放在 Vault（`agent_*`）。
2. **Token 用量观测**
   - 仅作为 `agent` 应用自身的一部分存在（不安装 `agent` 即无 AI 用量页签），按模型与调用方统计调用次数、输入/输出 Token 与延迟。
3. **内置对话与外部业务 MCP 完全统一**
   - 无论是左侧边栏的 **AI 助手工作台**（`ui/assistant.html`），还是面向外部客户端的 **`/hooks/agent/mcp`**，暴露的都是同一套三层渐进式接口：
     - `discover`：不传参返回模块目录；传 `moduleId` 或 `query` 展开公开 Actions（含 `requiresSkills`）与 Skills 摘要；
     - `read_skill`：按需加载指定 Skill 的完整 Markdown 规范，并在当前会话标记已读；
     - `invoke`：执行任意 `public: true` 业务方法（若带有未读的 `requiresSkills` 则拦截返回 `SKILL_REQUIRED`）。
   - 内置 AI 助手在此基础上额外支持按 `uiHint`（`table / card / status / timeline / markdown`）将工具返回渲染为富交互卡片。

## 数据表（`app_data`）

- `agent_models`：模型配置与 `tier`（`smart` / `fast`）、`is_default`
- `agent_usage`：每次调用的 Token 与耗时记录
- `agent_conversations` / `agent_messages`：内置对话历史、工具轨迹与 UI 卡片块
