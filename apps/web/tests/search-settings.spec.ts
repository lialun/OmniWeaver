import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
const connections = [
  { id: 'alpha', name: '检索连接甲' },
  { id: 'beta', name: '检索连接乙' },
];
const tool = (name: string) => ({
  name,
  title: `检索 ${name}`,
  annotations: { readOnlyHint: true },
});
async function fixture(page: Page) {
  const writes: unknown[] = [];
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'PUT')
      writes.push(route.request().postDataJSON());
    return route.fulfill({
      json:
        path === '/api/settings'
          ? { language: 'zh' }
          : (path === '/api/overview' || path === '/api/sources/catalog')
            ? { sources: [], serverTime: '2026-12-03T00:00:00Z' }
            : path === '/api/research/search-provider'
              ? { provider: { connectionId: 'alpha', toolName: 'lookup' } }
              : path === '/api/task-mcp'
                ? { items: connections }
                : path.endsWith('/tools')
                  ? { items: [tool('lookup'), tool('second')] }
                  : { items: [] },
    });
  });
  return writes;
}
async function open(page: Page) {
  await page.goto('/#research');
  await page.locator('[data-search-configuration] > summary').click();
  return page.locator('[data-search-settings]');
}

test('language discard protects an unsaved search binding while its tools load', async ({ page }) => {
  const writes = await fixture(page);
  const form = await open(page);
  await expect(form.locator('[data-search-tool]')).toHaveValue('lookup');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/task-mcp/beta/tools', async route => {
    await gate;
    await route.fulfill({json:{items:[tool('lookup')]}});
  });
  await form.locator('[data-search-connection]').selectOption('beta');
  let confirmations = 0;
  page.on('dialog', async dialog => { confirmations++; await dialog.dismiss(); });
  await page.locator('#nav-language').selectOption('en');
  await expect.poll(() => confirmations).toBe(1);
  release();
  await expect(form.locator('[data-search-tool]')).toHaveValue('lookup');
  await expect(form.locator('[data-search-connection]')).toHaveValue('beta');
  expect(writes).toEqual([]);
});

test('language discard retains a discovery proposal after leaving the discovery workspace', async ({ page }) => {
  const writes = await fixture(page);
  const draft = {name:'待采用的发现计划', objective:'继续保留当前关注方向', guidance:'只采用有原始出处的材料。'};
  await page.route('**/api/research/guidance', route => route.fulfill({json:{reply:'请审阅这份草案。',draft}}));
  await page.goto('/#research');
  await page.locator('[data-research-action="new"]').click();
  await page.locator('#research-guide-message').fill('帮我拟一个发现计划');
  await page.locator('[data-guide-send]').click();
  await expect(page.locator('#research-guide-draft')).toHaveValue(draft.guidance);
  await page.locator('#nav-settings').click();
  let confirmations = 0;
  page.on('dialog', async dialog => { confirmations++; await dialog.dismiss(); });
  await page.locator('#nav-language').selectOption('en');
  await expect.poll(() => confirmations).toBe(1);
  await page.locator('#nav-research').click();
  await page.locator('[data-research-action="new"]').click();
  await expect(page.locator('#research-guide-draft')).toHaveValue(draft.guidance);
  expect(writes).toEqual([]);
});

test('search configuration locks unknown initial values and retries a failed inventory in place', async ({
  page,
}, info) => {
  const writes = await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let failed = true;
  await page.route('**/api/task-mcp', async (route) => {
    if (failed) {
      await gate;
      return route.fulfill({
        status: 503,
        json: { error: 'CONNECTIONS_UNAVAILABLE' },
      });
    }
    return route.fulfill({ json: { items: connections } });
  });
  const form = await open(page);
  await expect(form.locator('[type=submit]')).toBeDisabled();
  await expect(form.locator('[data-search-connection]')).toBeDisabled();
  release();
  await expect(form.locator('[data-search-feedback]')).toContainText(
    '请重新加载',
  );
  expect(writes).toHaveLength(0);
  failed = false;
  await form.locator('[data-search-retry]').click();
  await expect(form.locator('[data-search-connection]')).toHaveValue('alpha');
  await expect(form.locator('[data-search-tool]')).toHaveValue('lookup');
  await expect(form.locator('[type=submit]')).toBeEnabled();
  await auditAcrossThemes(page, info, 'search-provider');
});

test('a failed search provider save retains the chosen draft for a deliberate retry', async ({
  page,
}) => {
  const writes = await fixture(page);
  let failed = true;
  await page.route('**/api/research/search-provider', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    writes.push(route.request().postDataJSON());
    return failed
      ? route.fulfill({ status: 503, json: { error: '暂时无法保存搜索服务' } })
      : route.fulfill({ json: { ok: true } });
  });
  const form = await open(page);
  await expect(form.locator('[type=submit]')).toBeEnabled();
  await form.locator('[data-search-connection]').selectOption('beta');
  await expect(form.locator('[data-search-tool]')).toBeEnabled();
  await form.locator('[data-search-tool]').selectOption('second');
  await form.locator('[type=submit]').click();
  await expect(form.locator('[data-search-feedback]')).toContainText(
    '暂时无法保存',
  );
  await expect(form.locator('[data-search-connection]')).toHaveValue('beta');
  await expect(form.locator('[data-search-tool]')).toHaveValue('second');
  await expect(form.locator('[type=submit]')).toBeEnabled();
  failed = false;
  await form.locator('[type=submit]').click();
  await expect(form.locator('[data-search-feedback]')).toHaveText(
    '搜索服务已保存。',
  );
  expect(writes).toEqual([
    { binding: { connectionId: 'beta', toolName: 'second' } },
    { binding: { connectionId: 'beta', toolName: 'second' } },
  ]);
});

test('closing the search disclosure retains drafts and pending saves lock the submitted selection', async ({
  page,
}) => {
  const writes = await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/research/search-provider', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    writes.push(route.request().postDataJSON());
    await gate;
    return route.fulfill({ json: { ok: true } });
  });
  const form = await open(page);
  await expect(form.locator('[type=submit]')).toBeEnabled();
  await form.locator('[data-search-connection]').selectOption('beta');
  await expect(form.locator('[data-search-tool]')).toBeEnabled();
  await form.locator('[data-search-tool]').selectOption('second');
  const toggle = page.locator('[data-search-configuration] > summary');
  await toggle.click();
  await toggle.click();
  await expect(form.locator('[data-search-connection]')).toHaveValue('beta');
  await expect(form.locator('[data-search-tool]')).toHaveValue('second');
  await form.locator('[type=submit]').click();
  await expect(form.locator('[data-search-connection]')).toBeDisabled();
  await expect(form.locator('[data-search-tool]')).toBeDisabled();
  await expect(form.locator('[type=submit]')).toHaveText('正在保存…');
  release();
  await expect(form.locator('[data-search-feedback]')).toHaveText(
    '搜索服务已保存。',
  );
  expect(writes).toEqual([
    { binding: { connectionId: 'beta', toolName: 'second' } },
  ]);
  await expect(page.locator('[data-search-summary]')).toHaveText('检索连接乙');
});

test('late tools from an earlier visit to the same connection cannot replace the current catalog', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/research/search-provider', (route) =>
    route.fulfill({ json: { provider: null } }),
  );
  let alphaReads = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/task-mcp/alpha/tools', async (route) => {
    const read = ++alphaReads;
    if (read === 1) await gate;
    return route.fulfill({
      json: { items: [tool(read === 1 ? 'old' : 'current')] },
    });
  });
  const form = await open(page);
  const select = form.locator('[data-search-connection]');
  await expect(select).toBeEnabled();
  await select.selectOption('alpha');
  await expect.poll(() => alphaReads).toBe(1);
  await select.selectOption('beta');
  await expect(form.locator('[data-search-tool]')).toBeEnabled();
  await select.selectOption('alpha');
  await expect(form.locator('[data-search-tool]')).toHaveValue('current');
  const response = page.waitForResponse(
    (res) => new URL(res.url()).pathname === '/api/task-mcp/alpha/tools',
  );
  release();
  await (await response).finished();
  await expect(form.locator('[data-search-tool]')).toHaveValue('current');
});

test('a saved missing tool is retained until another tool is explicitly chosen', async ({
  page,
}) => {
  const writes = await fixture(page);
  await page.route('**/api/task-mcp/alpha/tools', (route) =>
    route.fulfill({ json: { items: [tool('replacement')] } }),
  );
  const form = await open(page);
  await expect(form.locator('[data-search-tool]')).toHaveValue('lookup');
  await expect(form.locator('[data-search-feedback]')).toContainText(
    '已保存的工具当前不可用',
  );
  await expect(form.locator('[type=submit]')).toBeDisabled();
  await form.locator('[data-search-tool]').selectOption('replacement');
  await form.locator('[type=submit]').click();
  await expect(form.locator('[data-search-feedback]')).toContainText('已保存');
  expect(writes).toEqual([
    { binding: { connectionId: 'alpha', toolName: 'replacement' } },
  ]);
});

test('a missing saved connection and failed tools read never become an empty binding', async ({
  page,
}) => {
  const writes = await fixture(page);
  await page.route('**/api/task-mcp', (route) =>
    route.fulfill({ json: { items: [connections[1]] } }),
  );
  await page.route('**/api/task-mcp/alpha/tools', (route) =>
    route.fulfill({ status: 404, json: { error: 'CONNECTION_NOT_FOUND' } }),
  );
  const form = await open(page);
  await expect(form.locator('[data-search-feedback]')).toContainText(
    '检索工具暂时无法读取',
  );
  await expect(form.locator('[data-search-connection]')).toHaveValue('alpha');
  await expect(form.locator('[data-search-tool]')).toHaveValue('lookup');
  await expect(form.locator('[type=submit]')).toBeDisabled();
  expect(writes).toHaveLength(0);
});
