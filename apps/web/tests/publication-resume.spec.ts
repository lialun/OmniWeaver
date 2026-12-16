import { test, expect } from '@playwright/test';
test('a missing dependency explains why resume is unavailable and reactivation restores the original action', async ({
  page,
}) => {
  let enabled = false,
    paused = true;
  const writes: unknown[] = [];
  await page.route('**/api/**', (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (data: unknown) => route.fulfill({ json: data });
    if (path === '/api/applications') {
      if (req.method() === 'POST') enabled = true;
      return json({
        revision: enabled ? 2 : 1,
        items: [
          {
            id: 'accounts',
            title: '外部账号与连接',
            state: enabled ? 'enabled' : 'disabled',
            views: [],
            requires: [],
          },
        ],
      });
    }
    if (path === '/api/services') {
      if (req.method() === 'POST') {
        writes.push(req.postDataJSON());
        paused = false;
        return json({});
      }
      return json({
        items: [
          {
            name: 'biz_sales',
            title: '销售查询',
            release: 'sales:1',
            taskId: 'sales',
            paused,
            unavailableDependencies: enabled ? undefined : ['accounts'],
          },
        ],
        nextOffset: null,
      });
    }
    return json({ items: [], sources: [], language: 'zh' });
  });
  await page.goto('/#applications');
  const row = page.getByRole('region', { name: '销售查询' });
  const resume = row.getByRole('button', { name: '恢复', exact: true });
  await expect(resume).toBeDisabled();
  await expect(row.getByRole('button', { name: '导出' })).toBeEnabled();
  await row.getByRole('button', { name: '查看外部账号与连接' }).click();
  const app = page.getByRole('region', { name: '外部账号与连接' });
  await expect(app).toBeFocused();
  await app.getByRole('button', { name: '启用', exact: true }).click();
  await expect(resume).toBeEnabled();
  expect(writes).toEqual([]);
  await resume.click();
  await expect(row).toContainText('已发布');
  expect(writes).toEqual([
    { name: 'biz_sales', action: 'resume', release: 'sales:1' },
  ]);
});
