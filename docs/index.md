---
layout: home

hero:
  name: OmniWeaver
  text: AI 时代，数据驱动的个人定制应用工作台
  tagline: 零业务微内核底座 + 单一应用层 + 对象能力虚拟 import + 统一 MCP 网关，让 AI 一站式定制并持续自迭代数据采集、流水线编织、数据仓库与独立专题站点。
  actions:
    - theme: brand
      text: 5 分钟快速上手
      link: /guide/getting-started
    - theme: alt
      text: 平台基建全景
      link: /base/overview
    - theme: alt
      text: 系统应用目录
      link: /apps/

features:
  - icon: 🤖
    title: 统一 MCP 驱动上层全部开发与运维
    details: 平台提供统一 Streamable HTTP MCP 网关（/mcp + SkillGate）。无论是内置系统应用还是个人专题应用，外部 AI 客户端接入一套端点即可一站式完成检视、调用、实现、快照回滚与热生效，无需重新部署。
  - icon: 🗄️
    title: 声明式表结构、只读浏览与动态数据仓库
    details: 应用数据表由 manifest.tables 声明式演进并强制单表归属隔离（TABLE_NOT_OWNED），内置 Navicat 风格只读表浏览器；专题动态数据统一由 datasets（ds_<key> + extra jsonb）托管，支持 EXPLAIN 校验与流式导出。
  - icon: 🧩
    title: 极简两层模型：应用 → 配置记录
    details: 彻底消除应用与模块的冗余分层，采用类 Linux apt 单一软件包模型与依赖 DAG（platform_edges）；前后端同构虚拟 import 自动完成调用绑定与最小授权，仅保留安装与基于反向依赖检查的两步卸载。
  - icon: 📡
    title: 8 字段事件总线与高并发流水线
    details: 标准 8 字段信封 Pub/Sub 总线为每个订阅者提供独立连接池并发通道（默认 32 并发 + 4096 内存队列），驱动采集、AI 单次富化、跨语言聚类与多渠道通知高效运转。
  - icon: 🎨
    title: 语义分组壳层 + /p/:appId/:pageId 独立站
    details: 壳层提供多语言语义分组侧边栏、应用详情动态资产视图与声明式即时生效设置页；专题页面（pages）既可在平台内浏览，也可通过 /p/:appId/:pageId 作为零外壳独立站点直接对外访问。
  - icon: 🔐
    title: 对象能力边界、文件隔离与上架双审
    details: 编译期虚拟 import 能力授权、按应用隔离的物理文件目录（/files/apps/<appId>/* HTTP 206 流式网关）、Vault 命名空间加密凭据与 AI 上架安全双审（security-review）共同保障平台安全。
---
