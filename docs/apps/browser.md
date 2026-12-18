# 浏览器引擎（`browser`）

`browser` 为数据采集、站点登录等上层模块提供统一的浏览器自动化能力，**所有方法默认 `public: false`（仅对内调用，不通过 MCP 对外暴露）**，避免外部随意创建页面导致内存占用失控。

## 设计原则

1. **共享单例 + 页面级自动释放**
   - 平台内共享单个浏览器实例，通过 `withBrowserPage(ctx, opts, fn)` 打开隔离上下文/标签页，并在 `try / finally` 中强制关闭 Page/Context，杜绝会话泄露。
   - 空闲超时后自动回收底层浏览器进程，不设死板的全局并发上限。
2. **多引擎支持**
   - `obscura`（默认）：内置反检测浏览器，自动分配本地空闲端口启动，支持在代理 TUN 环境下开启 `--allow-private-network`；
   - `chrome`：标准 Chromium/Chrome 无头或有头实例；
   - `cdp`：直连外部已运行的远程 CDP 端点。
3. **按需走平台代理**
   - 调用方可显式指定 `useProxy: true`，由 `browser` 读取平台 `ctx.proxyUrl` 注入浏览器代理配置。

## 数据表（`app_data`）

- `browser_config`：默认引擎（`obscura` / `chrome` / `cdp`）、CDP 地址、空闲回收秒数与启动参数
