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

## 二、纯粹的样式自由与 `window.omni` Bridge

外壳**不注入任何全局样式重置或死板的共享组件类**，仅注入 `--omni-*` 基础主题 CSS 变量，把排版与视觉自由度 100% 留给各个专题与应用（底线仅要求适配 `<768px` 手机、`768–1023px` 折叠屏/平板与 `>=1024px` 桌面端）。

| Bridge 方法 | 说明 |
| --- | --- |
| `omni.action(actionId, input?)` | 调用后端 `App Action`（前端 `<script type="module">` 虚拟 `import` 底层自动编译为此调用） |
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
