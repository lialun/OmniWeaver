import { auditAcrossThemes } from './accessibility-check';
import { test, expect, type Page } from '@playwright/test';
import {
  zoomTest,
  expectZoomControl,
  nativeZoomScreenshot,
} from './browser-zoom';
// Browser contexts share the host clipboard, so these cases must not overwrite each other.
test.describe.configure({ mode: 'default' });
const id = '00000000-0000-4000-8000-000000000099';
const replayId = '00000000-0000-4000-8000-000000000098';
const template = 'export default ({body}: any) => body.items;';
const existing = {
  id,
  name: 'NapCat 群消息',
  description: 'QQ 群共用入口',
  authMode: 'none',
  mode: 'async',
  enabled: true,
  code: template,
  revision: 1,
  parserHeaders: ['ce-type'],
};
async function fixture(page: Page, initial = [existing]) {
  let endpoints = initial.map((item) => ({ ...item }));
  const sources: Record<string, unknown>[] = [];
  const writes: Array<{
    path: string;
    method: string;
    body: Record<string, unknown>;
  }> = [];
  let failSave = false;
  await page.context().route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let json: unknown = { items: [] };
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      json = {
        sources,
        items: [],
        runs: [],
        serverTime: new Date().toISOString(),
      };
    else if (
      path === '/api/report-endpoints' ||
      path === '/api/report-endpoints/' + id
    ) {
      if (['POST', 'PATCH', 'DELETE'].includes(request.method())) {
        const body =
          request.method() === 'DELETE' ? {} : request.postDataJSON();
        writes.push({ path, method: request.method(), body });
        if (failSave) {
          await route.fulfill({
            status: 400,
            json: { error: 'REPORT_SAVE_FAILED' },
          });
          return;
        }
        if (request.method() === 'DELETE') {
          endpoints = [];
          json = { deleted: true };
        } else {
          const current = endpoints[0];
          const endpoint = {
            enabled: true,
            parserHeaders: [],
            ...current,
            ...body,
            id,
            revision: (current?.revision ?? 0) + 1,
          };
          endpoints = [endpoint as typeof existing];
          json = {
            endpoint,
            ...(!body.authMode || body.authMode === 'none'
              ? {}
              : { token: 'once-visible-fixture-secret' }),
          };
        }
      } else json = { items: endpoints };
    } else if (path.endsWith('/sample')) {
      const sample = request.postDataJSON();
      try {
        if (sample.contentType === 'application/json')
          JSON.parse(sample.rawText);
      } catch {
        await route.fulfill({ status: 400, json: { error: 'INVALID_JSON' } });
        return;
      }
      json = { items: [{ content: 'Parsed fixture' }] };
    } else if (path === '/api/sources') {
      if (request.method() === 'POST') {
        const input = request.postDataJSON();
        writes.push({ path, method: 'POST', body: input });
        const source = {
          ...input,
          id: '00000000-0000-4000-8000-000000000001',
          url: '',
          code: '',
          config: {},
          intervalSeconds: 0,
          itemCount: 0,
          recentItemCount: 0,
          consecutiveFailures: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          nextRunAt: new Date().toISOString(),
          lastRun: null,
          lastSuccessAt: null,
        };
        sources.push(source);
        json = source;
      } else json = sources;
    } else if (/^\/api\/sources\/[^/]+\/(items|runs|repairs)$/.test(path)) {
      json = [];
    } else if (/^\/api\/sources\/[^/]+$/.test(path)) {
      const source = sources.find((item) => item.id === path.split('/').at(-1));
      if (request.method() === 'PUT') {
        const body = request.postDataJSON();
        writes.push({ path, method: 'PUT', body });
        if (source) Object.assign(source, body);
      }
      json = source;
    } else if (path === '/api/settings')
      json = { proxy: { configured: false }, privateNetworkAllowlist: [] };
    else if (path === '/api/settings/llm') json = { llm: {} };
    else if (path.endsWith('/icon')) {
      await route.fulfill({ status: 404 });
      return;
    }
    await route.fulfill({ json });
  });
  return {
    writes,
    sources,
    failSave: (value: boolean) => {
      failSave = value;
    },
  };
}
async function workspace(page: Page) {
  await page.goto('/#settings/reports');
  return page.locator('#settings-reports');
}

test('endpoint setup guidance is available on demand after configuration and visible on first use', async ({ page }) => {
  const state = await fixture(page);
  const root = await workspace(page);
  const help = root.locator('.report-setup-guide');
  await expect(help.locator('summary')).toBeVisible();
  await expect(help).not.toHaveAttribute('open');
  await expect(help.locator('.report-flow')).toBeHidden();
  await help.locator('summary').press('Enter');
  await expect(help.locator('.report-flow')).toBeVisible();
  await root.locator('[data-create]').click();
  await expect(page.getByRole('dialog', { name: '新建入口', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  expect(state.writes).toEqual([]);
  await page.context().route('**/api/report-endpoints', route => route.fulfill({ json: { items: [] } }));
  await page.reload();
  await expect(root.locator('.report-flow')).toBeVisible();
  await expect(root.locator('.report-setup-guide')).toHaveCount(0);
});

for (const language of ['zh', 'en'])
  test(`${language} endpoint inventory failure explains recovery before its diagnostic code`, async ({ page }) => {
    await page.addInitScript(lang => localStorage.setItem('ui_language', lang), language);
    const state = await fixture(page);
    let failed = true;
    await page.context().route('**/api/settings', route => route.fulfill({ json: { language } }));
    await page.context().route('**/api/report-endpoints', route => failed
      ? route.fulfill({ status: 503, json: { error: 'REQUEST_FAILED' } })
      : route.fulfill({ json: { items: [existing] } }));
    const root = await workspace(page);
    await expect(root.getByRole('alert')).toContainText(language === 'zh' ? '暂时无法加载上报入口' : 'Could not load report endpoints');
    const details = root.locator('details');
    await expect(details).not.toHaveAttribute('open');
    await expect(details.locator('code')).toHaveText('REQUEST_FAILED');
    await expect(details.locator('code')).toBeHidden();
    failed = false;
    await root.locator('[data-reload]').click();
    await expect(root.locator('[data-open]')).toHaveText(existing.name);
    await expect(root.locator('[role="alert"]:visible')).toHaveCount(0);
    expect(state.writes).toEqual([]);
  });

test('report inventory uses the lightweight source directory when full source statistics are unavailable', async ({ page }) => {
  const state = await fixture(page);
  state.sources.push({ id: '00000000-0000-4000-8000-000000000001', name: '仍可访问的关联来源', enabled: true, report: { endpointId: id } });
  let fullReads = 0;
  await page.context().route('**/api/sources', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    fullReads++;
    return route.fulfill({ status: 500, json: { error: 'SOURCE_STATS_UNAVAILABLE' } });
  });
  const root = await workspace(page);
  await expect(root.locator('[data-open]')).toHaveText(existing.name);
  await expect(root.locator('.report-list-main')).toContainText('1 个关联数据源');
  await root.locator('[data-open]').click();
  const link = root.locator('.report-linked-list a');
  await expect(link).toHaveText('仍可访问的关联来源');
  await expect(link).toHaveAttribute('href', '#sources/00000000-0000-4000-8000-000000000001');
  expect(fullReads).toBe(0);
  expect(state.writes).toEqual([]);
});

const savedSource = (endpointId = id) => ({
  id: '00000000-0000-4000-8000-000000000001',
  name: '已保存的上报来源',
  description: '已有来源说明',
  type: 'report',
  contentKind: 'message',
  enabled: true,
  url: '',
  code: '',
  config: {},
  intervalSeconds: 0,
  itemCount: 0,
  recentItemCount: 0,
  consecutiveFailures: 0,
  createdAt: '2026-12-03T00:00:00Z',
  updatedAt: '2026-12-03T00:00:00Z',
  nextRunAt: '2026-12-03T00:00:00Z',
  lastRun: null,
  lastSuccessAt: null,
  report: {
    endpointId,
    filterCode: 'export default (item: any) => Boolean(item.content);',
  },
});
async function editReportSource(page: Page) {
  await page.goto('/#sources');
  await page.locator('#source-management-toggle').click();
  await page.locator('#source-config').click();
  return page.getByRole('dialog', { name: '编辑上报数据源', exact: true });
}

test('report source creation opens while the catalog is pending and retries without losing its draft', async ({
  page,
}, info) => {
  const f = await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let failed = true;
  await page.route('**/api/report-endpoints', async (route) => {
    if (failed) {
      await gate;
      return route.fulfill({
        status: 503,
        json: { error: 'CATALOG_UNAVAILABLE' },
      });
    }
    return route.fulfill({ json: { items: [existing] } });
  });
  await page.goto('/#sources');
  await page.locator('#add-report-source').click();
  const dialog = page.getByRole('dialog', { name: '添加数据源', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('status')).toHaveText('正在读取上报入口…');
  await expect(dialog.getByLabel('上报入口', { exact: true })).toBeDisabled();
  await expect(
    dialog.getByRole('button', { name: '保存数据源', exact: true }),
  ).toBeDisabled();
  await dialog.getByLabel('数据源名称').fill('读取期间的草稿');
  await auditAcrossThemes(page, info, 'report-source-catalog-loading');
  release();
  await expect(dialog.locator('[data-catalog-status]')).toHaveText(
    '暂时无法加载上报入口',
  );
  await dialog.locator('[data-catalog-details] > summary').click();
  await expect(dialog.locator('[data-catalog-error]')).toHaveText(
    'CATALOG_UNAVAILABLE',
  );
  expect(f.writes).toHaveLength(0);
  await dialog.press('Escape');
  const discard = page.getByRole('dialog', {
    name: '放弃未保存的修改？',
    exact: true,
  });
  await expect(discard).toBeVisible();
  await discard.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog.getByLabel('数据源名称')).toHaveValue('读取期间的草稿');
  failed = false;
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  await expect(dialog.getByLabel('数据源名称')).toHaveValue('读取期间的草稿');
  await expect(dialog.getByLabel('上报入口', { exact: true })).toHaveValue(id);
  await expect(dialog.getByLabel('上报入口', { exact: true })).toBeFocused();
  await expect(
    dialog.getByRole('button', { name: '保存数据源', exact: true }),
  ).toBeEnabled();
});

test('a recovering endpoint catalog preserves newer source-name focus and draft', async ({
  page,
}) => {
  await fixture(page);
  let failed = true;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/report-endpoints', async (route) => {
    if (failed)
      return route.fulfill({
        status: 503,
        json: { error: 'CATALOG_UNAVAILABLE' },
      });
    await gate;
    return route.fulfill({ json: { items: [existing] } });
  });
  await page.goto('/#sources');
  await page.locator('#add-report-source').click();
  const dialog = page.getByRole('dialog', { name: '添加数据源', exact: true });
  const retry = dialog.getByRole('button', { name: '重试', exact: true });
  await expect(retry).toBeVisible();
  failed = false;
  await retry.click();
  await expect(dialog.getByRole('status')).toHaveText('正在读取上报入口…');
  const name = dialog.getByLabel('数据源名称');
  await name.fill('读取完成前的新草稿');
  release();
  await expect(dialog.getByLabel('上报入口', { exact: true })).toBeEnabled();
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('读取完成前的新草稿');
});

test('closing a pending source catalog aborts its read and cannot reopen or alter a newer dialog', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  await page.route('**/api/report-endpoints', async (route) => {
    reads++;
    if (reads === 1) await gate;
    await route.fulfill({ json: { items: [existing] } });
  });
  await page.goto('/#sources');
  const trigger = page.locator('#add-report-source');
  await trigger.click();
  let dialog = page.getByRole('dialog', { name: '添加数据源', exact: true });
  await expect(dialog.getByRole('status')).toBeVisible();
  const cancelled = page.waitForEvent('requestfailed', {
    predicate: (request) =>
      new URL(request.url()).pathname === '/api/report-endpoints',
  });
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await cancelled;
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  dialog = page.getByRole('dialog', { name: '添加数据源', exact: true });
  await dialog.getByLabel('数据源名称').fill('第二个窗口');
  await expect(dialog.getByLabel('上报入口', { exact: true })).toHaveValue(id);
  release();
  await expect(dialog).toHaveCount(1);
  await expect(dialog.getByLabel('数据源名称')).toHaveValue('第二个窗口');
});

test('adopting a catalog default does not mark an untouched source form dirty', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#sources');
  await page.locator('#add-report-source').click();
  const dialog = page.getByRole('dialog', { name: '添加数据源', exact: true });
  await expect(dialog.getByLabel('上报入口', { exact: true })).toHaveValue(id);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('source editing loads visibly, retries its own target and preserves its saved filter', async ({
  page,
}, info) => {
  const f = await fixture(page);
  const source = savedSource();
  f.sources.push(source);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let failed = true;
  await page.route('**/api/sources/' + source.id, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (failed) {
      await gate;
      return route.fulfill({
        status: 503,
        json: { error: 'SOURCE_UNAVAILABLE' },
      });
    }
    return route.fulfill({ json: source });
  });
  const dialog = await editReportSource(page);
  await expect(dialog.getByRole('status')).toHaveText('正在读取来源配置…');
  await expect(dialog.getByLabel('数据源名称')).toHaveCount(0);
  release();
  await expect(dialog.getByRole('alert')).toHaveText(
    '暂时无法读取来源配置，请重试。',
  );
  await dialog.locator('[data-read-details] > summary').click();
  await expect(dialog.locator('[data-read-error]')).toHaveText(
    'SOURCE_UNAVAILABLE',
  );
  await auditAcrossThemes(page, info, 'report-source-read-failure');
  failed = false;
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  await expect(dialog.getByLabel('数据源名称')).toHaveValue(source.name);
  await expect(dialog.getByLabel('过滤代码', { exact: true })).toHaveValue(
    source.report.filterCode,
  );
  await expect(dialog.getByLabel('上报入口', { exact: true })).toHaveValue(id);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(f.writes).toHaveLength(0);
});

test('a missing saved report endpoint never becomes an automatic replacement', async ({
  page,
}, info) => {
  const f = await fixture(page);
  const source = savedSource('00000000-0000-4000-8000-000000000097');
  f.sources.push(source);
  const dialog = await editReportSource(page);
  const endpoint = dialog.getByLabel('上报入口', { exact: true });
  await expect(endpoint).toHaveValue(source.report.endpointId);
  await expect(
    dialog.getByRole('button', { name: '保存数据源', exact: true }),
  ).toBeDisabled();
  await expect(dialog.locator('[data-catalog-status]')).toContainText(
    '已保存的上报入口当前不可用',
  );
  await expect(dialog.locator('[data-source-address]')).toBeHidden();
  expect(f.writes).toHaveLength(0);
  await auditAcrossThemes(page, info, 'report-source-unavailable-endpoint');
  await endpoint.selectOption(id);
  await dialog.getByRole('button', { name: '保存数据源', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(f.writes).toEqual([
    {
      path: '/api/sources/' + source.id,
      method: 'PUT',
      body: expect.objectContaining({
        name: source.name,
        report: { endpointId: id, filterCode: source.report.filterCode },
      }),
    },
  ]);
});

test('cancelling a source configuration read aborts the original target without reopening it', async ({
  page,
}) => {
  const f = await fixture(page);
  const source = savedSource();
  f.sources.push(source);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/sources/' + source.id, async (route) => {
    await gate;
    return route.fulfill({ json: source });
  });
  const dialog = await editReportSource(page);
  await expect(dialog.getByRole('status')).toHaveText('正在读取来源配置…');
  const cancelled = page.waitForEvent('requestfailed', {
    predicate: (request) =>
      new URL(request.url()).pathname === '/api/sources/' + source.id,
  });
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await cancelled;
  await expect(dialog).toHaveCount(0);
  release();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('#source-config')).toBeFocused();
  expect(f.writes).toHaveLength(0);
});

test('a source save failure keeps its frozen submission and brings retry feedback into view', async ({
  page,
}) => {
  const f = await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/sources', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await gate;
    return route.fulfill({
      status: 503,
      json: { error: 'SOURCE_SAVE_UNAVAILABLE' },
    });
  });
  await page.goto('/#sources');
  await page.locator('#add-report-source').click();
  const dialog = page.getByRole('dialog', { name: '添加数据源', exact: true });
  await dialog.getByLabel('数据源名称').fill('待保存来源');
  await dialog.getByRole('button', { name: '保存数据源', exact: true }).click();
  await expect(dialog.getByLabel('数据源名称')).toBeDisabled();
  await expect(dialog.getByLabel('上报入口', { exact: true })).toBeDisabled();
  release();
  await expect(dialog.locator('[data-error]')).toContainText(
    '暂时无法确认保存结果',
  );
  await expect(dialog.locator('[data-save-details] pre')).toHaveText(
    'SOURCE_SAVE_UNAVAILABLE',
  );
  await expect(dialog.locator('[data-error]')).toBeFocused();
  await expect(dialog.locator('[data-error]')).toBeInViewport();
  await expect(dialog.getByLabel('数据源名称')).toHaveValue('待保存来源');
  await expect(
    dialog.getByRole('button', { name: '保存数据源', exact: true }),
  ).toBeEnabled();
  expect(f.writes).toHaveLength(0);
});

test('the endpoint page requires parser code and keeps failed drafts', async ({
  page,
  context,
}) => {
  const f = await fixture(page, []);
  const root = await workspace(page);
  await expect(
    root.getByRole('heading', { name: '连接你的第一个消息入口' }),
  ).toBeVisible();
  await root
    .getByRole('button', { name: '新建入口', exact: true })
    .first()
    .click();
  const editor = page.getByRole('dialog', { name: '新建入口', exact: true });
  await expect(editor.getByLabel('解析代码', { exact: true })).toBeVisible();
  await editor.getByLabel('解析代码', { exact: true }).fill(template);
  await expect(editor.getByLabel('上报鉴权方式')).toBeVisible();
  await editor.getByLabel('入口名称', { exact: true }).fill('内网 NapCat');
  await editor.getByLabel('描述', { exact: true }).fill('个人群消息');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/report-endpoints', async (route) => {
    if (route.request().method() === 'POST') await gate;
    await route.fallback();
  });
  f.failSave(true);
  await editor.getByRole('button', { name: '新建入口', exact: true }).click();
  await expect(
    editor.getByRole('button', { name: '正在保存…', exact: true }),
  ).toBeDisabled();
  await expect(editor.getByLabel('入口名称', { exact: true })).toBeDisabled();
  await expect(editor.getByLabel('解析代码', { exact: true })).toBeDisabled();
  release();
  await expect(editor.getByRole('alert')).toContainText('暂时无法确认保存结果');
  await expect(editor.getByLabel('入口名称', { exact: true })).toBeEnabled();
  await expect(editor.getByLabel('入口名称', { exact: true })).toHaveValue(
    '内网 NapCat',
  );
  f.failSave(false);
  await editor.getByRole('button', { name: '新建入口', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(
    root.getByRole('heading', { name: '内网 NapCat', exact: true }),
  ).toBeVisible();
  await expect(
    root.getByRole('button', { name: '复制上报 URL', exact: true }),
  ).toBeVisible();
  expect(f.writes[1].body.authMode).toBe('none');
  expect(f.writes[1].body.mode).toBe('dynamic');
  expect(f.writes[1].body.code).toBe(template);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await root.getByRole('button', { name: '复制上报 URL', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain('/report/' + id);
  await expect(root.getByLabel('Endpoint token')).toHaveCount(0);
});

test('adding sources reuses an endpoint; creating an endpoint preserves the source draft and per-group filters are separate', async ({
  page,
}) => {
  const f = await fixture(page, []);
  await page.goto('/#sources');
  await page.locator('#add-report-source').click();
  const source = page.getByRole('dialog', { name: '添加数据源', exact: true });
  await source.getByLabel('数据源名称').fill('QQ · 产品群');
  await source.getByLabel('描述', { exact: true }).fill('产品群讨论');
  await source.getByRole('button', { name: '新建入口', exact: true }).click();
  const endpoint = page.getByRole('dialog', { name: '新建入口', exact: true });
  await endpoint.getByRole('button', { name: '取消', exact: true }).click();
  await expect(source.getByLabel('数据源名称')).toHaveValue('QQ · 产品群');
  await source.getByRole('button', { name: '新建入口', exact: true }).click();
  await endpoint.getByLabel('入口名称', { exact: true }).fill('NapCat 入口');
  await endpoint.getByLabel('解析代码', { exact: true }).fill(template);
  await endpoint.getByRole('button', { name: '新建入口', exact: true }).click();
  await expect(endpoint).toHaveCount(0);
  await expect(source.getByLabel('上报入口', { exact: true })).toHaveValue(id);
  await source.getByText('消息过滤 · 可选', { exact: true }).click();
  await source
    .getByLabel('过滤代码', { exact: true })
    .fill("export default (item: any) => item.extra.groupId === '1';");
  await source.getByRole('button', { name: '保存数据源', exact: true }).click();
  await expect(source).toHaveCount(0);
  expect(f.writes[1].body).toMatchObject({
    name: 'QQ · 产品群',
    description: '产品群讨论',
    type: 'report',
    report: {
      endpointId: id,
      filterCode: "export default (item: any) => item.extra.groupId === '1';",
    },
  });
  await page.locator('#add-report-source').click();
  await source.getByLabel('数据源名称').fill('QQ · 第二个群');
  await expect(source.getByLabel('上报入口', { exact: true })).toHaveValue(id);
  await source.getByRole('button', { name: '保存数据源', exact: true }).click();
  await expect.poll(() => f.writes.length).toBe(3);
  expect(f.writes[2].body.report).toEqual({ endpointId: id, filterCode: '' });
});

test('details add a linked source, pause independently, and delete requires an explicit confirmation', async ({
  page,
}) => {
  const f = await fixture(page);
  const root = await workspace(page);
  await root.getByRole('button', { name: existing.name, exact: true }).click();
  await root.getByRole('button', { name: '添加数据源', exact: true }).click();
  const source = page.getByRole('dialog', { name: '添加数据源', exact: true });
  await source.getByLabel('数据源名称').fill('独立 QQ 群');
  await source.getByRole('button', { name: '保存数据源', exact: true }).click();
  await expect(root.locator('.report-linked-list')).toContainText('独立 QQ 群');
  await root.getByRole('button', { name: '暂停接收', exact: true }).click();
  await expect(root.locator('.report-badge')).toHaveText('已暂停');
  expect(f.writes[1]).toMatchObject({
    method: 'PATCH',
    body: { enabled: false },
  });
  expect(f.writes[1].body).toEqual({ enabled: false, expectedRevision: existing.revision });
  await root.getByText('更多操作', { exact: true }).click();
  await root.getByRole('button', { name: '删除入口', exact: true }).click();
  let confirm = page.getByRole('dialog', { name: '删除入口', exact: true });
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  expect(f.writes.length).toBe(2);
  await root.getByRole('button', { name: '删除入口', exact: true }).click();
  confirm = page.getByRole('dialog', { name: '删除入口', exact: true });
  await confirm.getByRole('button', { name: '删除入口', exact: true }).click();
  await expect(
    root.getByRole('heading', { name: '连接你的第一个消息入口' }),
  ).toBeVisible();
  expect(f.writes[2].method).toBe('DELETE');
  await expect(page).toHaveURL(/#settings\/reports$/);
  await page.reload();
  await expect(
    root.getByRole('heading', { name: '连接你的第一个消息入口' }),
  ).toBeVisible();
});

test('unsaved edits require confirmation and credential configuration stays in advanced settings', async ({
  page,
}) => {
  const f = await fixture(page);
  const root = await workspace(page);
  await root.getByRole('button', { name: existing.name, exact: true }).click();
  await root.getByRole('button', { name: '编辑配置', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编辑配置', exact: true });
  await editor.getByLabel('入口名称', { exact: true }).fill('未保存修改');
  await editor.press('Escape');
  const confirm = page.getByRole('dialog', { name: '放弃未保存的修改？' });
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(editor.getByLabel('入口名称', { exact: true })).toHaveValue(
    '未保存修改',
  );
  await editor.getByText('高级配置 · 鉴权与解析代码', { exact: true }).click();
  await editor.getByLabel('上报鉴权方式').selectOption('hmac-sha1');
  await editor.getByRole('button', { name: '保存入口', exact: true }).click();
  await expect(root.getByLabel('Endpoint token')).toHaveValue(
    'once-visible-fixture-secret',
  );
  expect(f.writes[0].body.authMode).toBe('hmac-sha1');
  expect(f.writes[0].body.expectedRevision).toBe(1);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
    'once-visible-fixture-secret',
  );
  await root.getByRole('button', { name: '全部上报入口', exact: true }).click();
  await expect(page.getByLabel('Endpoint token')).toHaveCount(0);
});

test('receipt retries and parser tests are separate, and late receipt responses cannot replace a different tab', async ({
  page,
}) => {
  await fixture(page);
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let late = true;
  let retried = false;
  await page.route('**/api/report-endpoints/*/receipts', async (route) => {
    if (late) await pending;
    await route.fulfill({
      json: {
        items: [
          {
            id,
            status: retried ? 'pending' : 'failed',
            delivered: 0,
            error: retried ? null : 'REPORT_PROCESSING_FAILED',
            received_at: '2026-11-08T08:00:00Z',
            attempts: 1,
          },
        ],
      },
    });
  });
  await page.route('**/api/report-receipts/*/retry', async (route) => {
    retried = true;
    await route.fulfill({ json: { queued: true } });
  });
  const root = await workspace(page);
  await root.getByRole('button', { name: existing.name, exact: true }).click();
  await root.getByRole('tab', { name: '接收记录', exact: true }).click();
  await root.getByRole('tab', { name: '解析调试', exact: true }).click();
  release!();
  late = false;
  await expect(
    root.getByRole('button', { name: '测试解析', exact: true }),
  ).toBeVisible();
  await root.getByLabel('请求正文').fill('{');
  await root.getByRole('button', { name: '测试解析', exact: true }).click();
  await expect(root.locator('[data-test-error]')).toContainText(
    'JSON 格式有误',
  );
  await root.getByLabel('Content-Type').fill('application/xml');
  await root.getByLabel('请求正文').fill('<event>Build complete</event>');
  await root.getByLabel('ce-type').fill('build.completed');
  const preview = page.waitForRequest((request) =>
    request.url().endsWith('/sample?input=request'),
  );
  await root.getByRole('button', { name: '测试解析', exact: true }).click();
  expect((await preview).postDataJSON()).toEqual({
    contentType: 'application/xml',
    rawText: '<event>Build complete</event>',
    headers: { 'ce-type': 'build.completed' },
  });
  await expect(root.locator('.report-test-result')).toContainText(
    'Parsed fixture',
  );
  await root.getByRole('tab', { name: '接收记录', exact: true }).click();
  await expect(root.getByRole('cell', { name: '0 个数据源' })).toBeVisible();
  await root.getByRole('button', { name: '重试', exact: true }).click();
  await expect(root.getByText('等待处理', { exact: true })).toBeVisible();
});

test('dynamic HTTP preview submits the request method and query and shows the reply', async ({
  page,
}) => {
  await fixture(page, [{ ...existing, mode: 'dynamic' }]);
  await page.route(
    '**/api/report-endpoints/*/sample?input=request',
    async (route) => {
      expect(route.request().postDataJSON()).toMatchObject({
        method: 'GET',
        queryString: 'challenge=a%2Bb',
        rawText: '',
      });
      await route.fulfill({
        json: { items: [], response: { status: 200, body: 'a+b' } },
      });
    },
  );
  const root = await workspace(page);
  await root.getByRole('button', { name: existing.name, exact: true }).click();
  await expect(root.locator('.report-url span')).toHaveText('HTTP');
  await root.getByRole('tab', { name: '解析调试' }).click();
  await root.getByLabel('HTTP 方法').fill('GET');
  await root.getByLabel('查询字符串').fill('challenge=a%2Bb');
  await root.getByRole('button', { name: '测试解析' }).click();
  await expect(root.locator('.report-test-result')).toContainText(
    '"body": "a+b"',
  );
});

test('parser samples retain their own pending draft and result across tabs and endpoint navigation', async ({
  page,
}) => {
  await fixture(page, [
    existing,
    { ...existing, id: replayId, name: '另一个入口' },
  ]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let requests = 0;
  await page.route(
    '**/api/report-endpoints/' + id + '/sample?input=request',
    async (route) => {
      requests++;
      if (requests === 1) {
        await gate;
        return route.fulfill({
          json: { items: [{ content: '第一次样例的结果' }] },
        });
      }
      return route.fulfill({
        status: 503,
        json: { error: 'PARSER_UNAVAILABLE' },
      });
    },
  );
  const root = await workspace(page);
  await root.getByRole('button', { name: existing.name, exact: true }).click();
  await root.getByRole('tab', { name: '解析调试', exact: true }).click();
  const body = root.getByLabel('请求正文');
  await body.fill('{"items":[{"content":"第一份样例"}]}');
  await root.getByLabel('ce-type').fill('fixture.created');
  await root.getByRole('button', { name: '测试解析', exact: true }).click();
  await expect(body).toBeDisabled();
  await expect(root.getByLabel('Content-Type')).toBeDisabled();
  await expect(
    root.getByRole('button', { name: '正在测试…', exact: true }),
  ).toBeDisabled();
  await root.getByRole('tab', { name: '接收记录', exact: true }).click();
  await root.getByRole('tab', { name: '解析调试', exact: true }).click();
  await expect(body).toHaveValue('{"items":[{"content":"第一份样例"}]}');
  await expect(body).toBeDisabled();
  await root.getByRole('button', { name: '全部上报入口', exact: true }).click();
  await root.getByRole('button', { name: '另一个入口', exact: true }).click();
  await root.getByRole('tab', { name: '解析调试', exact: true }).click();
  await expect(body).toHaveValue('');
  release();
  await expect(root.locator('.report-test-result')).toBeHidden();
  await root.getByRole('button', { name: '全部上报入口', exact: true }).click();
  await root.getByRole('button', { name: existing.name, exact: true }).click();
  await root.getByRole('tab', { name: '解析调试', exact: true }).click();
  await expect(root.locator('.report-test-result')).toContainText(
    '第一次样例的结果',
  );
  await expect(root.getByLabel('ce-type')).toHaveValue('fixture.created');
  expect(requests).toBe(1);
  await body.fill('{"items":[]}');
  await expect(root.locator('.report-test-result')).toBeHidden();
  await root.getByRole('button', { name: '测试解析', exact: true }).click();
  await expect(root.locator('[data-test-error]')).toHaveText(
    'PARSER_UNAVAILABLE',
  );
  await expect(body).toBeEnabled();
  await expect(body).toHaveValue('{"items":[]}');
});

test('endpoint editor reveals required code and keeps failed feedback visible', async ({
  page,
}, info) => {
  const f = await fixture(page);
  const root = await workspace(page);
  await root.getByRole('button', { name: existing.name, exact: true }).click();
  await root.getByRole('button', { name: '编辑配置', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编辑配置', exact: true });
  await editor.getByText('高级配置 · 鉴权与解析代码', { exact: true }).click();
  const code = editor.getByLabel('解析代码', { exact: true });
  await code.fill('');
  await editor.getByText('高级配置 · 鉴权与解析代码', { exact: true }).click();
  await editor.getByRole('button', { name: '保存入口', exact: true }).click();
  await expect(code).toBeFocused();
  expect(f.writes).toHaveLength(0);
  await code.fill(template);
  await auditAcrossThemes(page, info, 'report-endpoint-editor');
  f.failSave(true);
  await editor.getByRole('button', { name: '保存入口', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('暂时无法确认保存结果');
  await expect(editor.getByRole('alert')).toBeFocused();
  await expect(editor.getByRole('alert')).toBeInViewport();
  await expect(code).toHaveValue(template);
});

for (const theme of ['light', 'dark'] as const) {
  for (const width of [320, 390, 650, 651, 768, 1440, 3840]) {
    test(`${theme} endpoint editor keeps sequential keyboard focus above its footer at ${width}px`, async ({
      page,
    }, info) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 650 });
      await fixture(page);
      const root = await workspace(page);
      await root
        .getByRole('button', { name: existing.name, exact: true })
        .click();
      await root.getByRole('button', { name: '编辑配置', exact: true }).click();
      const editor = page.getByRole('dialog', {
        name: '编辑配置',
        exact: true,
      });
      await editor.locator('details:has([name=code]) > summary').click();
      let previous = editor.getByLabel('入口名称', { exact: true });
      await previous.click();
      for (const next of [
        editor.getByLabel('描述', { exact: true }),
        editor.locator('details:has([name=code]) > summary'),
        editor.getByLabel('处理模式', { exact: true }),
        editor.getByLabel('上报鉴权方式', { exact: true }),
        editor.getByLabel('解析代码', { exact: true }),
        editor.locator('[name=parserHeaders]'),
      ]) {
        await previous.press('Tab');
        await expect(next).toBeFocused();
        const state = await next.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          );
          return {
            visible: hit === element || (hit !== null && element.contains(hit)),
            name: element.getAttribute('name'),
            top: box.top,
            bottom: box.bottom,
            hit: hit?.className,
          };
        });
        expect(state.visible, JSON.stringify(state)).toBe(true);
        previous = next;
      }
      await page.screenshot({
        path: info.outputPath(`report-editor-${theme}-${width}.png`),
      });
    });
  }
}

test('report parser debugging and populated receipts remain accessible across themes and widths', async ({
  page,
}, info) => {
  await fixture(page);
  await page.route('**/api/report-endpoints/*/receipts', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id,
            status: 'failed',
            delivered: 0,
            parsed_count: 2,
            error: 'PARSE_FAILED',
            received_at: '2026-12-03T08:00:00Z',
            attempts: 1,
            deliveries: [],
          },
        ],
      },
    }),
  );
  const root = await workspace(page);
  await root.getByRole('button', { name: existing.name, exact: true }).click();
  await root.getByRole('tab', { name: '接收记录', exact: true }).click();
  await expect(
    root.getByRole('button', { name: '重试', exact: true }),
  ).toBeVisible();
  await auditAcrossThemes(page, info, 'report-receipts');
  await root.getByRole('tab', { name: '解析调试', exact: true }).click();
  await root.getByLabel('请求正文').fill('{"items":[]}');
  await root.getByRole('button', { name: '测试解析', exact: true }).click();
  await expect(root.locator('.report-test-result')).toBeVisible();
  await auditAcrossThemes(page, info, 'report-parser-debugging');
});

test('receipts show parsed messages and filtered writes separately, and can reprocess completed input', async ({
  page,
}) => {
  await fixture(page);
  let reprocessed = false;
  await page.route('**/api/report-endpoints/*/receipts', async (route) => {
    await route.fulfill({
      json: {
        items: [
          {
            id,
            status: 'succeeded',
            attempts: 1,
            error: null,
            received_at: '2026-11-08T08:00:00Z',
            delivered: 1,
            parsed_count: 1,
            reprocessed_from: null,
            deliveries: [
              {
                sourceId: id,
                sourceName: 'Selected group',
                status: 'succeeded',
                itemCount: 0,
              },
              {
                sourceId: replayId,
                sourceName: 'Rebound target',
                status: 'skipped',
                itemCount: null,
                error: 'REPORT_SOURCE_REBOUND',
              },
            ],
          },
          ...(reprocessed
            ? [
                {
                  id: replayId,
                  status: 'pending',
                  attempts: 0,
                  error: null,
                  received_at: '2026-11-08T09:00:00Z',
                  delivered: 0,
                  parsed_count: null,
                  reprocessed_from: id,
                  deliveries: null,
                },
              ]
            : []),
        ],
      },
    });
  });
  await page.route('**/api/report-receipts/*/reprocess', async (route) => {
    expect(route.request().method()).toBe('POST');
    reprocessed = true;
    await route.fulfill({ json: { receiptId: replayId, accepted: true } });
  });
  const root = await workspace(page);
  await root.getByRole('button', { name: existing.name, exact: true }).click();
  await root.getByRole('tab', { name: '接收记录', exact: true }).click();
  await expect(root.getByText('解析 1 条', { exact: true })).toBeVisible();
  await expect(
    root.getByText('Selected group：写入 0 条', { exact: true }),
  ).toBeVisible();
  await expect(
    root.getByText('Rebound target：来源已改绑，跳过投递', { exact: true }),
  ).toBeVisible();
  await expect(
    root.getByRole('button', { name: '重试', exact: true }),
  ).toHaveCount(0);
  await root
    .getByRole('button', { name: '按当前规则重新处理', exact: true })
    .click();
  await expect(root.getByText('等待处理', { exact: true })).toBeVisible();
  await expect(
    root.getByText('重新处理自 ' + id.slice(0, 8), { exact: true }),
  ).toBeVisible();
  await expect(root.getByText('数量未记录', { exact: true })).toBeVisible();
});

for (const width of [375, 768])
  test(`report pages and creation fit ${width}px without document overflow`, async ({
    page,
  }) => {
    await fixture(page);
    await page.setViewportSize({ width, height: 900 });
    const root = await workspace(page);
    await root
      .getByRole('button', { name: existing.name, exact: true })
      .click();
    await expect(root.locator('.report-url')).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
    ).toBe(false);
    await root.getByRole('button', { name: '编辑配置', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '编辑配置', exact: true });
    await expect(
      editor.getByRole('button', { name: '保存入口', exact: true }),
    ).toBeVisible();
    const box = await editor.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
  });

test('load failures are retryable and parser reuse requires an explicit selection', async ({
  page,
}) => {
  const f = await fixture(page);
  let failed = false;
  await page.route('**/api/report-endpoints', async (route) => {
    if (!failed && route.request().method() === 'GET') {
      failed = true;
      await route.fulfill({
        status: 503,
        json: { error: 'REPORT_UNAVAILABLE' },
      });
    } else await route.fallback();
  });
  const root = await workspace(page);
  await expect(root.getByRole('alert')).toContainText('REPORT_UNAVAILABLE');
  await root.getByRole('button', { name: '刷新', exact: true }).click();
  await root.getByRole('button', { name: '新建入口', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '新建入口', exact: true });
  await editor.getByLabel('入口名称', { exact: true }).fill('Custom ingress');
  const code = editor.getByLabel('解析代码', { exact: true });
  await expect(code).toHaveValue('');
  await editor.getByRole('button', { name: '新建入口', exact: true }).click();
  expect(f.writes).toHaveLength(0);
  await editor.getByLabel('复用解析器', { exact: true }).selectOption(id);
  await expect(code).toHaveValue(template);
  const custom = 'export default ({ body }: any) => body.items;';
  await code.fill(custom);
  await editor.getByRole('button', { name: '新建入口', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect(f.writes[0].body.code).toBe(custom);
});

test('the list exposes the full report URL and copies it without opening details', async ({
  page,
  context,
}) => {
  await fixture(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const root = await workspace(page);
  const row = root.locator('.report-list-row');
  const value = await row.locator('.report-list-url code').innerText();
  expect(new URL(value).pathname).toBe('/report/' + id);
  await row.getByRole('button', { name: '复制上报 URL', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(value);
  await expect(
    row.getByRole('button', { name: '已复制', exact: true }),
  ).toBeVisible();
  await row.getByRole('button', { name: '已复制', exact: true }).click();
  await expect(
    row.getByRole('button', { name: '复制上报 URL', exact: true }),
  ).toBeVisible();
  await expect(
    root.getByRole('heading', { name: '上报入口', exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 375, height: 900 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
  ).toBe(false);
});

test('source creation exposes an immediately copyable URL for the selected or newly created endpoint', async ({
  page,
  context,
}) => {
  await fixture(page, []);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/#sources');
  await page.locator('#add-report-source').click();
  const source = page.getByRole('dialog', { name: '添加数据源', exact: true });
  await source.getByLabel('数据源名称').fill('未保存的群来源');
  await expect(
    source.getByRole('button', { name: '复制上报 URL', exact: true }),
  ).toBeHidden();
  await source.getByRole('button', { name: '新建入口', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '新建入口', exact: true });
  await editor.getByLabel('入口名称', { exact: true }).fill('新上报入口');
  await editor.getByLabel('解析代码', { exact: true }).fill(template);
  await editor.getByRole('button', { name: '新建入口', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(source.locator('[data-source-url]')).toContainText(
    '/report/' + id,
  );
  await expect(source.locator('[data-source-url]')).toContainText('/report/');
  const value = await source.locator('[data-source-url]').innerText();
  expect(new URL(value).pathname).toBe('/report/' + id);
  await source
    .getByRole('button', { name: '复制上报 URL', exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(value);
  await expect(source.getByLabel('数据源名称')).toHaveValue('未保存的群来源');
});

test('LAN HTTP copying works without Clipboard API, including inside the source modal', async ({
  page,
}) => {
  await fixture(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: (command: string) => {
        const input = document.activeElement as HTMLTextAreaElement;
        if (
          command !== 'copy' ||
          input.tagName !== 'TEXTAREA' ||
          input.selectionStart !== 0 ||
          input.selectionEnd !== input.value.length
        )
          return false;
        (window as unknown as { copiedUrl: string }).copiedUrl = input.value;
        return true;
      },
    });
  });
  await page.goto('/#sources');
  await page.locator('#add-report-source').click();
  const source = page.getByRole('dialog', { name: '添加数据源', exact: true });
  await expect(source.locator('[data-source-url]')).toContainText('/report/');
  const value = await source.locator('[data-source-url]').innerText();
  await source
    .getByRole('button', { name: '复制上报 URL', exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { copiedUrl: string }).copiedUrl,
      ),
    )
    .toBe(value);
  await expect(
    source.getByRole('button', { name: '已复制', exact: true }),
  ).toBeVisible();
});

test('blocked clipboard access offers a selected manual URL and never claims copying succeeded', async ({
  page,
}) => {
  await fixture(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error('denied');
        },
      },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => false,
    });
  });
  const root = await workspace(page);
  const row = root.locator('.report-list-row');
  const value = await row.locator('.report-list-url code').innerText();
  await row.getByRole('button', { name: '复制上报 URL', exact: true }).click();
  const manual = page.getByRole('dialog', {
    name: '复制上报 URL',
    exact: true,
  });
  const input = manual.getByLabel('上报地址', { exact: true });
  await expect(input).toHaveValue(value);
  await expect(input).toBeFocused();
  expect(
    await input.evaluate((el) => (el as HTMLInputElement).selectionEnd),
  ).toBe(value.length);
  await expect(manual).toContainText('地址已选中');
  await manual.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(
    row.getByRole('button', { name: '已复制', exact: true }),
  ).toHaveCount(0);
});

test('report directory, details and source creation expose accessible controls', async ({
  page,
}, info) => {
  await fixture(page);
  const root = await workspace(page);
  await expect(
    root.getByRole('button', { name: existing.name, exact: true }),
  ).toBeVisible();
  await auditAcrossThemes(page, info, 'report-directory');
  await root.getByRole('button', { name: existing.name, exact: true }).click();
  await expect(
    root.getByRole('button', { name: '添加数据源', exact: true }),
  ).toBeVisible();
  await auditAcrossThemes(page, info, 'report-details');
  await root.getByRole('button', { name: '添加数据源', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: '添加数据源', exact: true }),
  ).toBeVisible();
  await auditAcrossThemes(page, info, 'report-source-editor');
});

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(`${language} ${theme} native report dialog zoom`, () => {
      zoomTest.use({ colorScheme: theme });
      zoomTest(
        'native report dialog zoom retains drafts and reachable sequential controls',
        async ({ page, zoom }, info) => {
          await page.addInitScript(
            (lang) => localStorage.setItem('ui_language', lang),
            language,
          );
          const f = await fixture(page);
          const root = await workspace(page);
          await root
            .getByRole('button', { name: existing.name, exact: true })
            .click();
          await root
            .getByRole('button', {
              name: language === 'zh' ? '编辑配置' : 'Edit settings',
              exact: true,
            })
            .click();
          const dialog = page.locator('.report-endpoint-editor');
          await dialog.locator('details:has([name=code]) > summary').click();
          const name = dialog.locator('[name=name]');
          const draft = 'Retain endpoint draft through zoom';
          await name.fill(draft);
          for (const factor of [2, 4, 1]) {
            expect(await zoom(factor)).toBeCloseTo(factor, 6);
            await expectZoomControl(name);
            await expect(name).toHaveValue(draft);
            if (factor === 2) {
              const cancel = dialog.locator('footer [data-close]');
              const beforeFooterFocus = await dialog.evaluate(
                (el) => el.scrollTop,
              );
              await cancel.focus();
              await expectZoomControl(cancel);
              expect(await dialog.evaluate((el) => el.scrollTop)).toBe(
                beforeFooterFocus,
              );
              await cancel.press('Enter');
              const confirmation = page.locator('.report-confirm');
              const keepEditing = confirmation.locator('[value=cancel]');
              await expectZoomControl(keepEditing);
              expect(await zoom(4)).toBeCloseTo(4, 6);
              await expectZoomControl(keepEditing);
              await keepEditing.press('Enter');
              await expect(confirmation).toHaveCount(0);
              await expect(name).toHaveValue(draft);
              expect(f.writes).toHaveLength(0);
              expect(await zoom(2)).toBeCloseTo(2, 6);
              await name.focus();
              await expectZoomControl(name);
            }
            await nativeZoomScreenshot(
              page,
              info.outputPath(`report-zoom-${factor}.png`),
            );
          }
          expect(await zoom(4)).toBeCloseTo(4, 6);
          await expectZoomControl(name);
          let previous = name;
          for (const control of [
            dialog.locator('[name=description]'),
            dialog.locator('details:has([name=code]) > summary'),
            dialog.locator('[name=mode]'),
            dialog.locator('[name=authMode]'),
            dialog.locator('[name=code]'),
            dialog.locator('[name=parserHeaders]'),
          ]) {
            await previous.press('Tab');
            await expectZoomControl(control);
            if ((await control.getAttribute('name')) === 'code')
              await nativeZoomScreenshot(
                page,
                info.outputPath('report-code-zoom-4.png'),
              );
            previous = control;
          }
          const save = dialog.locator('[type=submit]');
          await save.focus();
          await expectZoomControl(save);
          f.failSave(true);
          await save.press('Enter');
          const error = dialog.getByRole('alert');
          await expect(error).toHaveText(
            language === 'zh'
              ? '暂时无法确认保存结果。草稿已保留，请先核对已保存的配置，再决定是否重试。'
              : 'The save result could not be confirmed. Your draft is retained. Check the saved settings before retrying.',
          );
          await expectZoomControl(error);
          await expect(name).toHaveValue(draft);
          await nativeZoomScreenshot(
            page,
            info.outputPath('report-error-zoom-4.png'),
          );
          await error.press('Tab');
          const review = dialog.locator('[data-save-review]');
          await expectZoomControl(review);
          await nativeZoomScreenshot(
            page,
            info.outputPath('report-recovery-zoom-4.png'),
          );
          await review.press('Tab');
          const technical = dialog.locator('[data-save-details] > summary');
          await expectZoomControl(technical);
          await technical.press('Enter');
          await expect(dialog.locator('[data-save-details] pre')).toHaveText(
            'REPORT_SAVE_FAILED',
          );
          f.failSave(false);
          await save.focus();
          await expectZoomControl(save);
          await save.press('Enter');
          await expect(dialog).toHaveCount(0);
          expect(f.writes.at(-1)?.body.name).toBe(draft);
        },
      );
    });

for (const theme of ['light', 'dark'] as const)
  test(`${theme} nested report confirmation keeps its own focus after short-height reflow`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 1440, height: 900 });
    const f = await fixture(page);
    const root = await workspace(page);
    await root
      .getByRole('button', { name: existing.name, exact: true })
      .click();
    await root.getByRole('button', { name: '编辑配置', exact: true }).click();
    const editor = page.locator('.report-endpoint-editor');
    await editor.locator('[name=name]').fill('Keep this pending draft');
    await editor.locator('footer [data-close]').click();
    const confirmation = page.locator('.report-confirm');
    const keep = confirmation.locator('[value=cancel]');
    await expect(keep).toBeFocused();
    await page.setViewportSize({ width: 320, height: 180 });
    await expectZoomControl(keep);
    await keep.press('Enter');
    await expect(confirmation).toHaveCount(0);
    await expect(editor.locator('[name=name]')).toHaveValue(
      'Keep this pending draft',
    );
    expect(f.writes).toHaveLength(0);
    await editor.locator('[name=name]').fill(existing.name);
    await editor.press('Escape');
    await expect(editor).toHaveCount(0);
  });

for (const language of ['zh', 'en'])
  for (const width of [320, 1440])
    test(`${language} report save feedback explains recovery and retains technical evidence at${width}`, async ({
      page,
    }, info) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.setViewportSize({ width, height: 640 });
      const f = await fixture(page);
      const root = await workspace(page);
      await root
        .getByRole('button', { name: existing.name, exact: true })
        .click();
      await root
        .getByRole('button', {
          name: language === 'zh' ? '编辑配置' : 'Edit settings',
          exact: true,
        })
        .click();
      const dialog = page.locator('.report-endpoint-editor');
      const name = dialog.locator('[name=name]');
      const draft = 'Preserve the intended settings';
      await name.fill(draft);
      const technical =
        'REMOTE_REJECTED <img src=x onerror="window.injected=1">';
      let conflict = false;
      let attempts = 0;
      await page.route('**/api/report-endpoints/' + id, async (route) => {
        if (route.request().method() !== 'PATCH') return route.fallback();
        attempts++;
        return route.fulfill({
          status: conflict ? 409 : 400,
          json: conflict
            ? {
                error: 'INPUT_CONFLICT',
                message: 'Revision was changed elsewhere.',
              }
            : { error: 'REMOTE_REJECTED', message: technical },
        });
      });
      const save = dialog.locator('[type=submit]');
      await save.click();
      const alert = dialog.getByRole('alert');
      await expect(alert).toHaveText(
        language === 'zh'
          ? '暂时无法确认保存结果。草稿已保留，请先核对已保存的配置，再决定是否重试。'
          : 'The save result could not be confirmed. Your draft is retained. Check the saved settings before retrying.',
      );
      await expect(alert).toBeFocused();
      await expect(name).toHaveValue(draft);
      await page.screenshot({
        path: info.outputPath('report-save-feedback.png'),
      });
      const review = dialog.locator('[data-save-review]');
      await expect(review).toHaveAttribute(
        'href',
        '#settings/reports?endpoint=' + id,
      );
      const popup = page.waitForEvent('popup');
      await review.click();
      const savedSettings = await popup;
      await expect(
        savedSettings.getByRole('heading', {
          name: existing.name,
          exact: true,
        }),
      ).toBeVisible();
      await savedSettings.close();
      expect(attempts).toBe(1);
      await expect(name).toHaveValue(draft);
      const details = dialog.locator('[data-save-details]');
      await expect(details).toBeVisible();
      await expect(details).not.toHaveAttribute('open');
      await details.locator('summary').press('Enter');
      await expect(details.locator('pre')).toHaveText(technical);
      await expect(details.locator('img')).toHaveCount(0);
      if (language === 'zh')
        await auditAcrossThemes(page, info, 'report-save-recovery');
      conflict = true;
      await save.click();
      await expect(alert).toHaveText(
        language === 'zh'
          ? '配置已被更新。请保留你的草稿，刷新后再合并修改。'
          : 'These settings changed. Keep a copy of your draft, then refresh before merging your changes.',
      );
      await expect(name).toHaveValue(draft);
      await details.locator('summary').press('Enter');
      await expect(details.locator('pre')).toContainText('INPUT_CONFLICT');
      await expect(details.locator('pre')).toContainText(
        'Revision was changed elsewhere.',
      );
      expect(attempts).toBe(2);
      expect(f.writes).toHaveLength(0);
      // Reviewing and dismissing a conflict must not submit any changes.
      await name.fill(existing.name);
      await dialog.press('Escape');
      await expect(dialog).toHaveCount(0);
    });

for (const language of ['zh', 'en'])
  for (const width of [320, 1440])
    test(`${language} report source save recovery preserves its own draft and review target at${width}`, async ({
      page,
    }, info) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.setViewportSize({ width, height: 640 });
      const f = await fixture(page);
      const source = savedSource();
      f.sources.push(source);
      await page.goto('/#sources');
      await page.locator('#source-management-toggle').click();
      await page.locator('#source-config').click();
      const dialog = page.locator('.report-source-editor');
      const name = dialog.locator('[name=name]');
      await expect(name).toHaveValue(source.name);
      const draft = 'Keep the source edit';
      await name.fill(draft);
      await page.route('**/api/sources/' + source.id, (route) =>
        route.request().method() === 'PUT'
          ? route.fulfill({
              status: 400,
              json: { error: 'REPORT_SOURCE_REJECTED' },
            })
          : route.fallback(),
      );
      await dialog.locator('[type=submit]').click();
      await expect(dialog.getByRole('alert')).toContainText(
        language === 'zh' ? '草稿已保留' : 'Your draft is retained',
      );
      await page.screenshot({
        path: info.outputPath('report-source-save-feedback.png'),
      });
      const review = dialog.locator('[data-save-review]');
      await expect(review).toHaveAttribute('href', '#sources/' + source.id);
      const popup = page.waitForEvent('popup');
      await review.click();
      const savedSettings = await popup;
      await expect(savedSettings.locator('#source-detail h2')).toHaveText(
        source.name,
      );
      await savedSettings.close();
      await expect(name).toHaveValue(draft);
      const details = dialog.locator('[data-save-details]');
      await details.locator('summary').click();
      await expect(details.locator('pre')).toHaveText('REPORT_SOURCE_REJECTED');
      if (language === 'zh')
        await auditAcrossThemes(page, info, 'report-source-save-recovery');
      await page.unroute('**/api/sources/' + source.id);
      await dialog.locator('[type=submit]').click();
      await expect(dialog).toHaveCount(0);
      expect(f.writes.at(-1)?.body.name).toBe(draft);
      expect(f.writes.at(-1)?.path).toBe('/api/sources/' + source.id);
    });

for (const theme of ['light', 'dark'] as const)
  for (const width of [320, 1440]) {
    test(`${theme} report endpoint and tab addresses survive Back and reload at${width}`, async ({
      page,
    }, info) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 720 });
      const second = {
        ...existing,
        id: replayId,
        name: 'Independent endpoint',
      };
      const f = await fixture(page, [existing, second]);
      const root = await workspace(page);
      const row = root
        .locator('.report-list-row')
        .filter({ hasText: existing.name });
      await expect(row.getByRole('button')).toHaveCount(2);
      const open = row.getByRole('button', {
        name: existing.name,
        exact: true,
      });
      // Firefox can report a 44px box as 43.999984px.
      const targetHeight = (await open.boundingBox())!.height;
      expect(Math.round(targetHeight * 1000) / 1000).toBeGreaterThanOrEqual(44);
      await open.click();
      await expect(page).toHaveURL(
        new RegExp('#settings/reports\\?endpoint=' + id + '$'),
      );
      await expect(
        root.getByRole('heading', { name: existing.name, exact: true }),
      ).toBeFocused();
      await root.getByRole('tab', { name: '解析调试', exact: true }).click();
      await root
        .getByLabel('请求正文', { exact: true })
        .fill('Keep this local sample');
      const testAddress = page.url();
      expect(testAddress).toContain('endpoint=' + id + '&tab=test');
      await root.getByRole('tab', { name: '接收记录', exact: true }).click();
      await expect(page).toHaveURL(/&tab=receipts$/);
      await page.goBack();
      await expect(page).toHaveURL(testAddress);
      await expect(
        root.getByRole('tab', { name: '解析调试', exact: true }),
      ).toHaveAttribute('aria-selected', 'true');
      await expect(root.getByLabel('请求正文', { exact: true })).toHaveValue(
        'Keep this local sample',
      );
      await root
        .getByRole('button', { name: '全部上报入口', exact: true })
        .click();
      await expect(page).toHaveURL(/#settings\/reports$/);
      await root
        .getByRole('button', { name: second.name, exact: true })
        .click();
      await expect(page).toHaveURL(new RegExp('endpoint=' + replayId + '$'));
      await page.goBack();
      await expect(root.locator('.report-list-row')).toHaveCount(2);
      await page.goBack();
      await expect(page).toHaveURL(testAddress);
      await expect(root.getByLabel('请求正文', { exact: true })).toHaveValue(
        'Keep this local sample',
      );
      await page.reload();
      await expect(page).toHaveURL(testAddress);
      await expect(
        root.getByRole('heading', { name: existing.name, exact: true }),
      ).toBeVisible();
      await expect(
        root.getByRole('tab', { name: '解析调试', exact: true }),
      ).toHaveAttribute('aria-selected', 'true');
      await page.goto('/#chat');
      await page.goBack();
      await expect(page).toHaveURL(testAddress);
      await expect(root.getByLabel('请求正文', { exact: true })).toBeVisible();
      await page.screenshot({
        path: info.outputPath('report-address-restored.png'),
      });
      if (theme === 'light' && width === 320)
        await auditAcrossThemes(page, info, 'report-address-restoration');
      expect(f.writes).toHaveLength(0);
    });
  }

for (const theme of ['light', 'dark'] as const) {
  test(`${theme} a report directory completion respects newer navigation focus`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 1440, height: 900 });
    const f = await fixture(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/report-endpoints', async (route) => {
      await gate;
      return route.fulfill({ json: { items: [existing] } });
    });
    await page.goto('/#settings/reports?endpoint=' + id);
    const root = page.locator('#settings-reports');
    await expect(root.getByRole('status')).toBeVisible();
    const navigation = page.locator('#nav-chat');
    await navigation.focus();
    release();
    await expect(
      root.getByRole('heading', { name: existing.name, exact: true }),
    ).toBeVisible();
    await expect(navigation).toBeFocused();
    expect(f.writes).toHaveLength(0);
  });
  test(`${theme} missing report endpoint keeps its address and recovers only the requested endpoint`, async ({
    page,
  }, info) => {
    await page.emulateMedia({ colorScheme: theme });
    const f = await fixture(page);
    const target = '/#settings/reports?endpoint=' + replayId + '&tab=test';
    await page.goto(target);
    const root = page.locator('#settings-reports');
    await expect(
      root.getByRole('heading', { name: '此上报入口不可用', exact: true }),
    ).toBeVisible();
    await expect(
      root.getByRole('button', { name: '编辑配置', exact: true }),
    ).toHaveCount(0);
    await expect(page).toHaveURL(
      new RegExp('endpoint=' + replayId + '&tab=test$'),
    );
    if (theme === 'light')
      await auditAcrossThemes(page, info, 'report-address-unavailable');
    await page.route('**/api/report-endpoints', (route) =>
      route.fulfill({
        json: {
          items: [
            existing,
            { ...existing, id: replayId, name: 'Recovered endpoint' },
          ],
        },
      }),
    );
    await root.getByRole('button', { name: '刷新', exact: true }).click();
    await expect(
      root.getByRole('heading', { name: 'Recovered endpoint', exact: true }),
    ).toBeVisible();
    await expect(
      root.getByRole('tab', { name: '解析调试', exact: true }),
    ).toHaveAttribute('aria-selected', 'true');
    expect(f.writes).toHaveLength(0);
  });
  test(`${theme} a late report directory read honors the current address`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    const f = await fixture(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    await page.route('**/api/report-endpoints', async (route) => {
      reads++;
      await gate;
      return route.fulfill({
        json: {
          items: [
            existing,
            { ...existing, id: replayId, name: 'Later target' },
          ],
        },
      });
    });
    await page.goto('/#settings/reports?endpoint=' + id + '&tab=receipts');
    const root = page.locator('#settings-reports');
    await expect(root.getByRole('status')).toContainText('加载');
    await page.goto('/#settings/reports?endpoint=' + replayId + '&tab=test');
    release();
    await expect(
      root.getByRole('heading', { name: 'Later target', exact: true }),
    ).toBeVisible();
    await expect(
      root.getByRole('tab', { name: '解析调试', exact: true }),
    ).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveURL(
      new RegExp('endpoint=' + replayId + '&tab=test$'),
    );
    expect(reads).toBe(1);
    expect(f.writes).toHaveLength(0);
  });
}

for (const theme of ['light', 'dark'] as const)
  for (const outcome of ['saved', 'failed'])
    test(`${theme} a ${outcome} report action cannot retarget a newer endpoint`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      await fixture(page, [
        existing,
        { ...existing, id: replayId, name: 'Newer selection' },
      ]);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let puts = 0;
      await page.route('**/api/report-endpoints/' + id, async (route) => {
        if (route.request().method() !== 'PATCH') return route.fallback();
        puts++;
        await gate;
        return route.fulfill(
          outcome === 'saved'
            ? {
                json: {
                  endpoint: { ...existing, enabled: false, revision: 2 },
                },
              }
            : { status: 503, json: { error: 'OLD_ENDPOINT_ACTION_FAILED' } },
        );
      });
      const root = await workspace(page);
      await root
        .getByRole('button', { name: existing.name, exact: true })
        .click();
      await root.getByRole('button', { name: '暂停接收', exact: true }).click();
      await root
        .getByRole('button', { name: '全部上报入口', exact: true })
        .click();
      await root
        .getByRole('button', { name: 'Newer selection', exact: true })
        .click();
      const finished = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          new URL(response.url()).pathname.endsWith('/' + id),
      );
      release();
      await (await finished).finished();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          ),
      );
      await expect(page).toHaveURL(new RegExp('endpoint=' + replayId + '$'));
      await expect(
        root.getByRole('heading', { name: 'Newer selection', exact: true }),
      ).toBeVisible();
      await expect(root.locator('[data-notice]')).toBeEmpty();
      expect(puts).toBe(1);
      await root
        .getByRole('button', { name: '全部上报入口', exact: true })
        .click();
      await root
        .getByRole('button', { name: existing.name, exact: true })
        .click();
      await expect(root.locator('.report-badge')).toHaveText(
        outcome === 'saved' ? '已暂停' : '接收中',
      );
    });

for (const theme of ['light', 'dark'] as const)
  for (const width of [320, 1440])
    for (const mode of ['async', 'dynamic'])
      test(`${theme} ${mode} report samples survive unrelated endpoint revisions at${width}`, async ({
        page,
      }) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 720 });
        const f = await fixture(page, [{ ...existing, mode }]);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let tests = 0;
        await page.route(
          '**/api/report-endpoints/' + id + '/sample?input=request',
          async (route) => {
            tests++;
            await gate;
            return route.fulfill({
              json: { items: [{ content: 'Retained parser result' }] },
            });
          },
        );
        const root = await workspace(page);
        await root
          .getByRole('button', { name: existing.name, exact: true })
          .click();
        await root.getByRole('tab', { name: '解析调试', exact: true }).click();
        const sample = root.getByLabel('请求正文', { exact: true });
        await sample.fill('{"content":"Keep this sample"}');
        await sample.evaluate((el) =>
          el.setAttribute('data-retained', 'sample'),
        );
        await root
          .getByLabel('ce-type', { exact: true })
          .fill('fixture.created');
        if (mode === 'dynamic') {
          await root.getByLabel('HTTP 方法', { exact: true }).fill('PATCH');
          await root
            .getByLabel('查询字符串', { exact: true })
            .fill('draft=retained');
        }
        await root
          .getByRole('button', { name: '测试解析', exact: true })
          .click();
        await expect(sample).toBeDisabled();
        await root
          .getByRole('button', { name: '暂停接收', exact: true })
          .click();
        await expect(root.locator('.report-badge')).toHaveText('已暂停');
        await expect(sample).toHaveValue('{"content":"Keep this sample"}');
        await expect(sample).toHaveAttribute('data-retained', 'sample');
        await expect(sample).toBeDisabled();
        release();
        await expect(root.locator('.report-test-result')).toContainText(
          'Retained parser result',
        );
        await expect(sample).toBeEnabled();
        await root
          .getByRole('button', { name: '编辑配置', exact: true })
          .click();
        let editor = page.locator('.report-endpoint-editor');
        await editor
          .getByLabel('入口名称', { exact: true })
          .fill('Renamed endpoint');
        await editor.locator('[type=submit]').click();
        await expect(editor).toHaveCount(0);
        await expect(sample).toHaveValue('{"content":"Keep this sample"}');
        await expect(root.locator('.report-test-result')).toContainText(
          'Retained parser result',
        );
        await expect(root.getByLabel('ce-type', { exact: true })).toHaveValue(
          'fixture.created',
        );
        if (mode === 'dynamic') {
          await expect(
            root.getByLabel('HTTP 方法', { exact: true }),
          ).toHaveValue('PATCH');
          await expect(
            root.getByLabel('查询字符串', { exact: true }),
          ).toHaveValue('draft=retained');
        }
        await page.goto('/#chat');
        await page.goBack();
        await expect(sample).toHaveValue('{"content":"Keep this sample"}');
        await expect(root.locator('.report-test-result')).toContainText(
          'Retained parser result',
        );
        await root
          .getByRole('button', { name: '编辑配置', exact: true })
          .click();
        editor = page.locator('.report-endpoint-editor');
        await editor
          .getByText('高级配置 · 鉴权与解析代码', { exact: true })
          .click();
        await editor
          .getByLabel('解析代码', { exact: true })
          .fill('export default () => [];');
        await editor.locator('[type=submit]').click();
        await expect(editor).toHaveCount(0);
        await expect(root.locator('.report-test-result')).toBeHidden();
        expect(tests).toBe(1);
        expect(
          f.writes.filter((write) => write.method === 'PATCH'),
        ).toHaveLength(3);
      });

for (const theme of ['light', 'dark'] as const) {
  test(`${theme} a status-only report response retains newer sample focus and selection`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({
      width: theme === 'light' ? 320 : 1440,
      height: 720,
    });
    await fixture(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/report-endpoints/' + id, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      await gate;
      return route.fulfill({
        json: { endpoint: { ...existing, enabled: false, revision: 2 } },
      });
    });
    const root = await workspace(page);
    await root
      .getByRole('button', { name: existing.name, exact: true })
      .click();
    await root.getByRole('tab', { name: '解析调试', exact: true }).click();
    const sample = root.getByLabel('请求正文', { exact: true });
    await sample.fill('Sample under active editing');
    await root.getByRole('button', { name: '暂停接收', exact: true }).click();
    await sample.focus();
    await sample.evaluate((el) =>
      (el as HTMLTextAreaElement).setSelectionRange(7, 12),
    );
    release();
    await expect(root.locator('.report-badge')).toHaveText('已暂停');
    await expect(sample).toBeFocused();
    await expect(sample).toHaveValue('Sample under active editing');
    expect(
      await sample.evaluate((el) => [
        (el as HTMLTextAreaElement).selectionStart,
        (el as HTMLTextAreaElement).selectionEnd,
      ]),
    ).toEqual([7, 12]);
  });
}

for (const language of ['zh', 'en'])
  for (const width of [320, 1440])
    test(`${language} a confirmed report source stays linked when directory refresh fails at${width}`, async ({
      page,
    }, info) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.emulateMedia({
        colorScheme: language === 'zh' ? 'light' : 'dark',
      });
      await page.setViewportSize({ width, height: 720 });
      const f = await fixture(page);
      let directoryReads = 0;
      let overviewFails = true;
      await page.route('**/api/sources', (route) => {
        if (route.request().method() === 'GET' && f.sources.length) {
          directoryReads++;
          return route.fulfill({
            status: 503,
            json: { error: 'SOURCE_DIRECTORY_UNAVAILABLE' },
          });
        }
        return route.fallback();
      });
      await page.route('**/api/{overview,sources/catalog}*', (route) =>
        f.sources.length && overviewFails
          ? route.fulfill({
              status: 503,
              json: { error: 'OVERVIEW_UNAVAILABLE' },
            })
          : route.fallback(),
      );
      const root = await workspace(page);
      await root
        .getByRole('button', { name: existing.name, exact: true })
        .click();
      await root
        .getByRole('button', {
          name: language === 'zh' ? '添加数据源' : 'Add source',
          exact: true,
        })
        .click();
      const dialog = page.locator('.report-source-editor');
      const name = 'Confirmed source';
      await dialog.locator('[name=name]').fill(name);
      await dialog.locator('[type=submit]').click();
      await expect(dialog).toHaveCount(0);
      const linked = root
        .locator('.report-linked-list')
        .getByRole('link', { name, exact: true });
      await expect(linked).toBeVisible();
      await expect(root.locator('[data-source-saved]')).toContainText(name);
      await expect(root.locator('[data-notice]')).toBeEmpty();
      await page.screenshot({
        path: info.outputPath('source-confirmed-directory-unavailable.png'),
      });
      if (language === 'zh')
        await auditAcrossThemes(page, info, 'report-confirmed-source');
      expect(directoryReads).toBe(0);
      expect(
        f.writes.filter(
          (write) => write.path === '/api/sources' && write.method === 'POST',
        ),
      ).toHaveLength(1);
      await linked.click();
      await expect(page).toHaveURL(new RegExp('#sources/' + f.sources[0].id));
      await expect(page.locator('#retry-source-location')).toBeVisible();
      overviewFails = false;
      await page.locator('#retry-source-location').click();
      await expect(page.locator('#source-detail h2')).toHaveText(name);
      await expect(page).toHaveURL(new RegExp('#sources/' + f.sources[0].id));
      await page.goBack();
      await expect(linked).toBeFocused();
      expect(f.writes).toHaveLength(1);
    });

for (const theme of ['light', 'dark'] as const) {
  test(`${theme} a late confirmed source cannot move a newer report endpoint`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    const f = await fixture(page, [
      existing,
      { ...existing, id: replayId, name: 'Newer endpoint' },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/sources', async (route) => {
      if (route.request().method() === 'POST') await gate;
      return route.fallback();
    });
    const root = await workspace(page);
    await root
      .getByRole('button', { name: existing.name, exact: true })
      .click();
    await root.getByRole('button', { name: '添加数据源', exact: true }).click();
    const dialog = page.locator('.report-source-editor');
    await dialog.locator('[name=name]').fill('Source for original endpoint');
    await dialog.locator('[type=submit]').click();
    await expect(dialog.locator('[type=submit]')).toBeDisabled();
    await page.goto('/#settings/reports?endpoint=' + replayId);
    release();
    await expect(dialog).toHaveCount(0);
    await expect(
      root.getByRole('heading', { name: 'Newer endpoint', exact: true }),
    ).toBeVisible();
    await expect(root.locator('[data-notice]')).toBeEmpty();
    await expect(root.locator('[data-source-saved]')).toBeHidden();
    await expect(page).toHaveURL(new RegExp('endpoint=' + replayId + '$'));
    await root
      .getByRole('button', { name: '全部上报入口', exact: true })
      .click();
    await root
      .getByRole('button', { name: existing.name, exact: true })
      .click();
    await expect(root.locator('.report-linked-list')).toContainText(
      'Source for original endpoint',
    );
    expect(f.writes).toHaveLength(1);
  });
  test(`${theme} a queued source-dialog close respects newer category focus`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    const f = await fixture(page);
    const root = await workspace(page);
    await root
      .getByRole('button', { name: existing.name, exact: true })
      .click();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/report-endpoints', async (route) => {
      await gate;
      return route.fulfill({ json: { items: [existing] } });
    });
    await root.getByRole('button', { name: '添加数据源', exact: true }).click();
    await expect(page.locator('.report-source-editor')).toBeVisible();
    await page.evaluate(() => {
      document
        .querySelector<HTMLDialogElement>('.report-source-editor')!
        .close();
      document.querySelector<HTMLElement>('#settings-tab-reports')!.focus();
    });
    await expect(page.locator('.report-source-editor')).toHaveCount(0);
    await expect(page.locator('#settings-tab-reports')).toBeFocused();
    release();
    expect(f.writes).toHaveLength(0);
  });
}

for (const language of ['zh', 'en'])
  test(`${language} data center confirms the saved report source before a failed overview refresh`, async ({
    page,
  }) => {
    await page.addInitScript(
      (lang) => localStorage.setItem('ui_language', lang),
      language,
    );
    await page.setViewportSize({
      width: language === 'zh' ? 320 : 1440,
      height: 720,
    });
    const f = await fixture(page);
    await page.route('**/api/{overview,sources/catalog}*', (route) =>
      f.sources.length
        ? route.fulfill({
            status: 503,
            json: { error: 'OVERVIEW_UNAVAILABLE' },
          })
        : route.fallback(),
    );
    await page.goto('/#sources');
    await page.locator('#add-report-source').click();
    const dialog = page.locator('.report-source-editor');
    await dialog.locator('[name=name]').fill('Confirmed data center source');
    await dialog.locator('[type=submit]').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('#toast')).toContainText(
      language === 'zh'
        ? '数据源「Confirmed data center source」已保存。'
        : 'Source “Confirmed data center source” is saved.',
    );
    expect(
      f.writes.filter(
        (write) => write.path === '/api/sources' && write.method === 'POST',
      ),
    ).toHaveLength(1);
  });

for (const theme of ['light', 'dark'] as const)
  for (const mode of ['async', 'dynamic'])
    test(`${theme} ${mode} parser code edits preserve the sample and reject obsolete test outcomes`, async ({
      page,
    }, info) => {
      const language = theme === 'light' ? 'zh' : 'en';
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({
        width: theme === 'light' ? 320 : 1440,
        height: 720,
      });
      await fixture(page, [{ ...existing, mode }]);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const bodies: Record<string, unknown>[] = [];
      await page.route(
        '**/api/report-endpoints/' + id + '/sample?input=request',
        async (route) => {
          bodies.push(route.request().postDataJSON());
          if (bodies.length === 1) {
            await gate;
            return route.fulfill({
              json: { items: [{ content: 'Obsolete parser result' }] },
            });
          }
          if (bodies.length === 3)
            return route.fulfill({
              status: 400,
              json: { error: 'PARSER_SAMPLE_REJECTED' },
            });
          return route.fulfill({
            json: { items: [{ content: 'Current parser result' }] },
          });
        },
      );
      const root = await workspace(page);
      await root
        .getByRole('button', { name: existing.name, exact: true })
        .click();
      await root.locator('[data-tab=test]').click();
      const sample = root.locator('[name=sample]');
      const draft = '{"content":"Keep my request"}';
      await sample.fill(draft);
      await sample.evaluate((el) =>
        el.setAttribute('data-user-draft', 'retained'),
      );
      await root
        .locator('[data-sample-header="ce-type"]')
        .fill('fixture.created');
      const form = root.locator('.report-test-form');
      await form.locator('[type=submit]').click();
      await expect(sample).toBeDisabled();
      const aborted = page.waitForEvent('requestfailed', {
        predicate: (request) => request.url().includes('/sample?input=request'),
      });
      const editCode = async (value: string) => {
        await root.locator('[data-edit]').click();
        const editor = page.locator('.report-endpoint-editor');
        await editor
          .locator('.report-advanced')
          .filter({ has: page.locator('[name=code]') })
          .locator('summary')
          .click();
        await editor.locator('[name=code]').fill(value);
        await editor.locator('[type=submit]').click();
        await expect(editor).toHaveCount(0);
      };
      await editCode('export default () => [{ content: "new" }];');
      await expect(sample).toHaveValue(draft);
      await aborted;
      await expect(sample).toHaveAttribute('data-user-draft', 'retained');
      await expect(sample).toBeEnabled();
      await expect(root.locator('[data-sample-status]')).toContainText(
        language === 'zh' ? '样例已保留' : 'sample is retained',
      );
      await expect(form.locator('[data-test-error]')).toBeEmpty();
      await expect(root.locator('.report-test-result')).toBeHidden();
      await form.locator('[type=submit]').click();
      await expect(root.locator('.report-test-result')).toContainText(
        'Current parser result',
      );
      release();
      await expect(root.locator('.report-test-result')).not.toContainText(
        'Obsolete parser result',
      );
      expect(bodies[1]).toMatchObject({
        rawText: draft,
        contentType: 'application/json',
        headers: { 'ce-type': 'fixture.created' },
      });
      await editCode('export default () => [];');
      await expect(sample).toHaveValue(draft);
      await expect(root.locator('.report-test-result')).toBeHidden();
      await form.locator('[type=submit]').click();
      await expect(form.locator('[data-test-error]')).toHaveText(
        'PARSER_SAMPLE_REJECTED',
      );
      await editCode('export default () => [{ content: "retry" }];');
      await expect(sample).toHaveValue(draft);
      await expect(form.locator('[data-test-error]')).toBeEmpty();
      await page.screenshot({
        path: info.outputPath('parser-changed-sample-retained.png'),
      });
      if (theme === 'light' && mode === 'async')
        await auditAcrossThemes(page, info, 'report-parser-changed-draft');
      expect(bodies).toHaveLength(3);
    });

for (const theme of ['light', 'dark'] as const)
  test(`${theme} parser mode and header changes retain common and inactive sample inputs`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    await fixture(page, [{ ...existing, mode: 'dynamic' }]);
    const bodies: Record<string, unknown>[] = [];
    await page.route(
      '**/api/report-endpoints/' + id + '/sample?input=request',
      (route) => {
        bodies.push(route.request().postDataJSON());
        return route.fulfill({ json: { items: [] } });
      },
    );
    const root = await workspace(page);
    await root
      .getByRole('button', { name: existing.name, exact: true })
      .click();
    await root.locator('[data-tab=test]').click();
    await root.locator('[name=sample]').fill('a2VlcCBteSBkcmFmdA==');
    await root.locator('[name=contentType]').fill('application/octet-stream');
    await root.locator('[name=method]').fill('PUT');
    await root.locator('[name=queryString]').fill('version=retained');
    await root.locator('[name=contentEncoding]').fill('gzip');
    await root.locator('[name=binary]').check();
    await root
      .locator('[data-sample-header="ce-type"]')
      .fill('fixture.created');
    const change = async (mode: string, headers: string) => {
      await root.locator('[data-edit]').click();
      const editor = page.locator('.report-endpoint-editor');
      await editor
        .locator('.report-advanced')
        .filter({ has: page.locator('[name=code]') })
        .locator('summary')
        .click();
      await editor.locator('[name=mode]').selectOption(mode);
      await editor.locator('[name=parserHeaders]').fill(headers);
      await editor.locator('[type=submit]').click();
      await expect(editor).toHaveCount(0);
    };
    await change('async', 'x-new');
    await expect(root.locator('[name=sample]')).toHaveValue(
      'a2VlcCBteSBkcmFmdA==',
    );
    await expect(root.locator('[name=contentType]')).toHaveValue(
      'application/octet-stream',
    );
    await expect(root.locator('[name=method]')).toHaveCount(0);
    await root
      .locator('[data-sample-header="x-new"]')
      .fill('another retained header');
    await root.locator('.report-test-form [type=submit]').click();
    await expect(root.locator('.report-test-result')).toBeVisible();
    expect(bodies[0]).toEqual({
      rawText: 'a2VlcCBteSBkcmFmdA==',
      contentType: 'application/octet-stream',
      headers: { 'x-new': 'another retained header' },
    });
    await change('dynamic', 'ce-type, x-new');
    await expect(root.locator('[name=sample]')).toHaveValue(
      'a2VlcCBteSBkcmFmdA==',
    );
    await expect(root.locator('[name=method]')).toHaveValue('PUT');
    await expect(root.locator('[name=queryString]')).toHaveValue(
      'version=retained',
    );
    await expect(root.locator('[name=contentEncoding]')).toHaveValue('gzip');
    await expect(root.locator('[name=binary]')).toBeChecked();
    await expect(root.locator('[data-sample-header="ce-type"]')).toHaveValue(
      'fixture.created',
    );
    await expect(root.locator('[data-sample-header="x-new"]')).toHaveValue(
      'another retained header',
    );
    await root.locator('.report-test-form [type=submit]').click();
    await expect(root.locator('.report-test-result')).toBeVisible();
    expect(bodies[1]).toEqual({
      bodyBase64: 'a2VlcCBteSBkcmFmdA==',
      contentType: 'application/octet-stream',
      method: 'PUT',
      queryString: 'version=retained',
      contentEncoding: 'gzip',
      headers: {
        'ce-type': 'fixture.created',
        'x-new': 'another retained header',
      },
    });
  });

async function expectReadableReportTabs(page: Page) {
  const nav = page.locator('.report-tabs');
  expect(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(
    true,
  );
  expect(
    await nav.locator('[role=tab]').evaluateAll((tabs) =>
      tabs.every((tab) => {
        const r = tab.getBoundingClientRect();
        const outer = tab.parentElement!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(tab);
        return (
          r.height >= 44 &&
          r.left >= outer.left - 1 &&
          r.right <= outer.right + 1 &&
          [...range.getClientRects()].every(
            (text) =>
              text.left >= r.left - 1 &&
              text.right <= r.right + 1 &&
              text.top >= r.top - 1 &&
              text.bottom <= r.bottom + 1,
          )
        );
      }),
    ),
  ).toBe(true);
}
for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    for (const width of [320, 390, 650, 1440, 3840])
      test(`${language} ${theme} report sections stay readable without horizontal navigation at${width}`, async ({
        page,
      }, info) => {
        await page.addInitScript(
          (lang) => localStorage.setItem('ui_language', lang),
          language,
        );
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 720 });
        await fixture(page);
        await page.goto('/#settings/reports?endpoint=' + id + '&tab=test');
        const tabs = page.locator('.report-tabs [role=tab]');
        await expect(tabs).toHaveCount(3);
        await expectReadableReportTabs(page);
        await tabs.nth(2).focus();
        await expectZoomControl(tabs.nth(2));
        await tabs.nth(2).press('Home');
        await expect(tabs.nth(0)).toBeFocused();
        await expectZoomControl(tabs.nth(0));
        await tabs.nth(0).press('End');
        await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
        await expectZoomControl(tabs.nth(2));
        await page.screenshot({ path: info.outputPath('report-sections.png') });
      });

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(
      `${language} ${theme} native report section navigation`,
      () => {
        zoomTest.use({ colorScheme: theme });
        zoomTest(
          'all report sections remain readable and keyboard reachable at native zoom',
          async ({ page, zoom }, info) => {
            await page.addInitScript(
              (lang) => localStorage.setItem('ui_language', lang),
              language,
            );
            await fixture(page);
            await page.goto('/#settings/reports?endpoint=' + id + '&tab=test');
            const tabs = page.locator('.report-tabs [role=tab]');
            await expect(tabs).toHaveCount(3);
            for (const factor of [2, 4]) {
              expect(await zoom(factor)).toBeCloseTo(factor, 6);
              await expectReadableReportTabs(page);
              await tabs.nth(2).focus();
              await expectZoomControl(tabs.nth(2));
              await tabs.nth(2).press('Home');
              await expectZoomControl(tabs.nth(0));
              await tabs.nth(0).press('End');
              await expectZoomControl(tabs.nth(2));
              await nativeZoomScreenshot(
                page,
                info.outputPath('report-sections-zoom-' + factor + '.png'),
              );
            }
          },
        );
      },
    );

for (const theme of ['light', 'dark'] as const)
  test(`${theme} route-owned source navigation restores its retained report link without a click handler`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    const f = await fixture(page);
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    f.sources.push(savedSource());
    const root = await workspace(page);
    await root
      .getByRole('button', { name: existing.name, exact: true })
      .click();
    const link = root.getByRole('link', {
      name: savedSource().name,
      exact: true,
    });
    await expect(link).toBeVisible();
    await page.goto('/#sources/' + savedSource().id);
    await expect(page.locator('#source-detail h2')).toHaveText(
      savedSource().name,
    );
    await expect(page.locator('#source-detail h2')).toBeFocused();
    await page.goBack();
    await expect(link).toBeFocused();
    await page.goto('/#sources/' + savedSource().id);
    await expect(page.locator('#source-detail h2')).toBeFocused();
    await page.evaluate(() => {
      history.back();
      document.querySelector<HTMLElement>('#nav-chat')!.focus();
    });
    await expect(page).toHaveURL(new RegExp('endpoint=' + id + '$'));
    await expect(page.locator('#nav-chat')).toBeFocused();
    expect(f.writes).toHaveLength(0);
    expect(pageErrors).toEqual([]);
  });
