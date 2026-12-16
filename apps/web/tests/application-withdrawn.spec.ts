import { test, expect, type Page } from '@playwright/test';

const workflow = {
  kind: 'workflow',
  id: 'task-id',
  title: '报价查询',
  version: '1.0.0',
};
const bundle = {
  kind: 'bundle',
  id: 'stock',
  title: '库存登记',
  version: '1.1.0',
};
async function fixture(page: Page, conflict = false) {
  const requests: { path: string; data: unknown }[] = [];
  let restored = false;
  await page.route('**/api/**', (route) => {
    const req = route.request();
    const { pathname: path, searchParams: query } = new URL(req.url());
    const json = (value: unknown) => route.fulfill({ json: value });
    if (path === '/api/applications')
      return json({ revision: 1, items: [], workspace: [] });
    if (path === '/api/services/withdrawn') {
      expect(query.get('limit')).toBe('20');
      if (restored) return json({ items: [], nextOffset: null });
      return json(
        query.get('offset') === '0'
          ? { items: [workflow], nextOffset: 1 }
          : { items: [bundle], nextOffset: null },
      );
    }
    if (path === '/api/services/releases')
      return route.fulfill({ status: 404, json: { error: 'NOT_FOUND' } });
    if (path === '/api/services' && restored)
      return json({
        items: [
          {
            name: 'biz_quote',
            title: '报价查询',
            release: 'task-id:2',
            paused: true,
          },
        ],
        nextOffset: null,
      });
    if (req.method() === 'POST') {
      const data = req.postDataJSON();
      requests.push({ path, data });
      if (path.endsWith('/withdrawn/preview')) {
        return json({
          ...(data.kind === 'bundle' ? bundle : workflow),
          name: data.id,
          review: 'f'.repeat(64),
          restoring: true,
          grants: [
            {
              tools: ['http_request'],
              tables: [],
              mcp: [],
              httpAuthConnectionIds: ['existing'],
              browserSourceIds: [],
            },
          ],
          restoredWorkflows: [
            {
              name: '本机定制',
              onCollection: { sourceIds: [] },
              resourceBindings: { http: { old: 'existing' } },
            },
          ],
        });
      }
      if (path.endsWith('/withdrawn/restore')) {
        if (conflict)
          return route.fulfill({
            status: 409,
            json: { error: 'TASK_REVISION_CONFLICT' },
          });
        restored = true;
        return json({ paused: true });
      }
    }
    return json({ items: [], sources: [], language: 'zh', nextOffset: null });
  });
  await page.goto('/#applications');
  return {
    panel: page.locator('#application-manager .application-files'),
    requests,
  };
}
test('restoring a withdrawn workflow needs no original file and keeps the application paused', async ({
  page,
}) => {
  const { panel, requests } = await fixture(page);
  await expect(panel.getByRole('heading', { name: '已撤下' })).toBeVisible();
  expect(requests).toEqual([]);
  await panel.getByRole('button', { name: '核对恢复 · 报价查询' }).click();
  const submit = panel.getByRole('button', { name: '恢复本机应用并保持暂停' });
  await expect(submit).toBeVisible();
  await expect(panel.locator('select')).toHaveCount(0);
  await expect(panel).toContainText('含外部连接');
  await expect(panel).toContainText('订阅所有来源');
  await expect(panel.locator('pre')).toContainText('本机定制');
  const ref = { kind: workflow.kind, id: workflow.id };
  expect(requests).toEqual([
    { path: '/api/services/withdrawn/preview', data: ref },
  ]);
  await submit.click();
  await expect(panel.getByRole('status')).toContainText('已恢复，保持暂停');
  await expect(
    page.locator('#application-manager').getByText('已暂停', { exact: true }),
  ).toBeVisible();
  await expect(panel.getByRole('heading', { name: '已撤下' })).toHaveCount(0);
  expect(requests[1]).toEqual({
    path: '/api/services/withdrawn/restore',
    data: { ...ref, review: 'f'.repeat(64) },
  });
  expect(requests).toHaveLength(2);
});
test('a withdrawn bundle remains available for review after a stale restoration attempt', async ({
  page,
}) => {
  const { panel, requests } = await fixture(page, true);
  await panel.getByRole('button', { name: '更多已撤下应用' }).click();
  await panel.getByRole('button', { name: '核对恢复 · 库存登记' }).click();
  const submit = panel.getByRole('button', { name: '恢复本机应用并保持暂停' });
  await submit.click();
  await expect(panel.getByRole('status')).toContainText('未覆盖');
  await expect(submit).toHaveCount(0);
  expect(requests[1]).toEqual({
    path: '/api/services/withdrawn/restore',
    data: { kind: 'bundle', id: 'stock', review: 'f'.repeat(64) },
  });
  await panel.getByRole('button', { name: '更多已撤下应用' }).click();
  await expect(
    panel.getByRole('button', { name: '核对恢复 · 库存登记' }),
  ).toBeVisible();
});
