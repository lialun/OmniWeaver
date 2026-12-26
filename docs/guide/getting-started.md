# 快速上手

OmniWeaver 采用 **单文件 `compose.yaml` 零配置一键部署**——无论是 Windows、macOS、Linux 还是各类 NAS（群晖 / 飞牛 / Portainer / 1Panel），**无需运行任何 `.sh` 脚本、无需提前准备 `.env`、也无需手工下载模型或导入 SQL**，一条命令即可拥有完整体系。

## 一、默认包含哪些组件？

默认部署自动拉起 **3 个开箱即用的容器组件**，对外仅暴露 **1 个统一端口（`127.0.0.1:8080`）**：

| 组件（Compose 服务） | 职责 | 默认端口与持久化路径 |
| --- | --- | --- |
| **`omniweaver`**（前后端一体微内核） | 同时承载极简响应式 Web 工作台、微内核 API、双通道 MCP 网关（`/mcp` 与 `/api/mcp`）、`/files/apps/:appId/*` 流式媒体网关、`/p/:appId/:pageId` 独立公开专题站与进程内 ESM 热重载 | `http://127.0.0.1:8080` · `./data/files` |
| **`db`**（内置 PostgreSQL 17 + `pgvector`） | 存储微内核系统登记表（`public`）与所有应用原生业务表（`app_data`，含 HNSW / GIN 索引）；启动自动完成建表与跨版本事务迁移 | 仅容器内网 `:5432` · `./data/postgres` |
| **`embedding`**（内置本地多语种向量服务） | 本地 CPU 运行 **`Qwen/Qwen3-Embedding-0.6B-GGUF`**（`Q8_0`，`1024` 维，`100+` 语种跨语言对齐）；首次启动自动在海内外多源（HuggingFace / 魔搭 ModelScope / HF-Mirror）间断点下载并校验 SHA-256 | 仅容器内网 `:8080` · `./data/embedding` |

## 二、一键安装与启动（面向所有用户）

只需将仓库中的 [`compose.yaml`](https://github.com/lialun/OmniWeaver/blob/main/compose.yaml) 放入任意空文件夹（或克隆本仓库），执行一条命令：

```sh
docker compose up -d
```

- **立即可用**：首次启动时微内核自动按依赖拓扑顺序预装 14 个纯净核心系统应用（不含任何预置站点登录驱动、采集适配器或第三方业务数据），并内置双架构无头浏览器（`amd64` 预装 `Chrome + Obscura`，`arm64` 预装 `Chromium + Obscura`）。打开浏览器访问 **`http://127.0.0.1:8080`** 即可直接进入 OmniWeaver 工作台（无需等待首次约 `610 MB` 的本地向量模型在后台下载完毕，下载完成后平台会自动探测在线并在「系统设置 → AI 模型与用量」中默认启用）。
- **AI 驱动的应用市场与离线打包**：在 **「应用管理」** 页可随时在线安装或升级专题与系统应用、将自建应用经零隐私安全体检打包下载为 `.zip` 离线分享包、拖入 `.zip` 一键导入，或向官方 GitHub 应用市场提交纯文本 PR（全程由右侧 **AI 应用管家**驱动，无冲突时 0 Token 极速直装，存在本地定制重叠时自动三路智能合并，并支持不删业务数据的一键版本回退）。
- **日常升级**：拉取最新镜像并重启即可，微内核会在启动事务中自动完成数据库结构与内置系统应用平滑升级：
  ```sh
  docker compose pull && docker compose up -d
  ```

## 三、接入 MCP 客户端（Claude Code / Cursor / Codex）

1. 打开工作台左下角 **「系统设置 → AI 与 MCP 接入」**；
2. 选择权限范围（**全栈研发与业务 `/mcp + /api/mcp`** 或 **仅公开业务方法 `/api/mcp`**），点击 **「生成接入令牌」**；
3. 点击 **「复制 MCP JSON 配置」**，粘贴至你的 AI 客户端配置中：

```json
{
  "mcpServers": {
    "omniweaver": {
      "url": "http://127.0.0.1:8080/mcp",
      "headers": {
        "Authorization": "Bearer ow_mcp_<你在界面生成的专属令牌>"
      }
    }
  }
}
```

接入后，直接用自然语言向 AI 描述你的需求（例如：“帮我创建一个 AI 前沿情报专题，采集数据源、配置工作流打分沉淀并生成独立专题站页面”），AI 会自动阅读内置 `Skills`、建表、编排采集与工作流并发布页面。

## 四、高阶按需裁剪（面向已有外部数据库或云端 API 的进阶用户 / AI）

默认部署已经包含完整的内置 PostgreSQL 与本地向量模型。如果你希望**接入自己已有的 PostgreSQL**、**去掉内置本地向量容器以节省 `~870 MiB` 内存**，或修改端口与挂载目录，只需在同一目录新建一个 **`compose.override.yaml`**（无需改动主 `compose.yaml`）：

### 1. 接入自己已有的外部 PostgreSQL（停用内置 `db` 容器）

前置条件：外部 PostgreSQL 版本 `>= 16` 且已安装 `pgvector` 插件（目标库中执行过 `CREATE EXTENSION IF NOT EXISTS vector;` 或账号具备创建扩展权限；**无需手工导入任何 `.sql` 表结构，`omniweaver` 启动时会自动完成幂等建表与版本迁移**）。

新建 `compose.override.yaml`：

```yaml
services:
  db:
    profiles: [disabled]
  omniweaver:
    environment:
      DATABASE_URL: postgresql://<user>:<password>@<your-pg-host>:5432/<your-db>
    depends_on: !reset {}
```

然后执行 `docker compose up -d --remove-orphans` 即可。

### 2. 去掉内置本地 `embedding` 容器（节省 `~870 MiB` 内存，改用外部向量 API）

如果你部署在 1~2 GiB 低内存主机上，或希望统一使用云端 OpenAI 兼容 Embedding API（如硅基流动、OpenAI、Ollama 等），在 `compose.override.yaml` 中加入：

```yaml
services:
  embedding:
    profiles: [disabled]
```

执行 `docker compose up -d --remove-orphans` 卸下本地向量容器后，前往 **「系统设置 → AI 模型与用量」** 添加并勾选任意外部 Embedding 服务，平台会自动完成一次跨语种向量空间刻度校准。

### 3. 修改宿主机端口、局域网/域名访问或自定义数据路径

```yaml
services:
  db:
    volumes:
      - /srv/omniweaver/postgres:/var/lib/postgresql/data
  embedding:
    volumes:
      - /srv/omniweaver/embedding:/models
  omniweaver:
    ports: !override
      - '127.0.0.1:9000:8080'
    environment:
      PUBLIC_BASE_URL: https://omni.example.com
      WEB_ALLOWED_HOSTS: 100.64.0.10,my-nas.local
    volumes:
      - /srv/omniweaver/files:/app/data/files
```

::: tip 下一步
- 想全面了解底座提供的所有原子能力与职责边界？阅读 [微内核基建：能力全景](/base/overview)。
- 想了解生产环境安全边界、全部可选环境变量与单容器云原生部署？阅读 [自托管部署与高阶定制](/operations/deployment)。
:::
