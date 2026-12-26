import { defineConfig } from 'vitepress';

const base = process.env.DOCS_BASE || '/';

export default defineConfig({
  base,
  lang: 'zh-CN',
  title: 'OmniWeaver',
  description: 'AI 时代，数据驱动的个人定制应用工作台',
  lastUpdated: true,
  cleanUrls: true,
  themeConfig: {
    siteTitle: 'OmniWeaver',
    search: {
      provider: 'local',
    },
    nav: [
      { text: '快速上手', link: '/guide/getting-started' },
      { text: '平台基建', link: '/base/overview' },
      { text: '官方应用', link: '/apps/' },
      { text: '接口与部署', link: '/reference/mcp-tools' },
    ],
    sidebar: [
      {
        text: '入门',
        items: [
          { text: '快速上手', link: '/guide/getting-started' },
          { text: '整体架构与设计哲学', link: '/guide/architecture' },
        ],
      },
      {
        text: '平台基建（Microkernel Base）',
        items: [
          { text: '微内核全景与职责边界', link: '/base/overview' },
          { text: '原生 PostgreSQL 数据治理', link: '/base/database' },
          { text: '虚拟 import、应用与配置记录', link: '/base/apps-and-sandbox' },
          { text: '8 字段事件总线、并发池与触发器', link: '/base/events-and-triggers' },
          { text: '对象能力、文件隔离与上架审核', link: '/base/connectors-and-security' },
          { text: '前端外壳、扩展点与独立站点', link: '/base/ui-shell' },
        ],
      },
      {
        text: '官方预装应用（Official Preinstalled Apps）',
        items: [
          { text: '官方应用目录与工程规范', link: '/apps/' },
          { text: 'AI 智能体（agent）', link: '/apps/agent' },
          { text: '浏览器引擎（browser）', link: '/apps/browser' },
          { text: '搜索引擎基建（search）', link: '/apps/search' },
          { text: '站点账号框架（accounts）', link: '/apps/accounts' },
          { text: '数据采集（ingest + ingest_sdk）', link: '/apps/ingest' },
          { text: '自动自愈与信源发现（repair + discover）', link: '/apps/repair-and-discover' },
          { text: '数据流水线与增强聚类（pipeline）', link: '/apps/pipeline' },
          { text: '数据仓库、推送与独立页面', link: '/apps/datasets-notify-pages' },
          { text: '应用文档模板', link: '/apps/template' },
        ],
      },
      {
        text: '接口参考与运维',
        items: [
          { text: '统一 MCP 工具参考（/mcp）', link: '/reference/mcp-tools' },
          { text: 'HTTP API、流式文件与独立页', link: '/reference/http-api' },
          { text: '自托管部署与向量模型选配', link: '/operations/deployment' },
        ],
      },
    ],
    outline: {
      level: [2, 3],
      label: '本页目录',
    },
    docFooter: {
      prev: '上一篇',
      next: '下一篇',
    },
    footer: {
      message: '基于 MIT 协议开源 · 微内核极简底座，单一应用层与虚拟 import 驱动全动态演进',
      copyright: 'Copyright © OmniWeaver Contributors',
    },
  },
});
