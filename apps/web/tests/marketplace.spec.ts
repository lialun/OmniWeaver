import { test, expect } from '@playwright/test';
for (const width of [390, 1280])
  test(
    'marketplace searches, reviews a full plan and commits the exact reviewed target at ' +
      width,
    async ({ page }) => {
      const writes: unknown[] = [];
      const app = {
        name: 'reading-desk',
        title: '阅读工作台',
        description: '<img src=x> 搜索来源',
        state: 'absent',
        version: '1.0.0',
        kinds: ['page'],
        requires: { collection: '1.0.0', topics: '1.0.0' },
        requiredBy: [],
      };
      await page.route('**/api/**', (route) => {
        const req = route.request(),
          path = new URL(req.url()).pathname;
        const reply = (json: unknown) => route.fulfill({ json });
        if (path === '/api/marketplace/search')
          return reply({
            revision: 2,
            total: 1,
            items: [app],
            nextOffset: null,
          });
        if (path === '/api/marketplace/preview')
          return reply({
            name: app.name,
            review: 'abc',
            actions: [
              {
                title: '数据采集',
                name: 'collection',
                action: 'install',
                version: '1.0.0',
              },
              {
                title: '专题',
                name: 'topics',
                action: 'enable',
                version: '1.0.0',
              },
              { ...app, action: 'install' },
            ],
          });
        if (path === '/api/marketplace/install') {
          writes.push(req.postDataJSON());
          return reply({ revision: 3 });
        }
        if (path === '/api/settings') return reply({ language: 'zh' });
        return reply({
          items: [],
          revision: 2 + writes.length,
          workspace: [],
          sources: [],
          serverTime: new Date().toISOString(),
        });
      });
      await page.setViewportSize({ width, height: 850 });
      await page.goto('/#marketplace');
      const market = page.locator('.ow-market');
      await expect(page.locator('#nav-applications')).toHaveAttribute(
        'aria-current',
        'page',
      );
      const chooser = page.waitForEvent('filechooser');
      await market.getByRole('button', { name: '导入商店包' }).click();
      await (
        await chooser
      ).setFiles({
        name: 'reading-desk.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(app)),
      });
      await expect(market.locator('li')).toHaveCount(3);
      await market.getByRole('button', { name: '取消' }).click();
      expect(writes).toEqual([]);
      await market.getByRole('searchbox').fill('工作台');
      await expect(market.getByText('<img src=x> 搜索来源')).toBeVisible();
      await expect(market.locator('img')).toHaveCount(0);
      await market.getByRole('button', { name: '预览安装' }).click();
      await expect(market.locator('li')).toHaveCount(3);
      await expect(market.locator('li').nth(1)).toContainText('重新启用');
      expect(writes).toEqual([]);
      await market.getByRole('button', { name: '取消' }).click();
      expect(writes).toEqual([]);
      await market.getByRole('button', { name: '预览安装' }).click();
      await market.getByRole('button', { name: '确认执行以上计划' }).click();
      await expect.poll(() => writes.length).toBe(1);
      expect(writes[0]).toEqual({ target: { name: app.name }, review: 'abc' });
    },
  );

test('platform owns both application destinations, including old links and quick find', async ({
  page,
}) => {
  await page.route('**/api/**', (route) =>
    route.fulfill({
      json: {
        items: [],
        sources: [],
        language: 'zh',
        revision: 1,
        workspace: [],
        serverTime: new Date().toISOString(),
        nextOffset: null,
        total: 0,
      },
    }),
  );
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/#settings/applications');
  await expect(page).toHaveURL(/#applications$/);
  await expect(page.locator('#applications-page')).toBeVisible();
  await expect(page.locator('#settings-page')).toBeHidden();
  await expect(page.locator('#nav-applications')).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(page.locator('#nav-marketplace')).toHaveCount(0);
  await expect(page.locator('#apps-heading')).toHaveText('应用');
  const installed = page.getByRole('tab', { name: '已安装', exact: true });
  const shop = page.getByRole('tab', { name: '应用商店', exact: true });
  await expect(installed).toHaveAttribute('aria-selected', 'true');
  await installed.press('ArrowLeft');
  await expect(shop).toBeFocused();
  await expect(shop).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#nav-applications')).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(page).toHaveURL(/#marketplace$/);
  await expect(page.locator('#marketplace-page')).toBeVisible();
  await expect(page.locator('#applications-page')).toBeHidden();
  await page.goBack();
  await expect(page.locator('#applications-page')).toBeVisible();
  await page.locator('#nav-settings').click();
  await expect(page.locator('#settings-page')).toBeVisible();
  await expect(
    page.locator('#settings-page [data-settings-section="applications"]'),
  ).toHaveCount(0);
  await expect(page.locator('#applications-page')).toBeHidden();
  await page.keyboard.press('Control+k');
  await page.locator('.workbench-command input').fill('应用商店');
  await page
    .locator('[data-command-result]')
    .filter({ hasText: '应用商店' })
    .click();
  await expect(page.locator('#marketplace-page')).toBeVisible();
  await page.locator('#nav-chat').click();
  await expect(page.locator('#marketplace-page')).toBeHidden();
});

for (const width of [390, 1280])
  test(
    'installed application tools are lazy, safe to inspect and reset at ' +
      width,
    async ({ page }) => {
      const name = 'topics__daily';
      const saved: unknown[] = [];
      let reads = 0;
      await page.route('**/api/**', (route) => {
        const req = route.request(),
          url = new URL(req.url());
        const send = (json: unknown) => route.fulfill({ json });
        const revision = 10 + saved.length;
        if (url.pathname === '/api/applications')
          return send({
            revision,
            items: [
              {
                id: 'topics',
                title: '专题',
                installedVersion: '1.2.0',
                views: ['topic.directory'],
                state: 'enabled',
                requires: [],
                operationNames: saved.length ? [] : [name],
                customizedOperations: saved.length ? [] : [name],
              },
              {
                id: 'chat',
                title: 'AI 对话',
                state: 'enabled',
                requires: [],
                views: ['chat.workspace'],
              },
            ],
          });
        if (url.pathname === '/api/applications/operations') {
          if (req.method() === 'POST') {
            saved.push(req.postDataJSON());
            return send({ revision: 11 });
          }
          reads++;
          return send({
            revision,
            original: null,
            operations: [{ name, title: '<img src=x> 订单汇总' }],
          });
        }
        if (url.pathname === '/api/settings') return send({ language: 'zh' });
        return send({ items: [], sources: [], workspace: [] });
      });
      await page.setViewportSize({ width, height: 840 });
      await page.goto('/#applications');
      const panel = page.locator(
        '[data-native-application=topics] .application-operations',
      );
      await expect(panel).toBeVisible();
      expect(reads).toBe(0);
      await panel.locator('summary').click();
      await expect(panel).toContainText(name);
      await expect(panel.locator('img')).toHaveCount(0);
      await expect(
        panel.getByRole('button', { name: '用 AI 定制工具' }),
      ).toBeVisible();
      const dismissed = page.waitForEvent('dialog').then((d) => d.dismiss());
      await panel.getByRole('button', { name: '重置定制' }).click();
      await dismissed;
      await expect(
        panel.getByRole('button', { name: '重置定制' }),
      ).toBeEnabled();
      expect(saved).toEqual([]);
      page.once('dialog', (d) => d.accept());
      await panel.getByRole('button', { name: '重置定制' }).click();
      await expect(panel.locator('summary')).toHaveText('工具 · 0');
      expect(saved).toEqual([
        { id: 'topics', name, revision: 10, action: 'reset' },
      ]);
    },
  );

for (const width of [390, 1280])
  test(
    'write template discloses the receiving service and requires explicit activation at ' +
      width,
    async ({ page }) => {
      const item = {
        name: 'team-labels',
        title: '团队专题',
        description: '团队专题命名工具',
        state: 'installed',
        version: '1.0.0',
        installedDigest: 'd'.repeat(64),
        kinds: ['operation'],
        requires: { topics: '1.0.0' },
        requiredBy: [],
      };
      const writes: unknown[] = [];
      await page.route('**/api/**', (route) => {
        const request = route.request(),
          path = new URL(request.url()).pathname;
        const send = (json: unknown) => route.fulfill({ json });
        if (path === '/api/marketplace/search')
          return send({
            items: [item],
            total: 1,
            nextOffset: null,
            revision: 1,
          });
        if (path === '/api/marketplace/get')
          return send({
            installed: {
              pack: {
                resources: [
                  {
                    id: 'team',
                    kind: 'operation',
                    definition: {
                      operation: {
                        handler: { kind: 'variant', key: 'topics_save' },
                      },
                    },
                  },
                ],
              },
            },
          });
        if (path === '/api/marketplace/activate') {
          writes.push(request.postDataJSON());
          return send({ id: 'topics__team' });
        }
        if (path === '/api/settings') return send({ language: 'zh' });
        return send({ items: [], revision: 1, workspace: [], sources: [] });
      });
      await page.setViewportSize({ width, height: 840 });
      await page.goto('/#marketplace');
      await page.getByRole('button', { name: '查看定义' }).click();
      await expect(
        page.getByText(/此工具使用写入操作 topics_save/),
      ).toBeVisible();
      const apply = page.getByRole('button', { name: '应用模板 · team' });
      for (const confirm of [false, true]) {
        const dialog = page.waitForEvent('dialog').then(async (d) => {
          const message = d.message();
          if (confirm) await d.accept();
          else await d.dismiss();
          return message;
        });
        await apply.click();
        expect(await dialog).toContain('topics_save');
        if (!confirm) expect(writes).toHaveLength(0);
      }
      await expect
        .poll(() => writes)
        .toEqual([
          { name: item.name, digest: item.installedDigest, resource: 'team' },
        ]);
    },
  );

test('marketplace identifies a conflicting calculation and withholds the install action', async ({
  page,
}) => {
  const item = {
    name: 'order-margin',
    title: '毛利试算',
    description: '金额',
    state: 'update',
    version: '1.1.0',
    kinds: ['compute'],
    requires: {},
    requiredBy: [],
  };
  const tool = 'app__order_margin__calculate';
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/marketplace/search')
      return route.fulfill({
        json: { items: [item], total: 1, nextOffset: null, revision: 1 },
      });
    if (path === '/api/marketplace/preview')
      return route.fulfill({
        json: {
          name: item.name,
          review: 'pending',
          actions: [
            {
              ...item,
              action: 'update',
              tools: [tool],
              conflicts: [tool],
              removedTools: ['app__order_margin__old'],
              changedInputs: [tool],
            },
          ],
        },
      });
    return route.fulfill({
      json: {
        language: 'zh',
        items: [],
        sources: [],
        revision: 1,
        workspace: [],
      },
    });
  });
  await page.goto('/#marketplace');
  const market = page.locator('#marketplace-page');
  await market.getByRole('button', { name: '预览安装' }).click();
  await expect(market.getByText(/本机和新版/)).toContainText(tool);
  await expect(market.getByText(/新版将撤下/)).toContainText(
    'app__order_margin__old',
  );
  await expect(market.getByText(/旧调用可能失败/)).toContainText(tool);
  await expect(
    market.getByRole('button', { name: '请 AI 比较改动' }),
  ).toBeVisible();
  await expect(
    market.getByRole('button', { name: '确认执行以上计划' }),
  ).toHaveCount(0);
});
