// Production browser assets and real application HTTP routes. Peripheral
// workbench endpoints have empty fixtures and no external traffic is allowed.
import { createMarketplace } from '../apps/server/src/marketplace/service.ts';
import { createTopicService } from '../apps/server/src/topics/service.ts';
import { chromium, expect } from '@playwright/test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { openApplications } from '../apps/server/src/applications/catalog.ts';
import {
  createApiServer,
  type ApiDependencies,
} from '../apps/server/src/http/server.ts';
import { createTaskStore } from '../apps/server/src/persistence/task-store.ts';
import { createTableService } from '../apps/server/src/tables/service.ts';
import { createTaskService } from '../apps/server/src/tasks/service.ts';
import { createLlmSettings } from '../apps/server/src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type PlatformServices,
  type OmniToolRegistry,
} from '../apps/server/src/ai/tools/index.ts';
import { setup, embeddedDatabase } from '../apps/server/tests/helpers.ts';

const { db, settingsStore, engine } = await setup({
  database: embeddedDatabase(),
});
const applications = await openApplications(db, 'empty');
const tables = createTableService(db);
const llm = {
  async chat(): Promise<never> {
    throw Error('MODEL_UNAVAILABLE');
  },
};
let tools: OmniToolRegistry;
const tasks = createTaskService({
  store: createTaskStore(db),
  execute: fixtureExecute,
  collectionEnabled: () => false,
  accountsEnabled: () => false,
  settingsStore,
  settings: createLlmSettings(settingsStore, llm),
  llm,
  tools: () => tools,
});
const marketplace = createMarketplace({
  db,
  applications,
  tasks,
  tables,
  topics: createTopicService(db, applications),
  settingsStore,
});
tools = createPlatformTools({
  marketplace,
  operationExecutor: fixtureExecute,
  applications,
  tables,
  tasks,
  settings: settingsStore,
} as PlatformServices);
const apiToken = randomUUID();
const server = createApiServer({
  engine,
  apiToken,
  dependencies: {
    applications,
    tables,
    tasks,
    marketplace,
    operationTools: tools,
  } as ApiDependencies,
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
let browser;
try {
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('NO_HTTP_ADDRESS');
  const host = 'http://127.0.0.1:' + address.port;
  const bundle = JSON.parse(
    await readFile(
      new URL('../examples/sales-dashboard.bundle.json', import.meta.url),
      'utf8',
    ),
  );
  const { review } = await tasks.reviewBundle({ package: bundle });
  const saved = await tasks.installBundle({ package: bundle, review });
  await tasks.changeBundle({
    key: bundle.key,
    release: saved.release,
    action: 'resume',
  });
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1280, height: 850 },
  });
  page.setDefaultTimeout(12000);
  const origin = 'http://workbench.invalid';
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (
      /^\/api\/(services|applications|marketplace)(\/|$)/.test(url.pathname)
    ) {
      const response = await page.request.fetch(
        host + url.pathname + url.search,
        {
          method: req.method(),
          headers: {
            authorization: 'Bearer ' + apiToken,
            'content-type': 'application/json',
          },
          data: req.postDataBuffer() ?? undefined,
          maxRedirects: 0,
        },
      );
      return route.fulfill({ response });
    }
    if (url.pathname.startsWith('/api/'))
      return route.fulfill({
        json: { items: [], sources: [], language: 'zh' },
      });
    const relative =
      url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!/^[a-zA-Z0-9_./-]+$/.test(relative) || relative.includes('..'))
      return route.abort();
    return route.fulfill({
      path: fileURLToPath(
        new URL('../apps/web/dist/' + relative, import.meta.url),
      ),
    });
  });
  await page.goto(origin);
  const toggle = page.locator('.platform-navigation-toggle');
  await toggle.waitFor({ state: 'attached' });
  if (await toggle.isVisible()) await toggle.click();
  await page.getByRole('button', { name: '门店销售看板' }).click();
  const frame = page.frameLocator('dialog.application-page iframe');
  await frame.getByText('登记销售', { exact: true }).click();
  const form = page.locator('dialog.topic-service');
  await form.getByLabel('销售单号').fill('TEST-001');
  await form.getByLabel('门店名称').fill('北店');
  await form.getByLabel('销售件数').fill('7');
  await form.getByText('确认执行').click();
  await expect
    .poll(async () => (await tables.getRow('shop_sales', 'TEST-001'))?.value)
    .toMatchObject({ units: 7 });
  await form.getByText('关闭').click();
  await frame.locator('[data-topic-refresh]').click();
  await expect(frame.getByText('北店', { exact: true })).toBeVisible();
  await expect(frame.getByText('7', { exact: true })).toBeVisible();
  await frame.locator('[data-topic-service="biz_sales_by_store"]').click();
  await form.getByText('确认执行').click();
  await expect(form).toContainText('北店');
  await form.getByText('关闭').click();
  await page
    .locator('dialog.application-page')
    .getByRole('button', { name: '关闭' })
    .click();
  await page.goto(origin + '/#marketplace');
  const market = page.locator('.ow-market');
  await market
    .locator('article')
    .filter({ hasText: 'order-margin' })
    .getByRole('button', { name: '预览安装' })
    .click();
  await expect(market).toContainText('app__order_margin__calculate');
  await market.getByRole('button', { name: '确认执行以上计划' }).click();
  await expect
    .poll(() => applications.list().computationPackages.length)
    .toBe(1);
  await page.goto(origin + '/#applications');
  const standalone = page.locator('[data-tool-package="order-margin"]');
  const installed = await page.request.get(host + '/api/applications', {
    headers: { authorization: 'Bearer ' + apiToken },
  });
  const { chatResults, toolLabels } = await installed.json();
  expect(chatResults).toEqual({});
  expect(toolLabels.app__order_margin__calculate.title).toBe('计算订单毛利');
  expect(JSON.stringify(toolLabels)).not.toContain('export default');
  await standalone.locator('summary').click();
  await standalone.getByRole('button', { name: '运行 · 计算订单毛利' }).click();
  await form.getByLabel('收入（分）').fill('0');
  await form.getByLabel('成本（分）').fill('250');
  await form.getByRole('button', { name: '运行工具' }).click();
  await expect(form.locator('dd')).toHaveText('-250');
  await form.getByRole('button', { name: '关闭' }).click();
  console.log(
    'PASS standalone compute package through marketplace and HTTP with no native apps',
  );
  await applications.change({
    id: 'topics',
    action: 'install',
    revision: applications.list().revision,
  });
  const operation = {
    name: 'topics__total',
    title: '试算订单金额',
    description: '按件数计算金额',
    group: 'topics',
    entry: { target: 'workspace' },
    fieldTitles: { units: '商品件数', discount: '优惠金额' },
    handler: {
      kind: 'compute',
      input: { units: 'integer', discount: 'integer' },
      optional: ['discount'],
      code: "export default ({input}:import('@omniweaver/operation').Input)=>Number(input.units)*3-Number(input.discount??0)",
    },
  };
  const save = () =>
    applications.changeOperation({
      id: 'topics',
      action: 'save',
      operation,
      revision: applications.list().revision,
    });
  await save();
  await page.goto(origin + '/#applications');
  await page.reload();
  const openTool = async () => {
    await page
      .locator('#workspace-applications [data-topic-service="topics__total"]')
      .waitFor({ state: 'attached' });
    if (
      (await toggle.isVisible()) &&
      !(await page
        .getByRole('button', { name: operation.title, exact: true })
        .isVisible())
    )
      await toggle.click();
    await page
      .getByRole('button', { name: operation.title, exact: true })
      .click();
    await form.getByLabel('商品件数').fill('7');
  };
  await openTool();
  await form.getByRole('button', { name: '运行工具' }).click();
  await expect(form.locator('dd')).toHaveText('21');
  await form.getByLabel('优惠金额').fill('2');
  await form.getByRole('button', { name: '运行工具' }).click();
  await expect(form.locator('dd')).toHaveText('19');
  operation.handler.code = operation.handler.code.replace('*3', '*4');
  await save();
  await form.getByRole('button', { name: '运行工具' }).click();
  await expect(form).toContainText('工具已变更');
  await expect(form.locator('dd')).toHaveCount(0);
  await form.getByRole('button', { name: '关闭' }).click();
  await page.reload();
  await openTool();
  await form.getByRole('button', { name: '运行工具' }).click();
  await expect(form.locator('dd')).toHaveText('28');
  await form.getByRole('button', { name: '关闭' }).click();
  const panel = page.locator(
    '[data-native-application="topics"] .application-operations',
  );
  await panel.locator('summary').click();
  await panel.getByRole('button', { name: '运行 · 试算订单金额' }).click();
  await form.getByLabel('商品件数').fill('0');
  await form.getByRole('button', { name: '运行工具' }).click();
  await expect(form.locator('dd')).toHaveText('0');
  const blocked = await page.request.get(
    host + '/api/applications/operations/topics_delete',
    { headers: { authorization: 'Bearer ' + apiToken } },
  );
  expect(blocked.status()).toBe(409);
  const denied = await page.request.post(
    host + '/api/applications/operations/topics_delete',
    {
      headers: { authorization: 'Bearer ' + apiToken },
      data: { input: {}, release: 'topics@1.1.2' },
    },
  );
  expect(denied.status()).toBe(409);
  const unsigned = await page.request.get(
    host + '/api/applications/operations/' + operation.name,
  );
  expect(unsigned.status()).toBe(401);
  const menu = await page.request.get(
    host + '/api/applications/operations?summary=1&id=topics',
    { headers: { authorization: 'Bearer ' + apiToken } },
  );
  expect(await menu.text()).not.toContain('export default');
  await applications.change({
    id: 'topics',
    revision: applications.list().revision,
    action: 'disable',
  });
  await form.getByRole('button', { name: '运行工具' }).click();
  await expect(form).toContainText('工具已变更');
  await page.reload();
  await expect(page.locator('#application-manager')).toBeVisible();
  await expect(
    page.locator(
      '#workspace-applications [data-topic-service="topics__total"]',
    ),
  ).toHaveCount(0);
  console.log(
    'PASS live application tool via browser form, revision rejection, reload, zero and write denial',
  );
  console.log(
    'PASS empty platform, standalone dashboard, real HTTP write and view refresh',
  );
} finally {
  await browser?.close();
  await server.shutdown();
  await tasks.close();
  await db.close();
}
