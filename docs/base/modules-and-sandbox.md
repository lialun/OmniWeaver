# 统一模块、Actions 与 Skills

OmniWeaver 的一切上层能力——系统应用、共享协议适配器、登录驱动、看板与工作台——在底座眼里都是同一种对象：**Module（模块）**。

## 1. 进程内 ESM 热加载

- 模块源码与 `manifest.json` 全部托管在 PostgreSQL `public.platform_modules` 表中，带乐观锁版本号（`revision`）。
- 写入时由底座 TypeScript 编译器即时做静态类型诊断，通过后用 `esbuild` 打包为原生 ESM，在非特权 Docker 容器内进程内热加载执行，毫秒级响应，无需重启服务。
- 跨模块复用直接通过 `@omniweaver/modules/<moduleId>` 导入，无需发布 npm 包。

## 2. Module Actions（模块对外/对内能力契约）

模块可在 `manifest.json` 的 `actions[]` 中声明方法，由底座统一做 Ajv 入参校验与调用路由：

```json
{
  "name": "sources_save",
  "title": "保存或更新数据源",
  "description": "创建或更新数据源配置，并对采集代码执行静态校验。",
  "public": true,
  "requiresSkills": ["ingest/source-authoring"],
  "inputSchema": {
    "type": "object",
    "properties": {
      "name": { "type": "string", "description": "数据源名称" },
      "code": { "type": "string", "description": "TypeScript 采集代码" }
    },
    "required": ["name"]
  }
}
```

- **强契约**：每个入参字段必须写清 `description` 并声明 `required`，确保大模型准确调用。
- **默认仅对内（`public: false`）**：模块间可通过 `ctx.actions.call('moduleId.actionName', input)` 互相调用；只有显式设 `public: true`（或用户在设置页开启）的方法才会暴露给内置 AI 与外部业务 MCP。

## 3. 模块级 Skills 与三层防呆护栏

规范文档直接随模块一起放在 `skills/*.md`，并在 `manifest.json` 的 `skills[]` 中声明：

- **渐进式披露**：AI 通过 `discover` / `skills_list` 只看到标题与 `whenToUse`，需要时再调用 `read_skill` / `skills_read` 拉取完整 Markdown 正文。
- **三层质量保障**：
  1. **写时程序硬校验**：PG 命名/注释/主键校验、Action Schema 校验、TS 编译校验；
  2. **AI/MCP 会话级「先读后写」闸门**：声明了 `requiresSkills` 的写方法（以及底座 `module_create` / `module_file_write` / `db_table_create`），若 AI 未在当前会话读过前置 Skill，服务端直接拦截返回 `SKILL_REQUIRED`（网页 UI 按钮与模块内部互调不受影响）；
  3. **MCP 原生 `instructions`**：连接握手时自动告知 AI 先读规范再写操作。

## 4. 通用动态脚本原语（`ctx.runtime`）

当业务模块需要在业务表中存放并执行动态 TypeScript 代码（例如每个数据源独立的 `ingest_sources.code`）时，直接调用底座原语：

- `ctx.runtime.check(code)`：复用底座 TypeScript 编译器校验语法、类型与 `@omniweaver/modules/*` 引用；
- `ctx.runtime.run(code, input, { cacheKey })`：按内容哈希热编译缓存并进程内执行。
