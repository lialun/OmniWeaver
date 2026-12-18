# 快速上手

OmniWeaver 采用 **Docker Compose 一键部署**，你不需要在宿主机手工配置 Node.js、数据库或沙箱环境。

## 一、系统由哪些组件组成？

默认部署包含 **3 个核心容器组件**，各司其职：

| 组件（Compose 服务） | 职责 | 默认端口 / 数据路径 |
| --- | --- | --- |
| **`db`**（PostgreSQL 17） | 存储 4 张平台系统表（`public`）和所有业务原生表（`app_data`） | `127.0.0.1:5432` · `./data/postgres` |
| **`server`**（后端与隔离沙箱） | 提供 HTTP API、22 个 MCP 工具（`/mcp`）、内存事件总线与模块隔离执行器 | `127.0.0.1:3000` · `./data/*` |
| **`web`**（极简前端工作台） | 提供左侧插槽、系统设置与右侧 100% 自由的 `sandboxed iframe` 画布，代理访问后端 | `http://127.0.0.1:8080` |

## 二、安装与启动（Docker Compose）

只需要一台已安装 **Docker** 与 **Docker Compose** 的机器，3 条命令即可启动：

```sh
# 1. 拉取代码
git clone https://github.com/<your-org>/OmniWeaver.git
cd OmniWeaver

# 2. 生成本地 .env（自动创建随机数据库密码与 API_TOKEN）
sh scripts/deploy-init.sh

# 3. 启动全部组件（首次启动会自动执行 apps/server/schema.sql 初始化数据库）
docker compose up -d
```

启动完成后：
- 打开浏览器访问 **`http://127.0.0.1:8080`** 即可进入 OmniWeaver 极简工作台（模块管理、数据表、系统设置）。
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

接入后，直接对 AI 说出你的需求（例如“帮我建一张股票行情表，写一个采集模块并做一个交互看板”），AI 会自动按以下闭环完成开发：

1. 调用 `db_guide` + `module_schema` 读取建表规范与模块 SDK 契约；
2. 调用 `db_tables` 检查已有表，再用 `db_table_create` 在 `app_data` 下创建带注释、主键和索引的原生表；
3. 调用 `module_create` 创建共享库与业务模块（含 `ui/index.html`），通过 `module_check` 与 `module_run` 校验试跑；
4. 调用 `db_explain` 核对查询执行计划，必要时用 `db_index_create` 补索引；
5. 刷新工作台，左侧边栏即刻出现新模块入口，右侧展示完整自定义页面。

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
      - /srv/omniweaver/data/assets:/app/data/assets
```

### 2. 调整内存占用（低配机器）
在 `.env` 中开启低内存模式，并按需在 `compose.override.yaml` 中限制容器内存上限：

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
