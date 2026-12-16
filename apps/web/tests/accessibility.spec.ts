import { expect, test, type Page } from '@playwright/test';
import { assertAccessible } from './accessibility-check';

const at = '2026-12-03T00:00:00Z';
const source = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '公开信息来源',
  type: 'rss',
  enabled: true,
  url: 'https://example.com/feed',
  intervalSeconds: 1200,
  itemCount: 1,
  recentItemCount: 1,
  createdAt: at,
  updatedAt: at,
  running: false,
  lastRun: null,
  consecutiveFailures: 0,
};
const discovery = {
  id: '22222222-2222-4222-8222-222222222222',
  name: '正式发布渠道',
  objective: '持续核对第一手信息栏目',
  enabled: false,
  mode: 'find',
  intervalSeconds: 604800,
  nextRunAt: at,
  guidance: '核对完整内容与更新频率',
  summary: '',
  nextActions: [],
  contextTables: [],
};
async function fixture(page: Page) {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    let json: unknown = { items: [] };
    if (path === '/api/settings')
      json = {
        language: 'zh',
        proxy: { configured: false },
        privateNetworkAllowlist: [],
        articleTranslation: { enabled: false, taskId: null },
      };
    if ((path === '/api/overview' || path === '/api/sources/catalog')) json = { sources: [source], serverTime: at };
    if (path === '/api/research/tasks') json = { items: [discovery] };
    if (path === '/api/research/tasks/' + discovery.id)
      json = { task: discovery, runs: [], candidates: [], moreRuns: false };
    if (path === '/api/settings/llm')
      json = { llm: { profiles: [], routing: { rules: [] } } };
    if (/\/(items|runs|repairs)$/.test(path) && !path.startsWith('/api/tasks'))
      json = [];
    return route.fulfill({ json });
  });
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [390, 1440]) {
    for (const route of [
      'sources',
      'research',
      'settings/language',
      'settings/proxy',
    ]) {
      test(`${theme} ${route} has accessible controls and contrast at ${width}px`, async ({
        page,
      }, info) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 900 });
        await fixture(page);
        await page.goto('/#' + route);
        if (route === 'sources')
          await expect(page.locator('#source-detail')).toContainText(
            source.name,
          );
        if (route === 'research')
          await expect(page.locator('[data-research-name]')).toHaveText(
            discovery.name,
          );
        if (route === 'settings/language')
          await expect(page.locator('#default-language')).toBeEnabled();
        if (route === 'settings/proxy')
          await expect(page.locator('#proxy-input')).toBeEnabled();
        await assertAccessible(page, info, route.replace('/', '-'));
      });
    }
    for (const resource of ['数据表', '外部 MCP 连接']) {
      test(`${theme} ${resource} exposes its editable controls at ${width}px`, async ({
        page,
      }, info) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 900 });
        await fixture(page);
        await page.goto('/#tasks');
        await page.locator('.task-resource-menu > summary').click();
        await page.getByRole('button', { name: resource, exact: true }).click();
        const dialog = page.getByRole('dialog');
        if (resource === '数据表') await dialog.locator('[data-new]').click();
        else
          await expect(
            dialog.getByLabel('名称', { exact: true }),
          ).toBeEnabled();
        await assertAccessible(page, info, 'resource');
      });
    }
  }
}
