# 使用 MCP 操作 OmniWeaver

平台只提供一个 Streamable HTTP MCP 地址：`http://127.0.0.1:3000/mcp`。工具和内置 Chat 共用定义与执行校验。外部客户端必须支持远程 HTTP MCP；不支持的客户端需使用其自身通用桥接方式，平台不维护每客户端专用安装器。

## 配对

从已有管理权限生成配对码（当前配对入口是 API）：

```sh
curl -X POST http://127.0.0.1:3000/api/mcp/pair-codes \
  -H "Authorization: Bearer $API_TOKEN"
```

获得配对码后兑换客户端 Token（配对码一次有效，返回 Token 只展示一次）：

```sh
curl -X POST http://127.0.0.1:3000/api/mcp/pair \
  -H 'Content-Type: application/json' \
  -d '{"code":"配对码","clientName":"my-agent"}'
```

通用配置示意如下；具体字段按客户端要求调整，环境变量引用由客户端处理，不保证字符串自动展开：

```json
{
  "mcpServers": {
    "omniweaver": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "Authorization": "Bearer <paired-client-token>" }
    }
  }
}
```

请将 Token 保存在客户端秘密配置中，不提交仓库或粘贴到普通对话。通过 Web 或 `mcp_clients_revoke` 撤销配对客户端。实例管理 Token 由部署设置管理。

## 首个操作

连接后读取 `platform_overview({})` 查看能力状态与工具分组；`context_bootstrap({})` 返回基础规则、全部 operator Skill 主文、共享来源规范和文档索引。也可用 `skills_list` 与 `skills_read` 独立读取任务指导。

共享 reference 的调用示例：

```json
{ "id": "omniweaver-overview", "path": "references/source-standard.md" }
```

按目标选择 add-source、repair-source、source-auth 或 source-sdk。字段/限制以 `platform_contract` 和实际 tools/list 为准；通过工具 schema 验证，不依赖模型记忆。

来源新增是研究 → 编码 → preview → create → run → 查询验证。`sources_create` 接收明确代码和注册信息，不会隐藏启动第二个 Agent。登录优先使用已有 driver/binding，通过 auth_login 会话完成人工步骤。

修复返回 repairId。使用 repairs_get 查询 status、committed 和 runId。若状态为 needs_user，从 diagnosis 读取所需操作。状态丢失或请求超时后先检查现状，不盲目重复写入。

条目可从数据中心列表的「更多操作」中删除，也可以在用户明确指定条目后调用 `items_delete`。同一来源后续会跳过该条目的外部 ID。来源的「删除记录」标签页或 `items_exclusions_list` 可查看记录。「允许重新采集」或 `items_exclusions_remove` 允许后续采集重新写入这条内容。

## 权限与客户端边界

Token 是单用户 owner 权限。没有 Role，也没有把 viewer 变成只读权限的提示词。自动修复的工具限制由平台宿主强制，而外部客户端以其 Token 的权限操作。

外部 Agent 自己的对话不会上传到平台；conversations_list/get 只读平台内置 Chat 和修复的脱敏记录。二维码/截图通过图片和资源 URI 返回；是否可直接展示由客户端决定，平台也提供登录会话页面。

修改工具 schema 后客户端可能需要刷新工具列表或重连；重新读取 Skills 得到当前发布内容，已经进入模型上下文的旧指令不会自动替换。MCP Prompts 是任务指导入口，不会因选择一个 Prompt 就自动执行业务。
