# 前端极简外壳、扩展点与 `/p/:appId/:pageId` 独立站点

OmniWeaver 前端外壳（`apps/web/src/`）保持极简无业务耦合，同时提供完整的 URL 路由、语义化分组侧边栏、统一应用管理与只读表浏览器、跨应用扩展拼装能力以及无外壳独立专题站渲染。

## 一、外壳布局、多语言语义分组与系统底栏

```text
┌────────────────────────┬───────────────────────────────────────────────┐
│  OmniWeaver            │                                               │
│                        │                                               │
│  工作台 (workbench)    │                                               │
│   ├─ 📡 数据采集       │       右侧 sandboxed iframe 自由画布          │
│   ├─ 🔀 数据流水线     │       仅注入 --omni-* CSS 变量 + Bridge       │
│   └─ ✨ AI 助手        │       前端 <script type="module"> 支持        │
│  专题 (topics)         │       原生 TS 与虚拟 import                   │
│   ├─ ⚡ AI 前沿情报 ↗  │                                               │
│   └─ 🖼️ 飞书图片归档 ↗ │                                               │
│  ────────────────────  │  ← 水平分割线隔离业务能力区与底部系统区        │
│   ◫ 应用管理           │                                               │
│   ⚙ 系统设置           │                                               │
└────────────────────────┴───────────────────────────────────────────────┘
```

1. **完整浏览器 URL 路由**：支持 `/apps`、`/apps/:appId/tables/:table`（类 Navicat 只读数据表记录浏览）、`/settings/:tab`、`/a/<appId>/<entryId>` URL 直达、刷新恢复、前进后退及 iframe 内部子状态 `omni.syncRoute` 同步。
2. **统一应用管理与动态详情弹窗（`apps-view.ts` + `table-viewer.ts`）**：
   - 无图标极简列表行，顶部展示用户应用与「自定义应用（`workspace`）」，底部默认折叠「系统应用（N）▸」（搜索时自动展开）；
   - 应用无停用态，仅保留卸载按钮（受保护的系统应用与自定义应用不显示卸载）；
   - 点击「详情」后，弹窗**仅按该应用实际拥有的资产动态渲染分区**：**数据表**（自有表 + 关联 `ds_*` 数据集表，点击即进入只读数据表浏览）、**Skills**（支持弹窗内点击展开查看正文）、**关联配置与页面**、**依赖应用**——不展示冗余配置条数；
   - 点击任意数据表进入 **Navicat 风格只读数据表浏览器**：固定 `40px` 单行高防长代码撑破排版、列宽可拖拽、首列固定、同应用快速切换表，点击任意行平滑滑出右侧记录详情抽屉（短字段紧凑展示，长文本/代码/JSON 格式化等宽块展示并支持换行/复制/全屏查看）。
3. **多语言语义侧边栏分组**：底座预置 `workbench`（工作台）、`topics`（专题）、`content`（内容）、`data`（数据）、`apps`（应用）5 个标准分组（自动跟随平台中英文切换），同时支持声明自定义多语言分组；分割线下方固定放置「应用管理」与「系统设置」两项入口。
4. **统一声明式系统设置（`platform.settings`）**：多个应用向同一设置 `group`（如 `ingest`、`ai`、`accounts`、`browser`、`notify`）贡献设置项时，普通配置表单使用 `action` 返回标准声明式设置区块（`settings-renderer.ts` 渲染分组卡片、条件显隐 `visibleWhen`、`advanced` 高级折叠、时长/开关/分段控件与即时自动保存）；仅复杂交互工作台（如模型用量图、浏览器兼容对比台、账号登录台）使用 `entry` iframe 渲染。

## 二、纯粹的样式自由、双主题 `--omni-*` 配色规范与 `window.omni` Bridge

外壳**不注入任何全局样式重置或死板的共享组件类**，仅向所有应用 iframe 与 `/p/:appId/:pageId` 独立站同步注入统一的双主题 `--omni-*` 设计令牌与 `data-theme="light|dark"` 属性，把排版与视觉自由度 100% 留给各个专题与应用（底线要求适配 `<768px` 手机、`768–1023px` 折叠屏/平板、`>=1024px` 桌面端，以及深浅双主题）。

### 1. 标准 `--omni-*` 双主题设计令牌契约

| 分类 | 变量名 | Light 色值 | Dark 色值 | 职责说明 |
| --- | --- | --- | --- | --- |
| **海拔表面** | `--omni-bg` | `#f8fafc` | `#0e131d` | L1 页面/画布根底色 |
| | `--omni-surface` | `#ffffff` | `#151c28` | L2 卡片、面板、输入框、次按钮主表面 |
| | `--omni-surface-subtle` | `#fafbfc` | `#121823` | L2- 表头、代码块、折叠详情弱区分底色 |
| | `--omni-surface-2` | `#f1f5f9` | `#1c2534` | L3 内嵌子卡、Segmented 槽底、中性标签底色 |
| | `--omni-surface-3` | `#e2e8f0` | `#253042` | L4 强区分胶囊槽、开关关闭轨 |
| | `--omni-backdrop` | `rgba(15,23,42,0.45)` | `rgba(2,6,23,0.68)` | 模态弹窗与抽屉统一半透明遮罩 |
| **文字层级** | `--omni-text` / `--omni-text-2` / `--omni-text-3` | `#0f172a` / `#334155` / `#475569` | `#f1f5f9` / `#cbd5e1` / `#a8b6c8` | 一级标题正文 / 二级摘要与代码 / 三级表头与标签文字 |
| | `--omni-muted` / `--omni-muted-weak` | `#64748b` / `#94a3b8` | `#8b9bb0` / `#64748b` | 辅助说明与时间戳（AA 达标） / 仅 `placeholder` 占位符 |
| | `--omni-on-solid` | `#ffffff` | `#ffffff` | 所有 `*-solid` 实心按钮上的反白文字 |
| **边框与交互** | `--omni-border-soft` / `--omni-border` / `--omni-border-strong` | `#eef2f6` / `#e2e8f0` / `#cbd5e1` | `rgba(148,163,184, 0.11 / 0.18 / 0.32)` | 行内细分割线 / 标准外框 / 强化悬停框 |
| | `--omni-hover` / `--omni-active` / `--omni-ring` | `rgba(15,23,42, 0.05 / 0.08)` / `rgba(37,99,235,0.16)` | `rgba(148,163,184, 0.10 / 0.16)` / `rgba(96,165,250,0.24)` | 悬停叠加 / 按下叠加 / `:focus` 3px 焦点光环 |
| **主交互色** | `--omni-accent` / `--omni-accent-soft` / `--omni-accent-border` | `#2563eb` / `#eff6ff` / `#bfdbfe` | `#60a5fa` / `rgba(59,130,246,0.16)` / `rgba(96,165,250,0.34)` | 链接与选中文字 / 激活柔底 / 选中描边 |
| | `--omni-accent-solid` / `--omni-accent-solid-hover` | `#2563eb` / `#1d4ed8` | `#2563eb` / `#2f6de5` | **主按钮实心底色**（配 `--omni-on-solid`，严禁用 `--omni-accent` 做白字底） |
| **语义状态组** | `--omni-{ok\|warn\|danger\|ai}` + `*-soft` + `*-border` (+ `*-solid`) | `#15803d` / `#b45309` / `#b91c1c` / `#6d28d9` 系列 | `#4ade80` / `#fbbf24` / `#f87171` / `#c084fc` 系列 | 成功 / 警告 / 危险 / AI 智能协同四件套（深浅对比度全线 ≥ `4.5:1`） |
| **图表分类色** | `--omni-chart-1` .. `--omni-chart-6` | 蓝 / 青 / 紫 / 金 / 绿 / 红 | 对应深色提亮色阶 | 统计图表与专题多维标签分类调色盘 |

> **四条配色红线**：① 严禁在 `:root` 硬编码锁死单套纯黑（如 `#0b1120`）或纯白（`#fff`）底色，专题如需定制行业主色必须在 `:root` 与 `:root[data-theme="dark"]` 成对声明；② 严禁将 `--omni-accent` 或 `--omni-danger` 用作白字实心按钮背景（必须用 `*-solid`）；③ 严禁手写 `#bfdbfe`、`#86efac`、`#fcd34d`、`#fecaca` 浅色描边（必须用 `--omni-*-border`）；④ 严禁使用 `@media (prefers-color-scheme: dark)` 代替 `:root[data-theme="dark"]`。

### 2. `window.omni` Bridge 接口

| Bridge 方法 | 说明 |
| --- | --- |
| `omni.action(actionId, input?)` | 调用后端 `App Action`（前端 `<script type="module">` 虚拟 `import` 底层自动编译为此调用） |
| `omni.runAction(spec, options?)` | 执行全平台唯一动作契约 `OmniActionSpec`（统一托管 `action` 异步调用与 `pendingLabel` 加载态、自动跟随 `output.navigate`、`modal` 跨应用弹窗及 `navigate` 只读路由跳转） |
| `omni.mountControls(el, pointId, payload?, options?)` | 在工具栏或检视栏挂载跨应用声明式内联控件（`select`、`badge`、`action`）并统一委托 `omni.runAction` |
| `omni.extensionBlocks(pointId, payload?)` | 拉取挂载在指定 `blocks` 扩展点上的声明式增强数据积木 |
| `omni.mountSections(el, pointId, params?)` | 在页面指定容器内动态拼装所有向该 `section` 扩展点贡献的子界面区块 |
| `omni.storage.get / set / remove` | 平台后端支撑的按应用隔离持久化客户端存储（`app:<appId>`，替代沙箱 iframe 内不可用的 `localStorage`） |
| `omni.openModal / closeModal` | 打开或关闭跨应用模态框（`{ appId, entry, params }`，如全平台唯一登录工作台 `accounts/ui/connect.html`） |
| `omni.navigate / syncRoute` | 跨视图路由跳转或同步当前地址栏查询参数 |
| `omni.events.subscribe(typePrefix, cb)` | 通过多路复用 SSE 订阅后端 8 字段标准信封实时事件 |

> 注：早期遗留的浏览器裸 SQL 接口 `omni.db` 与任意入口裸调 `omni.call` 已彻底移除，前后端统一遵循对象能力模型。

## 三、`/p/:appId/:pageId` 无外壳独立专题站

由 `pages` 应用托管的任意专题或应用页面，除了在工作台侧边栏内打开外，均可通过 **`/p/<appId>/<pageId>`** 直接独立打开：

- **独立站体验**：不加载任何 OmniWeaver 侧边栏或顶栏外壳，100% 铺满视口（当前版本均为 `public` 公开访问模式）；
- **前端虚拟 `import` + 服务端硬白名单**：页面通过 `<script type="module">` 导入的 `@omniweaver/apps/*` 与 `@omniweaver/records/*` 由底座 `esbuild` 实时编译；服务端为该页面签发绑定 `pageRecordId` 的令牌，严格只放行该页面静态 `import` 过的目标应用与数据集句柄请求。
