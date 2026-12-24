# 快速上手

OmniWeaver 采用 **Docker Compose 一键部署**，你不需要在宿主机手工配置 Node.js、数据库或沙箱环境。

## 一、系统由哪些组件组成？

默认部署包含 **3 个核心容器组件 + 1 个可选内置多语种向量组件**，各司其职：

| 组件（Compose 服务） | 职责 | 默认端口 / 资源与数据路径 |
| --- | --- | --- |
| **`db`**（PostgreSQL 17 + `pgvector`） | 存储平台登记表（`public`）和所有业务原生表（`app_data`，含 HNSW / GIN 索引） | `127.0.0.1:5432` · `./data/postgres` |
| **`server`**（微内核与热加载执行器） | 提供 HTTP API、双 MCP 网关（`/mcp` 与 `/api/mcp`）、`/files/apps/:appId/*` 流式媒体网关、`/p/*` 独立站渲染与进程内 ESM 热重载 | `127.0.0.1:3000` · `./data/files/apps` |
| **`web`**（极简前端工作台） | 提供语义分组侧边栏、应用管理、只读表浏览、声明式系统设置与右侧 `sandboxed iframe` 画布，反向代理访问后端 | `http://127.0.0.1:8080` |
| **`embedding`**（可选内置向量模型） | 本地 CPU 运行 **`Qwen/Qwen3-Embedding-0.6B-GGUF`**（`Q8_0`，`1024` 维，`100+` 语种跨语言对齐），零 API 费用支撑跨语种事件聚类与语义检索 | 仅容器内网 `:8080` · 磁盘 `~610 MB` / 内存 `~870 MiB` · `./data/embedding` |

## 二、安装与启动（Docker Compose）

只需要一台已安装 **Docker** 与 **Docker Compose** 的机器。你可以根据机器内存选择 **「完整部署（含内置向量模型）」** 或 **「轻量部署（不部署内置向量模型，改配外部 API）」**：

### 方式 A：标准完整部署（含内置 `Qwen3-Embedding-0.6B`，推荐 ≥ 4 GiB 内存）

```sh
# 1. 拉取代码并生成本地 .env（自动创建随机数据库密码与 API_TOKEN）
git clone https://github.com/<your-org>/OmniWeaver.git
cd OmniWeaver
sh scripts/deploy-init.sh

# 2. 下载内置多语种向量权重 Qwen3-Embedding-0.6B-Q8_0.gguf（Apache-2.0，约 610 MB）
mkdir -p data/embedding
curl -fL "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf" \
  -o data/embedding/Qwen3-Embedding-0.6B-Q8_0.gguf

# 3. 启动全部组件（首次启动会自动执行 apps/server/schema.sql 初始化数据库）
docker compose up -d
```

> 启动后，平台会自动探测到内置 `embedding` 容器在线，并在 **「系统设置 → AI 模型与用量」** 中**默认勾选**「平台内置多语言长窗口向量模型（`Qwen3-Embedding-0.6B`）」，开箱即享零成本跨语种聚类。

### 方式 B：轻量部署（不启动内置 `embedding` 容器，立省 ~870 MiB 内存）

如果你在 1~2 GiB 低配云主机上运行，或不希望在本地占用约 `870 MiB` 内存运行向量模型，**完全可以不下载权重、不部署 `embedding` 容器**，仅启动 3 个核心组件：

```sh
sh scripts/deploy-init.sh
docker compose up -d db server web
```

> 未部署内置 `embedding` 容器时，平台内部会自动检测并识别为“未部署”，设置页中的内置向量模型**不会默认勾选**（呈未勾选提示态）；你只需在 **「系统设置 → AI 模型与用量」** 中添加并勾选任意外部 OpenAI 兼容 Embedding 服务（如硅基流动 `Qwen/Qwen3-Embedding-0.6B` / `BAAI/bge-m3`、OpenAI `text-embedding-3-small`、Ollama 等），平台会自动对该外部模型的向量空间完成一次基准刻度校准，无需手工调参。

启动完成后：
- 打开浏览器访问 **`http://127.0.0.1:8080`** 即可进入 OmniWeaver 极简工作台（侧边栏底部统一收口为「应用管理」与「系统设置」）。
- 后端 MCP 端点位于 **`http://127.0.0.1:3000/mcp`**。

## 三、接入 MCP 客户端

从刚才生成的 `.env` 文件中读取 `API_TOKEN`，在 Claude Code / Cursor / Codex 等支持 Streamable HTTP MCP 的客户端中添加配置：

```json
{
  "mcpServers": {
    "omniweaver": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer <你的 API_TOKEN>"
      }
    }
  }
}
```

接入后，直接对 AI 说出你的需求（例如“帮我创建一个 AI 前沿情报专题，采集数据源、配置工作流打分沉淀并生成独立专题站页面”），AI 会自动按以下闭环完成开发：

1. 调用 `skills_list` / `skills_read` 阅读架构与各应用前置规范；
2. 调用 `app_create` 创建应用，通过 `datasets.create` 创建带索引与 `extra jsonb` 的结构化数据集；
3. 通过 `ingest.sources_save` 与 `pipeline.save / node_save` 编排数据采集与虚拟 `import` 工作流，并用 `pipeline.dry_run` 校验；
4. 通过 `pages.save` 创建响应式专题页面（自动挂载至工作台侧边栏并开放 `/p/<appId>/<pageId>` 独立站访问）。

## 四、常见按需调整（仍在 Docker Compose 内完成）

### 1. 修改数据持久化路径
默认数据存放在仓库目录下的 `./data/`（其中 PostgreSQL 数据在 `./data/postgres`）。如需放到宿主机其他磁盘目录（如 `/srv/omniweaver/data`），创建 `compose.override.yaml` 覆盖挂载路径即可：

```yaml
services:
  db:
    volumes:
      - /srv/omniweaver/data/postgres:/var/lib/postgresql/data
  server:
    volumes:
      - /srv/omniweaver/data/files:/app/data/files
```

### 2. 调整内存占用与按需启停内置向量模型（低配机器）
内置向量服务采用 **`Qwen/Qwen3-Embedding-0.6B-GGUF`（`Q8_0` 量化）**，常驻内存约 **`870 MiB`**（`compose.yaml` 限制上限 `1280m`）。在 2 GiB 等低配主机上：
1. **推荐不部署内置 `embedding` 容器**，仅启动核心三件套（`docker compose up -d db server web`；若已启动可执行 `docker compose stop embedding && docker compose rm -f embedding`），再前往 **「系统设置 → AI 模型与用量」** 绑定并勾选外部云端 Embedding API；
2. 同时可在 `.env` 中开启低内存模式，并在 `compose.override.yaml` 中限制 `db` 与 `server` 内存上限：

```ini
# .env
LOW_MEMORY_MODE=true
```

```yaml
# compose.override.yaml
services:
  db:
    mem_limit: 512m
  server:
    mem_limit: 1g
```

### 3. 使用外部已有的 PostgreSQL
如果你已有独立的 PostgreSQL 实例，无需启动内置 `db` 容器。在 `compose.override.yaml` 中将 `server` 的 `DATABASE_URL` 指向你的外部 PG，然后仅启动 `server` 和 `web`：

```yaml
# compose.override.yaml
services:
  server:
    environment:
      DATABASE_URL: postgresql://<user>:<password>@<your-pg-host>:5432/<your-db>
    depends_on: []
```

首次接入外部 PG 时，将 `apps/server/schema.sql` 导入该库（语句均为 `IF NOT EXISTS`，幂等安全），再执行：

```sh
docker compose up -d --no-deps server web
```

::: tip 下一步
- 想全面了解底座提供的所有原子能力与职责边界？阅读 [平台基建：能力全景](/base/overview)。
- 想了解建表硬约束与索引调优机制？阅读 [原生 PostgreSQL 数据治理](/base/database)。
- 想了解环境变量、安全边界与 GitHub Pages 文档发布？阅读 [自托管部署与安全模型](/operations/deployment)。
:::
