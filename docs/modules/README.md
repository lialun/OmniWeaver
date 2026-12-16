# 模块设计手册

第一次参与开发，先读[平台分层](../platform-architecture.md)，再选择需要修改的模块。这里回答职责、依赖、关键决策和失败恢复问题。日常操作在各模块的用户指南，运行时参数以工具契约为准。

| 模块 | 用户指南 | 设计与边界 | 可执行示例 |
| --- | --- | --- | --- |
| 应用工具 | [MCP 操作](../mcp.md) | [注册、发现与授权](operations.md) | [跨通道验证](../../apps/server/tests/ai-channel-parity.test.ts) |
| 应用商店 | [查找、打包和发布](../marketplace.md) | [依赖解析与安装](marketplace.md) | [金额标准化](../../marketplace/money-normalizer.json) · [集成测试](../../apps/server/tests/marketplace.test.ts) |

## 继续补充其他模块

复制[模块模板](template.md)为 `docs/modules/<模块名>.md`，在上表增加一行。沿着一个可以复现的用户结果解释机制。只写这个模块独有的约束，通用分层、部署、权限和运行时规则链接到原文。没有数据库写入的模块可以省去事务一节。

设计文档与代码一起评审。更改公开字段、依赖边界或失败语义时，在同一个 PR 更新说明和验证案例。工具输入输出由 `platform_tool_describe` 查看，评审时可查[契约快照](../../apps/server/tests/fixtures/ai-tools.json)。避免手写第二份完整参数表。大范围设计取舍可单独写短决策记录，链接到本页。已交付行为与拟议扩展分开说明。
