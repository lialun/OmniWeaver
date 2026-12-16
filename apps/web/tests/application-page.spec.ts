import { expect, test, type Page } from '@playwright/test';
import { openNavigation } from './navigation';
const name = 'biz_sales',
  release = '11111111-1111-4111-8111-111111111111:1';
const title = '门店销售看板';
const item = {
  name,
  title,
  release,
  target: 'workspace',
  taskId: release.split(':')[0],
  description: '输入销售记录',
  inputSchema: {
    type: 'object',
    properties: { units: { title: '件数', type: 'integer' } },
    required: ['units'],
  },
  page: {
    html: `<button data-topic-service="biz_sales">登记销售</button>
    <button data-topic-service="biz_other">别的应用</button>
    <a href="/#settings">链接</a>
    <button data-workspace-open="sources">来源目录</button>
    <section data-workspace-list="sources"><template><p data-field="name"></p></template></section>
    <section data-topic-view="sales">
      <input data-topic-search aria-label="查找">
      <select data-topic-filter="store"><option value="">全部</option><option>东店</option></select>
      <select data-topic-filter="scope"><option>被禁止</option></select>
      <select data-topic-sort><option value="">默认</option><option value="units:desc">件数降序</option></select>
      <button data-topic-refresh>刷新</button>
      <button data-topic-next>下一页</button>
      <template><p data-field="store"></p><b data-field="units"></b><p data-field="private"></p></template>
    </section>`,
    css: 'body{padding:12px}',
    views: [
      {
        id: 'sales',
        tableId: 'secret_table',
        fields: ['store', 'units', 'scope'],
        where: { scope: 'fixed' },
      },
    ],
  },
};
const sibling = {
  name: 'biz_count',
  release: '22222222-2222-4222-8222-222222222222:2',
};
async function setup(page: Page, stale = false, linked = false) {
  const views: Record<string, unknown>[] = [];
  const runs: Record<string, unknown>[] = [];
  const unexpected: string[] = [];
  const state = {
    withdrawn: false,
    conflict: false,
    siblingRelease: sibling.release,
    unavailable: false,
  };
  await page.route('**/api/**', (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === '/api/applications')
      return json({
        revision: 1,
        items: [],
        workspace: state.withdrawn
          ? []
          : [{ name, release, title, hasPage: true }],
      });
    if (path === '/api/services/' + sibling.name) {
      if (req.method() === 'GET') {
        if (state.unavailable)
          return route.fulfill({
            status: 404,
            json: { error: 'TASK_SERVICE_NOT_FOUND' },
          });
        return json({
          item: {
            ...item,
            ...sibling,
            title: '统计销售',
            release: state.siblingRelease,
            taskId: sibling.release.split(':')[0],
          },
          pageActions: [{ name: 'biz_other', release }],
        });
      }
      runs.push(req.postDataJSON());
      return json({ status: 'succeeded', output: '统计完成', itemFailures: 0 });
    }
    if (path === '/api/services/' + name) {
      if (linked && req.method() === 'GET')
        return json({
          item: {
            ...item,
            page: {
              ...item.page,
              html:
                item.page.html +
                '<button data-topic-service="biz_count">统计销售</button><button data-topic-service="biz_unpinned">无版本</button><button data-topic-service="tasks_delete">删除</button>',
              actions: [{ name: 'biz_other', release }],
            },
          },
          pageActions: [
            sibling,
            { name: 'biz_unpinned', release: '' },
            { name: 'tasks_delete', release },
            { name, release: 'override' },
          ],
        });

      if (req.method() === 'GET')
        return json({
          item: stale ? { ...item, release: release + '2' } : item,
        });
      runs.push(req.postDataJSON());
      return json({ status: 'succeeded', output: '登记完成', itemFailures: 0 });
    }
    if (path === '/api/services/' + name + '/views/sales') {
      expect(req.method()).toBe('POST');
      const body = req.postDataJSON();
      views.push(body);
      if (state.conflict)
        return route.fulfill({
          status: 409,
          json: { error: 'TASK_REVISION_CONFLICT' },
        });
      return json({
        items: [
          {
            value: {
              store: body.offset ? '西店' : '东店',
              units: 0,
              private: '隐藏内容',
            },
          },
        ],
        nextOffset: body.offset ? null : 20,
      });
    }
    if (
      path.startsWith('/api/tables/') ||
      path.startsWith('/api/topics/directory') ||
      path.includes('biz_other')
    )
      unexpected.push(path);
    return json({ items: [], sources: [], language: 'zh' });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: title }).click();
  const dialog = page.locator('dialog.application-page');
  const frame = dialog.frameLocator('iframe');
  return { dialog, frame, state, views, runs, unexpected };
}
for (const width of [390, 1280])
  test(
    'standalone application binds a pinned table view and a single host action ' +
      width,
    async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const { dialog, frame, views, runs, unexpected } = await setup(page);
      await expect(frame.locator('b')).toHaveText('0');
      expect(views).toEqual([{ release, limit: 20, offset: 0 }]);
      await expect(frame.locator('body')).not.toContainText('隐藏内容');
      await expect(frame.locator('a')).not.toHaveAttribute('href', /.+/);
      await expect(frame.getByText('来源目录')).toBeDisabled();
      await expect(frame.locator('[data-workspace-list]')).toHaveCount(0);
      await expect(frame.locator('[data-topic-filter="scope"]')).toBeDisabled();
      await frame.getByText('下一页').click();
      await expect(frame.locator('p[data-field=store]')).toHaveText('西店');
      await frame.locator('[data-topic-filter=store]').selectOption('东店');
      await frame.locator('[data-topic-sort]').selectOption('units:desc');
      await frame.getByLabel('查找').fill('一店');
      await expect
        .poll(() => views.at(-1))
        .toEqual({
          release,
          limit: 20,
          offset: 0,
          query: '一店',
          where: { store: '东店' },
          orderBy: { field: 'units', direction: 'desc' },
        });
      await expect(frame.getByText('别的应用')).toBeDisabled();
      await expect(page.locator('dialog.topic-service')).toHaveCount(0);
      await frame.getByText('登记销售').click();
      const form = page.locator('dialog.topic-service');
      await form.getByLabel('件数').fill('9');
      expect(runs).toHaveLength(0);
      await form.getByText('确认执行').click();
      await expect(form).toContainText('登记完成');
      expect(runs).toMatchObject([{ release, input: { units: 9 } }]);
      await form.getByText('关闭').click();
      await dialog.getByRole('button', { name: '关闭' }).click();
      await expect(dialog).toHaveCount(0);
      expect(unexpected).toEqual([]);
    },
  );
test('stale application details cannot query a view', async ({ page }) => {
  const { dialog, views } = await setup(page, true);
  await expect(dialog).toContainText('此应用已更改或暂停');
  await expect(dialog.locator('iframe')).toHaveCount(0);
  expect(views).toEqual([]);
});
test('withdrawal closes the frame and any open action on a live catalog refresh', async ({
  page,
}) => {
  const { frame, state, dialog } = await setup(page);
  await frame.getByText('登记销售').click();
  await expect(page.locator('dialog.topic-service')).toBeVisible();
  state.withdrawn = true;
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange')),
  );
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('dialog.topic-service')).toHaveCount(0);
});
test('a rejected view revision clears visible rows and removes stale query controls', async ({
  page,
}) => {
  const { frame, state, dialog } = await setup(page);
  await expect(frame.locator('b')).toHaveText('0');
  state.conflict = true;
  await frame.getByText('刷新').click();
  await expect(dialog).toContainText('此应用已更改或暂停');
  await expect(dialog.locator('iframe')).toHaveCount(0);
});

test('bundle page accepts only server-approved sibling releases and never opens another page', async ({
  page,
}) => {
  const { frame, runs, unexpected } = await setup(page, false, true);
  await expect(frame.getByText('别的应用')).toBeDisabled();
  await expect(frame.getByText('无版本')).toBeDisabled();
  await expect(frame.getByText('删除')).toBeDisabled();
  const form = page.locator('dialog.topic-service');
  for (const [text, pin] of [
    ['统计销售', sibling.release],
    ['登记销售', release],
  ]) {
    await frame.getByText(text).click();
    await expect(page.locator('dialog.application-page')).toHaveCount(1);
    await form.getByLabel('件数').fill('3');
    await form.getByText('确认执行').click();
    await expect(form).toContainText('完成');
    expect(runs.at(-1)).toMatchObject({ release: pin, input: { units: 3 } });
    await form.getByText('关闭').click();
  }
  expect(runs).toHaveLength(2);
  expect(unexpected).toEqual([]);
});
test('an open bundle page does not adopt a later or withdrawn sibling operation', async ({
  page,
}) => {
  const { frame, state, runs } = await setup(page, false, true);
  const form = page.locator('dialog.topic-service');
  state.siblingRelease = sibling.release + '1';
  await frame.getByText('统计销售').click();
  await expect(form).toContainText('此操作已更新');
  await expect(form.getByRole('button', { name: '确认执行' })).toHaveCount(0);
  await form.getByText('关闭').click();
  state.unavailable = true;
  await frame.getByText('统计销售').click();
  await expect(form).toContainText('暂时无法读取此操作');
  await expect(form.getByRole('button', { name: '确认执行' })).toHaveCount(0);
  expect(runs).toEqual([]);
});
