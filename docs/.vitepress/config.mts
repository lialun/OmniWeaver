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
      { text: '系统应用', link: '/apps/' },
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
        text: '平台基建（Platform Base）',
        items: [
          { text: '能力全景与职责边界', link: '/base/overview' },
          { text: '原生 PostgreSQL 数据治理', link: '/base/database' },
          { text: '统一模块、Actions 与 Skills', link: '/base/modules-and-sandbox' },
          { text: '内存事件总线与触发器', link: '/base/events-and-triggers' },
          { text: '凭据保险箱与运行安全', link: '/base/connectors-and-security' },
          { text: '前端极简壳层与自由画布', link: '/base/ui-shell' },
        ],
      },
      {
        text: '系统应用（System Apps）',
        items: [
          { text: '系统应用目录与规范', link: '/apps/' },
          { text: 'AI 智能体（agent）', link: '/apps/agent' },
          { text: '浏览器引擎（browser）', link: '/apps/browser' },
          { text: '站点账号框架（accounts）', link: '/apps/accounts' },
          { text: '数据采集（ingest）', link: '/apps/ingest' },
          { text: '系统应用文档模板', link: '/apps/template' },
        ],
      },
      {
        text: '接口参考与运维',
        items: [
          { text: 'MCP 工具参考（26 个）', link: '/reference/mcp-tools' },
          { text: 'HTTP API 与 Webhook', link: '/reference/http-api' },
          { text: '自托管部署与安全模型', link: '/operations/deployment' },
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
      message: '基于 MIT 协议开源 · 稳定极简底座，上层系统应用与业务模块全动态演进',
      copyright: 'Copyright © OmniWeaver Contributors',
    },
  },
});
