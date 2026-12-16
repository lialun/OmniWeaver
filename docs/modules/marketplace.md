# 应用商店的设计与实现

目标是让用户在本机找到可复用的应用，审核依赖与权限，安装后能通过实际入口验证。先读[用户指南](../marketplace.md)。以[阅读工作台](../../marketplace/reading-desk.json)为例，空平台只需审核一个计划，即可安装数据采集、专题和一个带搜索功能的专题页面。

## 职责和边界

- 商店负责唯一命名、分发、搜索、安装计划、已安装原件和外部依赖。所有 L1、L2 工件统一使用应用名称，页面、表和代码可以独立交付。
- 工作流、表、专题、适配器、登录和模型服务仍拥有各自的校验与执行规则。没有给动态作业授予管理商店、执行宿主 Shell 或发布到 GitHub 的能力。
- 官方应用的介绍和搜索关键词使用当前版本清单的 description 和 keywords。独立计算包用 compute 资源，安装后按包名自动注册，参见[应用工具](operations.md)。需要附加到已有应用的计算、查询投影与写入变体作为 operation 模板交付，打包时注明宿主应用依赖。接收方单独激活本机副本，同名工具会阻止写入。
- 官方应用仍由[原生能力清单](../../apps/server/src/applications/native.ts)识别，更新继续走[官方升级审核](../../apps/server/src/applications/updates.ts)。普通包不能覆盖其名称或注册宿主权限。
- 应用安装、操作发布和获得执行权限是独立状态。安装模板不代表授权修改正在使用的登录、模型或提示词。

计算包的[输入兼容性](../modules/operations.md#保留现有调用方式)由发布校验和实例安装预览共同检查。安装时基于已安装原件校验版本。用户合并后重新计算有效工具的移除与输入变化，由审核摘要覆盖。依赖解析仍以应用名和最低版本为单位。

## 一次安装

```mermaid
flowchart TD
  A[Web / Chat / MCP] --> B[搜索与预览]
  B --> C[读取随附目录、本地快照和 PG]
  C --> D[递归检查直接依赖]
  D --> E[编译和校验资源]
  E --> F[显示安装计划与审核摘要]
  F --> G[用户确认提交]
  G --> H[重新生成计划并核对摘要]
  H --> I[PG 事务写入应用和资源]
  I --> J[提交后刷新目录和工作流入口]
  D -->|缺包或循环| X[停止并说明原因]
  H -->|不同| X
  I -->|失败| Y[回滚本次数据库变更]
```

1. [工作台](../../apps/web/src/marketplace.ts)按需打开商店。HTTP 通过已认证的 `POST /api/marketplace/{search,get,preview,install,build,activate,remove}`，内置对话和 MCP 通过[同一组工具](../../apps/server/src/ai/tools/marketplace.ts)进入[共享服务](../../apps/server/src/marketplace/service.ts)。精简 MCP 用 platform_tool_call 分派。大包可按 `omniweaver://marketplace/<name>/full` 分页读取。
2. [清单与依赖解析](../../apps/server/src/marketplace/contracts.ts)按应用名查找。已安装依赖能满足最低版本时优先复用。如果另一条路径提出更高要求，检查新候选的依赖。深度优先遍历用访问路径报告循环，用完成集合去重。同主版本比较三段数字，单次计划最多 64 个应用。旧原生清单只指定直接依赖名称，保留原有约束。
3. [目录读取](../../apps/server/src/marketplace/library.ts)检查文件、类型、大小、资源身份和实例绑定。[发行检查](../../apps/server/src/marketplace/distribution.ts)在提交前编译受支持的代码。模块映射为一个只有计算节点的工作流，复用已有沙箱、输入输出验证、调用回执与服务发现。作者只提交模块定义。单模块应用的操作名由 biz_ 加上将连字符替换为下划线的应用名得到。
4. 预览给出依赖顺序、版本、摘要、服务名、授权和待配置资源。提交端重新构造同一计划。工作流和组合包复用原有预览与发布检查，核对本地修订。应用目录的 revision 变化也会使旧预览失效。
5. [应用目录](../../apps/server/src/applications/catalog.ts)在一个事务中写入已审查的原生依赖和商店资源。[任务存储](../../apps/server/src/persistence/task-store.ts)支持加入这个事务，表与专题沿用已有绑定锁。工作流发布目录在提交后刷新。后台任务启动发生在提交后，启动报错时先查安装结果再恢复，不能认为外部活动可以随数据库事务回滚。

## 数据与身份

| 内容 | 权威来源 | 修改时的检查 |
| --- | --- | --- |
| 商店名称、说明、版本、资源 | Git 内同名 JSON 和管理员发布的快照 | 全局名称、格式、版本和内容摘要 |
| 原生安装状态 | application_installation | revision 条件更新，依赖方检查 |
| 商店原件和本机引用 | application_packages 的 market: 记录 | 包摘要、已安装原件和目标资源身份 |
| 保留原件 | retired-market: 记录 | 先恢复原件再更新 |
| 生效的业务定义 | 原工作流、专题、表、适配器或设置存储 | 使用各资源原有的修订和授权机制 |

`name` 是依赖身份，`version` 决定是否有新版，`digest` 用于核对规范化包内容，`review` 绑定某次安装计划。包内资源 ID 只在本包有效。服务发布版本仍使用原工作流的 release。名称相等不能成为接管一个已有本地工作流的依据。

## 设计取舍与限制

初版每个应用一个 JSON 文件，单文件 512 KiB，单个目录快照 16 MiB，单包最多 32 项资源。单一 Git 仓库可在一次提交中审核完整包，管理员同步时按同一提交读取。客户端不需要 GitHub 令牌。小目录按需读取，暂不运行后台同步器或独立索引服务。

工作流升级遇到本机定制会要求合并。在目标中提供 resolutions，以资源 ID 为键。单工作流的 merged 为完整工作流定义，组合包的 merged 和 mergedTables 沿用原组合包语义。原件、本机与新版通过 marketplace_get、services_list、tasks_get 等入口核对。涉及权限变化先暂停，再按实际计划预览。独立表结构和专题、采集适配器的原地变更仍需对应管理入口审核，商店会拦截直接覆盖。

应用间数据传递沿用已发布服务、表和事件。声明依赖只确定需要安装谁，不授予任意工作流跨应用执行权。新资源类型需要在清单、验证、安装、导出及操作权限处一起增加处理。外部浏览器或推理进程由管理员部署。商店不提供容器控制权限。

## 验证与排障

- `npm run marketplace:check` 应通过所有随附包。使用 `npm run marketplace:check -- HEAD` 检查相对提交的版本变化。CI 对比目标分支，名称被删除、同版本换内容或版本倒退会导致检查失败。
- `node --test apps/server/tests/marketplace.test.ts` 用临时库检查空安装、并发审核、定制升级、恢复、回滚和实际调用。
- `npm run test:web -- marketplace.spec.ts` 使用模拟 HTTP 检查移动端和桌面端。真实安装另由 `npm run test:deployment:standard -- --functional --empty` 验证，要求普通 Docker 环境。
- APPLICATION_DEPENDENCY 需要先处理缺包、循环、已暂停的共享依赖或其他使用者。APPLICATION_CONFLICT 需要重新读取和预览。APPLICATION_MERGE_REQUIRED 要先核对用户定制。不要自动重试造成重复的外部动作。
