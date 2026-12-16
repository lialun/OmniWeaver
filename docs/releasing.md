# 维护者发行检查

## 从干净检出开始

在 Git 工作区使用 Node.js 24.12 或以上版本，准备 Docker 和 Chromium。先运行下列命令。

```sh
npm ci --ignore-scripts
npm run skills:sync
npm run release:check
npm run check
npm run marketplace:check
npx playwright install chromium
npm test
npm run build
npm run test:web
```

在普通 Docker 环境执行 `npm run test:bootstrap`、`npm run test:application-storage`、`npm run test:runtime:standard`、`npm run test:deployment:standard -- --functional --empty`。完整 CI 的环境与其他测试见[检查工作流](../.github/workflows/check.yml)。增强模式需要单独具备特权测试条件的隔离机器，不要在生产主机试跑。

## 从离线 Git 包验收

收到源码 ZIP 时，解压即可构建。要用提交号核对应用版本，请使用配套的 Git bundle 或完整 Git 仓库。首次开源采用独立快照时，先记录源包和 bundle 的 SHA-256、提交号和审核范围。为保留来源记录，在私有库中另存原始提交与公开快照的对应关系。不要从私有库直接推送所有分支或标签。

将以下示例的文件名换成实际收到的 bundle 名称，选择一个尚不存在的目标目录。

```sh
git clone ./OmniWeaver-public.bundle OmniWeaver
cd OmniWeaver
git fsck --full --strict
git rev-parse HEAD
git status --short
npm ci --ignore-scripts
npm run skills:sync
npm run release:check
npm run build
npm run applications:publish -- HEAD
npm run marketplace:sync -- HEAD
```

核对 Git 提交号，确认工作区干净。首次发布以 HEAD 建立应用基线。上述两个发布命令只会在本机生成 `.data/releases/` 下的官方应用和商店快照。配对的应用 ZIP 也可以直接解压到这个目录。它们都不能替换服务器内的受信代码。

从 bundle 克隆时，origin 指向本地文件。共建前先核对拟公开的仓库地址，后续版本沿用公开仓库的提交历史。升级时先在可信工作区检出已审核的新版本。官方包使用上一发行提交号检查版本变化，商店同步使用本次发行提交号选取内容。具体步骤见[官方应用发布](deployment.md#单独发布官方应用)和[商店同步](marketplace.md#从-github-发布和更新)。

## 核对发行内容

- 和上一正式发行提交比较 `npm run applications:check -- <完整提交号>` 与 `npm run marketplace:check -- <完整提交号>`。核对同名工具和服务的兼容性，以及本机定制的升级结果。
- 检查源码、配置示例、文档、截图、第三方依赖、授权文件和拟公开的 Git 历史。确认已配置私密问题报告渠道。源码检查只识别部分常见凭据格式和本地数据路径，不能代替人工核对、依赖审查和历史清理。
- 在已审阅的干净工作区用 `npm run release:pack` 生成源码 ZIP。打包需要 zip 和 unzip。文件位于 .data/exports，命令打印 SHA-256。候选工作区可使用 `npm run release:pack -- --worktree`，会纳入未提交且未忽略的源文件。先核对 git status。
- 解压到新目录后按 [README](../README.md) 验证首次启动和样例。再用脱敏副本演练[升级、备份和恢复](deployment.md)。打包命令不会推送 Git、联系商店、更新部署或发布外部版本。

## 交付

发布说明中列出框架与各应用版本、数据库变更、权限变化、升级流程、测试通过和跳过的范围、已知限制与校验和。官方包与普通应用包分别按照[部署说明](deployment.md#单独发布官方应用)和[商店说明](marketplace.md)发布。
