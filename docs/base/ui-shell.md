# 前端极简壳层与右侧自由沙箱画布

OmniWeaver 的前端底座（`apps/web/src/`）被严格控制在 **3 个文件、~16 KB（gzip 后 ~5 KB）**，不包含任何具体业务页面逻辑。

## 一、壳层结构与两大扩展插槽

```text
┌───────────────────┬───────────────────────────────────────────────┐
│   OmniWeaver      │                                               │
│                   │                                               │
│  [应用]            │                                               │
│   ├─ 股票行情      │       右侧 100% 独立自由画布                     │
│   ├─ (sidebar插槽) │       sandbox="allow-scripts allow-forms"     │
│                   │       由模块 ui/*.html 完全控制布局与交互        │
│  [平台]            │                                               │
│   ├─ 模块管理      │       通过 window.omni Bridge 安全通信         │
│   ├─ 数据表        │                                               │
│   └─ 系统设置      │       (系统设置页支持模块挂载 settings 插槽)    │
└───────────────────┴───────────────────────────────────────────────┘
```

1. **左侧边栏插槽（`slot: "sidebar"`）**：所有已启用模块在 `manifest.views` 中声明的 `sidebar` 视图会自动出现在左侧「应用」分组中。
2. **系统设置插槽（`slot: "settings"`）**：声明为 `settings` 的视图会自动作为独立 Tab 挂载在「系统设置」页内（紧随底座自带的「常规与网络」与「凭据保险箱」之后）。
3. **底座内置 3 个最小管理页**：
   - **模块管理**：查看已安装模块、一键启停、触发 `check` 静态诊断；
   - **数据表**：浏览 `app_data` 下所有原生 PG 表、注释、字段类型、索引及抽样数据；
   - **系统设置**：配置代理、管理加密凭据保险箱及查看模块设置 Tab。

## 二、右侧 `sandboxed iframe` 隔离安全边界

实现位置：`apps/web/src/bridge.ts`

- 每个模块页面通过 `iframe.srcdoc` 渲染，强制施加 `sandbox="allow-scripts allow-forms"`（无 `allow-same-origin`）。
- 模块页面**无法访问宿主页面 DOM、无法读取 `localStorage` / Cookie、无法接触 `API_TOKEN`**。
- 宿主在注入 HTML 时自动附加统一主题 CSS 变量与 `window.omni` Bridge 脚本，模块可自由使用任意原生 HTML/CSS/JS 或内联图表绘制高度定制化的交互界面。

## 三、`window.omni` Bridge API 参考

| 方法 | 说明 | 返回值 |
| --- | --- | --- |
| `omni.db.query(sql, params?, limit?)` | 执行 `app_data` 只读参数化 `SELECT` | `{ rows, rowCount, truncated }` |
| `omni.db.exec(sql, params?)` | 执行 `app_data` 参数化写入并触发内存事件 | `{ ok, table, operation, rows }` |
| `omni.call(moduleId, input?, entry?)` | 调用后端模块沙箱入口并返回结果 | `{ ok, moduleId, output, logs, durationMs }` |
| `omni.events.publish(topic, payload)` | 向内存事件总线发布事件 | `{ id, topic, timestamp }` |
| `omni.events.recent(topicPrefix?, limit?)` | 读取近期事件历史 | `BusEvent[]` |

### 注入的主题 CSS 变量

模块页面可直接使用以下 CSS 变量以自动保持与平台一致的视觉风格：

```css
--omni-bg       /* 页面背景 #f8fafc */
--omni-surface  /* 卡片背景 #ffffff */
--omni-text     /* 主文字   #0f172a */
--omni-muted    /* 次级文字 #64748b */
--omni-border   /* 边框颜色 #e2e8f0 */
--omni-accent   /* 强调主色 #2563eb */
--omni-radius   /* 标准圆角 10px    */
--omni-font     /* 系统无衬线字体栈  */
```
