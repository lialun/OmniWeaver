import { expect, test, type Page } from '@playwright/test';

const file = { kind: 'workflow', id: 'biz_estimate', digest: 'a'.repeat(64) };
const group = { kind: 'bundle', id: 'stock', digest: 'b'.repeat(64) };
const first = {
  ...file,
  title: '试算',
  version: '1.0.0',
  installedVersion: null,
  status: 'new',
};
const second = {
  ...group,
  title: '库存',
  version: '2.0.0',
  installedVersion: '1.0.0',
  status: 'update',
};
const remote = '11111111-1111-4111-8111-111111111111',
  local = '22222222-2222-4222-8222-222222222222';
const workflow = {
  name: '试算',
  service: { name: file.id, version: first.version },
  nodes: [],
};
const payload = { format: 'omniweaver.workflow/1', definition: workflow };
const bundle = {
  format: 'omniweaver.bundle/1',
  key: group.id,
  title: second.title,
  version: second.version,
  workflows: [{ ...workflow, nodes: [{ httpAuthConnectionIds: [remote] }] }],
};
async function fixture(
  page: Page,
  options: {
    missing?: boolean;
    conflict?: boolean;
    restoring?: boolean;
    delay?: Promise<void>;
    stale?: boolean;
    customized?: boolean;
  } = {},
) {
  const writes: { path: string; data: any }[] = [];
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const { pathname: path, searchParams: q } = new URL(req.url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === '/api/applications')
      return json({ revision: 1, items: [], workspace: [] });
    if (path === '/api/auth/connections')
      return json({
        items: [{ id: local, label: '本机账号', configured: true }],
      });
    if (path === '/api/services/releases') {
      if (options.missing)
        return route.fulfill({ status: 404, json: { error: 'NOT_FOUND' } });
      if (options.conflict)
        return json({
          items: [{ ...first, status: 'conflict' }],
          nextOffset: null,
        });
      if (q.has('digest')) {
        if (q.get('kind') === 'bundle') {
          expect(Object.fromEntries(q)).toEqual(group);
          return json(bundle);
        }
        expect(Object.fromEntries(q)).toEqual(file);
        await options.delay;
        return json(payload);
      }
      return json(
        q.get('offset') === '1'
          ? { items: [second], nextOffset: null }
          : { items: [first], nextOffset: 1 },
      );
    }
    if (path.startsWith('/api/services/') && req.method() === 'POST') {
      const data = req.postDataJSON();
      writes.push({ path, data });
      if (path.endsWith('/preview')) {
        const updating = path.includes('/bundles/');
        return json({
          title: updating ? '库存' : '试算',
          name: updating ? 'stock' : 'biz_estimate',
          version: updating ? '2.0.0' : '1.0.0',
          review: 'c'.repeat(64),
          grants: [],
          ...(options.restoring
            ? { restoring: true, restoredWorkflows: [{ name: '本地库存定制' }] }
            : updating || options.customized
              ? {
                  update: {
                    expectedRelease: 'old',
                    customized: !!options.customized,
                    scopeChanged: false,
                  },
                }
              : {}),
        });
      }
      if (path.endsWith('/draft')) return json({ id: local });
      if (options.stale)
        return route.fulfill({
          status: 409,
          json: { error: 'APPLICATION_CONFLICT' },
        });
      return json({ paused: true });
    }
    return json({ items: [], sources: [], language: 'zh' });
  });
  await page.goto('/#applications');
  return {
    panel: page.locator('#application-manager .application-files'),
    writes,
  };
}

test('published workflow is inert until reviewed and confirmed, with its digest checked on both requests', async ({
  page,
}) => {
  const { panel, writes } = await fixture(page);
  const review = panel.getByRole('button', { name: '核对应用包 · 试算' });
  await expect(review).toBeVisible();
  expect(writes).toEqual([]);
  await review.click();
  const install = panel.getByRole('button', { name: '安装并保持暂停' });
  await expect(install).toBeVisible();
  expect(writes).toEqual([
    {
      path: '/api/services/package/preview',
      data: { package: payload, releaseFile: file },
    },
  ]);
  await install.click();
  await expect(panel.getByRole('status')).toContainText('已安装');
  expect(writes[1]).toEqual({
    path: '/api/services/package/install',
    data: { package: payload, releaseFile: file, review: 'c'.repeat(64) },
  });
});
test('published bundles preserve their digest after local binding, refuse stale upgrades and support paging', async ({
  page,
}) => {
  const { panel, writes } = await fixture(page, { stale: true });
  await panel.getByRole('button', { name: '更多发布包' }).click();
  await panel.getByRole('button', { name: '核对应用包 · 库存' }).click();
  await panel.locator('select').selectOption(local);
  await panel.getByRole('button', { name: '核对连接和应用包' }).click();
  await panel.getByRole('button', { name: '更新并保留启停状态' }).click();
  await expect(panel.getByRole('status')).toContainText('重新核对');
  expect(writes.map((entry) => entry.path)).toEqual([
    '/api/services/bundles/preview',
    '/api/services/bundles/install',
  ]);
  for (const { data } of writes) {
    expect(data.releaseFile).toEqual(group);
    expect(data.package.workflows[0].nodes[0].httpAuthConnectionIds).toEqual([
      local,
    ]);
    expect(data.package.workflows[0].resourceBindings).toEqual({
      http: { [remote]: local },
    });
  }
  expect(writes[1].data.expectedRelease).toBe('old');
  await expect(
    panel.getByRole('button', { name: '更新并保留启停状态' }),
  ).toHaveCount(0);
});
test('a late release read cannot replace a newer local preview', async ({
  page,
}) => {
  const delayed = Promise.withResolvers<void>();
  const { panel, writes } = await fixture(page, { delay: delayed.promise });
  const pending = page.waitForRequest((req) => req.url().includes('digest='));
  await panel.getByRole('button', { name: '核对应用包 · 试算' }).click();
  await pending;
  await panel.locator('input[type=file]').setInputFiles({
    name: 'local.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(payload)),
  });
  await expect(
    panel.getByRole('button', { name: '安装并保持暂停' }),
  ).toBeVisible();
  const finished = page.waitForResponse((res) => res.url().includes('digest='));
  delayed.resolve();
  await (await finished).finished();
  await panel.getByRole('button', { name: '安装并保持暂停' }).click();
  await expect(panel.getByRole('status')).toContainText('已安装');
  expect(writes).toHaveLength(2);
  for (const { data } of writes) expect(data.releaseFile).toBeUndefined();
});
test('an unavailable release catalog leaves local file imports available', async ({
  page,
}) => {
  const { panel } = await fixture(page, { missing: true });
  await expect(panel.locator('input[type=file]')).toBeVisible();
  await expect(panel.getByText('管理员发布的应用包')).toHaveCount(0);
});

test('published workflow is inert when a customized upgrade goes to a reviewed AI draft', async ({
  page,
}) => {
  const { panel, writes } = await fixture(page, { customized: true });
  await panel.getByRole('button', { name: '核对应用包 · 试算' }).click();
  await expect(
    panel.getByRole('button', { name: '更新并保留启停状态' }),
  ).toHaveCount(0);
  page.once('dialog', (dialog) => dialog.accept());
  await panel.getByRole('button', { name: '用 AI 核对合并' }).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]).toEqual({
    path: '/api/services/package/draft',
    data: { package: payload, releaseFile: file, review: 'c'.repeat(64) },
  });
});

test('a matching local name without the release baseline cannot be overwritten', async ({
  page,
}) => {
  const { panel, writes } = await fixture(page, { conflict: true });
  await expect(panel).toContainText('已有同名服务，请先核对归属');
  await expect(
    panel.getByRole('button', { name: '核对应用包 · 试算' }),
  ).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('reinstall review shows the retained local workflows before restoration', async ({
  page,
}) => {
  const { panel, writes } = await fixture(page, { restoring: true });
  await panel.getByRole('button', { name: '更多发布包' }).click();
  await panel.getByRole('button', { name: '核对应用包 · 库存' }).click();
  await panel.locator('select').selectOption(local);
  await panel.getByRole('button', { name: '核对连接和应用包' }).click();
  await expect(panel).toContainText('自动调度关闭');
  await panel.getByText('检查完整定义').click();
  await expect(panel.locator('pre')).toContainText('本地库存定制');
  expect(writes.length).toBe(1);
  await panel.getByRole('button', { name: '恢复本机应用并保持暂停' }).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1].data.releaseFile).toEqual(group);
});
