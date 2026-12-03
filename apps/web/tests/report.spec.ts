import { auditAcrossThemes } from './accessibility-check';
import { test, expect, type Page } from '@playwright/test';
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
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let json: unknown = { items: [] };
    if (path === '/api/overview')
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
  await expect(dialog.locator('[data-error]')).toHaveText(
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
  await expect(editor.getByRole('alert')).toContainText('REPORT_SAVE_FAILED');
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
  expect(f.writes[1].body).toEqual({ enabled: false });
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
  await expect(editor.getByRole('alert')).toHaveText('REPORT_SAVE_FAILED');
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
      await editor.locator('details > summary').click();
      let previous = editor.getByLabel('入口名称', { exact: true });
      await previous.click();
      for (const next of [
        editor.getByLabel('描述', { exact: true }),
        editor.locator('details > summary'),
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
