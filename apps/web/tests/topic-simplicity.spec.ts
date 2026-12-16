import { expect, test, type Page } from '@playwright/test';
import { openNavigation, openTopicManagement } from './navigation';
import { auditAcrossThemes } from './accessibility-check';

const id = '11111111-1111-4111-8111-111111111111';
const sourceId = '22222222-2222-4222-8222-222222222222';
const inputId = '33333333-3333-4333-8333-333333333333';
const publishId = '44444444-4444-4444-8444-444444444444';
const discoveryId = '55555555-5555-4555-8555-555555555555';
const runId = '66666666-6666-4666-8666-666666666666';
const now = '2026-12-04T02:00:00Z';
const source = {
  id: sourceId,
  name: '官方技术动态',
  url: 'https://example.com/feed',
  type: 'rss',
  enabled: true,
  itemCount: 4,
  recentItemCount: 1,
  intervalSeconds: 1200,
  updatedAt: now,
  lastSuccessAt: now,
  lastRun: { id: runId, status: 'succeeded', startedAt: now },
};
const flows = [
  {
    id: inputId,
    name: '整理原始信息',
    enabled: true,
    onCollection: { sourceIds: [sourceId], contentKinds: ['document'] },
    dataFlow: { inputs: [], outputs: ['organized'] },
    lastRun: { id: runId, status: 'succeeded', startedAt: now },
  },
  {
    id: publishId,
    name: '整理每日简报',
    enabled: true,
    onTable: { tableId: 'organized' },
    dataFlow: { inputs: ['organized'], outputs: ['notes'] },
    lastRun: { id: runId, status: 'succeeded', startedAt: now },
  },
];
const topic = {
  id,
  name: '技术观察',
  objective: '关注开源技术的原始发布，保留出处。',
  revision: 3,
  taskIds: [publishId],
  researchTaskIds: [discoveryId],
  researchTasks: [{ id: discoveryId, name: '寻找原创发布者', enabled: true }],
  views: [
    {
      id: 'feed',
      title: '最新信息',
      tableId: 'notes',
      layout: 'list',
      where: { published: true },
      orderBy: { field: 'date', direction: 'desc' },
      requiredField: 'summary',
      fields: [
        { key: 'title', label: '标题' },
        { key: 'summary', label: '摘要' },
      ],
    },
  ],
  page: {
    html: '<main><h1>我的技术观察</h1><p>完全自定义的内容。</p></main>',
    css: 'main{padding:32px}',
  },
};
async function fixture(
  page: Page,
  options: {
    customPage?: typeof topic.page & {
      actions?: { name: string; release: string }[];
    };
    standalone?: boolean;
    installation?: {active:boolean; revision:number};
    failedTasks?: boolean;
    failedSources?: boolean;
    many?: boolean;
    failedRun?: boolean;
  } = {},
) {
  let saved = structuredClone(topic);
  if (options.customPage) saved.page = options.customPage;
  const requests: { path: string; method: string; body?: unknown }[] = [];
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    requests.push({
      path,
      method: route.request().method(),
      ...(route.request().method() === 'POST' && {
        body: route.request().postDataJSON(),
      }),
    });
    const json = (body: unknown) => route.fulfill({ json: body });
    if ((options.standalone || options.installation) && path === '/api/applications') return json({
      revision:options.installation?.revision ?? 1, items:[
        {id:'topics',title:'专题',state:'enabled',views:['topic.directory'],requires:[]},
        {id:'collection',title:'数据采集',state:options.installation?.active ? 'enabled' : 'disabled',views:[],requires:[]},
        {id:'research',title:'调研',state:options.installation?.active ? 'enabled' : 'disabled',views:[],requires:[]},
      ],
    });
    if (path === '/api/settings') return json({ language: 'zh' });
    if (path === '/api/topics' && route.request().method() === 'POST') {
      saved = {
        ...saved,
        ...route.request().postDataJSON().definition,
        revision: saved.revision + 1,
      };
      return json({ topic: saved });
    }
    if (path === '/api/topics')
      return json({ items: [{ ...saved, viewCount: 1 }] });
    if (path === '/api/topics/' + id) return json({ topic: saved });
    if (path === '/api/overview' || path === '/api/sources/catalog')
      return options.failedSources
        ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
        : json({
            sources: options.many
              ? Array.from({ length: 30 }, (_, i) => ({
                  ...source,
                  id: sourceId.slice(0, -4) + String(i).padStart(4, '0'),
                  name: '信息来源 ' + (i + 1),
                }))
              : [
                  source,
                  {
                    ...source,
                    id: '77777777-7777-4777-8777-777777777777',
                    name: '无关专题来源',
                  },
                ],
            serverTime: now,
          });
    if (path === '/api/tasks')
      return options.failedTasks
        ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
        : json({
            items: flows.map((flow) => ({
              ...flow,
              ...(options.many && flow.id === inputId
                ? {
                    onCollection: { sourceIds: [], contentKinds: ['document'] },
                  }
                : {}),
              ...(options.failedRun && flow.id === publishId
                ? { lastRun: { ...flow.lastRun, status: 'failed' } }
                : {}),
            })),
          });
    if (path === '/api/tables')
      return json({
        items: [
          { id: 'organized', title: '整理后的信息', publisherTaskId: inputId },
          { id: 'notes', title: '每日简报', publisherTaskId: publishId },
        ],
      });
    if (path === '/api/research/tasks')
      return json({
        items: [
          {
            id: discoveryId,
            name: '寻找原创发布者',
            enabled: true,
            lastRun: { status: 'succeeded', startedAt: now },
          },
        ],
      });
    return json({ items: [] });
  });
  await page.goto('/#topic/' + id);
  await expect(
    page
      .frameLocator('.topic-custom-page')
      .getByRole('heading', { name: '我的技术观察' }),
  ).toBeVisible();
  return { requests };
}

test('the overview keeps simple editing while preserving operational navigation', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await openTopicManagement(page);
  const manager = page.locator('#topic-management');
  await expect(
    manager.getByRole('heading', { name: '关注内容', exact: true }),
  ).toBeVisible();
  await expect(
    manager.getByRole('heading', { name: '信息来源', exact: true }),
  ).toBeVisible();
  await expect(
    manager.getByRole('heading', { name: '更新情况', exact: true }),
  ).toBeVisible();
  await expect(manager.getByRole('tablist')).toHaveCount(1);
  await expect(
    manager.locator(
      '[data-map-canvas], select, [name="pageHtml"], [name="readerConfig"]',
    ),
  ).toHaveCount(0);
  await expect(manager).not.toContainText(/JSON|HTML|CSS|数据表|关联工作流/);
  await expect(
    manager.getByRole('button', { name: '官方技术动态', exact: true }),
  ).toBeVisible();
  await expect(manager).not.toContainText('无关专题来源');
  await expect(
    manager.getByText('已开启自动整理', { exact: true }),
  ).toBeVisible();
  await expect(manager.getByText('整理每日简报', { exact: true })).toBeHidden();
  await page.screenshot({
    path: info.outputPath('topic-simple-management.png'),
  });
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await expect(
    page.locator('#topic-management .topic-editor').locator('input, textarea'),
  ).toHaveCount(2);
  await expect(page.getByLabel('专题名称')).toHaveValue(topic.name);
  await expect(page.getByLabel('关注目标')).toHaveValue(topic.objective);
});

test('editing name and interests preserves every advanced binding and custom page', async ({
  page,
}) => {
  const { requests } = await fixture(page);
  await openTopicManagement(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await page.getByLabel('专题名称').fill('新的技术观察');
  await page.getByLabel('关注目标').fill('只关注原创研究。');
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: '已保存' }),
  ).toBeVisible();
  const body = requests.find(
    (request) => request.method === 'POST' && request.path === '/api/topics',
  )?.body;
  expect(body).toEqual({
    id,
    revision: 3,
    definition: {
      name: '新的技术观察',
      objective: '只关注原创研究。',
      researchTaskIds: topic.researchTaskIds,
      taskIds: topic.taskIds,
      views: topic.views,
      page: topic.page,
    },
  });
  await page.getByRole('button', { name: '返回内容', exact: true }).click();
  await expect(
    page
      .frameLocator('.topic-custom-page')
      .getByRole('heading', { name: '我的技术观察' }),
  ).toBeVisible();
});

test('a language change does not discard the topic editor without consent', async ({
  page,
}) => {
  const { requests } = await fixture(page);
  await openTopicManagement(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  const name = page.getByLabel('专题名称');
  await name.fill('保留未保存的专题');
  let confirmations = 0;
  page.on('dialog', async (dialog) => {
    confirmations++;
    await dialog.dismiss();
  });
  await page.locator('#nav-language').selectOption('en');
  await expect.poll(() => confirmations).toBe(1);
  await expect(name).toHaveValue('保留未保存的专题');
  expect(requests.filter((request) => request.method !== 'GET')).toEqual([]);
});

for (const [label, request] of [
  ['添加来源', '添加或调整信息来源'],
  ['调整更新方式', '更新方式'],
  ['改变页面样式', '内容页面'],
] as const)
  test(`${label} hands the actual topic and intent to Chat without an automatic message or write`, async ({
    page,
  }) => {
    const { requests } = await fixture(page);
    await openTopicManagement(page);
    await page.getByRole('button', { name: label, exact: true }).click();
    await expect(page.locator('#chat-page')).toBeVisible();
    await expect(page.locator('#chat-input')).toHaveValue(new RegExp(id));
    await expect(page.locator('#chat-input')).toHaveValue(new RegExp(request));
    await expect(page.locator('#chat-input')).toBeFocused();
    expect(requests.filter((request) => request.method === 'POST')).toEqual([]);
  });

test('the owner can describe an arbitrary change, and refreshing never erases the question', async ({
  page,
}) => {
  await fixture(page);
  await openTopicManagement(page);
  const question = page.getByRole('textbox', {
    name: '告诉 AI 你想怎么调整',
    exact: true,
  });
  await question.fill('每天早上给我一份只包含原创研究的简报。');
  const original = await question.elementHandle();
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled();
  expect(
    await question.evaluate((element, before) => element === before, original),
  ).toBe(true);
  await expect(question).toHaveValue('每天早上给我一份只包含原创研究的简报。');
  await page
    .locator('[data-topic-ai-form]')
    .getByRole('button', { name: '与 AI 讨论', exact: true })
    .click();
  await expect(page.locator('#chat-input')).toHaveValue(
    /每天早上给我一份只包含原创研究的简报。/,
  );
});

test('unknown source metadata is not displayed as an empty setup or a successful update', async ({
  page,
}) => {
  await fixture(page, { failedTasks: true, failedSources: true });
  await openTopicManagement(page);
  await expect(
    page.getByText('暂时无法确认信息来源。', { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText('暂时无法确认更新情况。', { exact: false }),
  ).toBeVisible();
  await expect(page.locator('#topic-management')).not.toContainText(
    '这里还没有可查看的信息来源',
  );
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await expect(page.getByLabel('专题名称')).toHaveValue(topic.name);
});

test('a delayed discovery read does not block the known source list or reset its focus', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/research/tasks', async (route) => {
    await gate;
    return route.fallback();
  });
  await openTopicManagement(page);
  const source = page.getByRole('button', {
    name: '官方技术动态',
    exact: true,
  });
  await expect(source).toBeVisible();
  await source.focus();
  const original = await source.elementHandle();
  release();
  await expect(page.getByText('已开启自动整理', { exact: true })).toBeVisible();
  expect(
    await source.evaluate((element, before) => element === before, original),
  ).toBe(true);
  await expect(source).toBeFocused();
});

test('large source inventories are bounded and searchable with no unrelated-source leakage', async ({
  page,
}) => {
  await fixture(page, { many: true });
  await openTopicManagement(page);
  await expect(page.locator('.topic-simple-source')).toHaveCount(6);
  await page
    .getByRole('button', { name: '查看全部 30 个来源', exact: true })
    .click();
  await expect(page.locator('.topic-simple-source')).toHaveCount(30);
  await page
    .getByRole('searchbox', { name: '查找信息来源', exact: true })
    .fill('来源 29');
  await expect(page.locator('.topic-simple-source')).toHaveCount(1);
  await expect(page.locator('.topic-simple-source')).toContainText(
    '信息来源 29',
  );
});

test('failed updates expose one useful AI recovery action and keep detailed records optional', async ({
  page,
}) => {
  await fixture(page, { failedRun: true });
  await openTopicManagement(page);
  await expect(page.getByText('有更新需要检查', { exact: true })).toBeVisible();
  await page.getByText('最近更新记录', { exact: true }).click();
  await expect(page.getByText('整理每日简报', { exact: true })).toBeVisible();
  await page
    .getByRole('button', { name: '请 AI 帮我检查', exact: true })
    .click();
  await expect(page.locator('#chat-input')).toHaveValue(new RegExp(id));
  await expect(page.locator('#chat-input')).toHaveValue(
    /实际记录|实际更新记录/,
  );
});

test('existing workflow links keep their operational destination', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#topic/' + id + '?view=feed&panel=flows');
  await expect(
    page.getByRole('tab', { name: '工作流', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-topic-flow-map] .react-flow')).toBeVisible();
  await expect(page).toHaveURL(/panel=flows/);
});

for (const width of [320, 390, 768, 1050, 1440, 1920, 3840])
  test(`plain-language management stays usable at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page);
    await openTopicManagement(page);
    await expect(page.locator('#topics-page')).toBeHidden();
    expect(
      await page
        .locator('#topic-management')
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true);
    if (width <= 1050) {
      await page
        .getByRole('button', { name: '让 AI 调整', exact: true })
        .click();
      await expect(
        page.getByRole('textbox', { name: '告诉 AI 你想怎么调整' }),
      ).toBeFocused();
    }
    await page.screenshot({
      path: info.outputPath(`simple-topic-${width}.png`),
    });
    await page.getByRole('button', { name: '返回内容', exact: true }).click();
    await expect(
      page
        .frameLocator('.topic-custom-page')
        .getByRole('heading', { name: '我的技术观察' }),
    ).toBeVisible();
  });

test('plain-language management and its basic editor remain accessible in both themes', async ({
  page,
}, info) => {
  await fixture(page);
  await openTopicManagement(page);
  await expect(
    page.getByRole('button', { name: '官方技术动态', exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole('group', { name: '专题关联', exact: true })
      .getByRole('button'),
  ).toHaveCount(3);
  await auditAcrossThemes(page, info, 'topic-simple-management');
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await auditAcrossThemes(page, info, 'topic-simple-editor');
});

for (const width of [390, 1440])
  test(`long interests remain readable on demand without crowding sources at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page);
    const objective =
      '保留原始证据和完整出处，持续关注重要变化。'.repeat(30) +
      '最后一条完整要求。';
    await page.route('**/api/topics/' + id, (route) =>
      route.fulfill({ json: { topic: { ...topic, objective } } }),
    );
    await page.goto('/#topic/' + id + '?panel=overview');
    await page.reload();
    await expect(
      page.getByRole('heading', { name: '信息来源', exact: true }),
    ).toBeInViewport();
    await expect(page.locator('.topic-interest-details')).not.toHaveAttribute(
      'open',
    );
    const toggle = page.locator('.topic-interest-details > summary');
    await toggle.focus();
    await toggle.press('Enter');
    await expect(page.locator('.topic-interest-details p')).toBeVisible();
    await expect(page.locator('.topic-interest-details p')).toHaveText(
      objective,
    );
    await page.getByRole('button', { name: '刷新状态', exact: true }).click();
    await expect(page.locator('.topic-interest-details')).toHaveAttribute(
      'open',
      '',
    );
    await page.getByText('收起关注目标', { exact: true }).click();
    await page
      .getByRole('button', { name: '修改关注内容', exact: true })
      .click();
    await expect(page.getByLabel('关注目标')).toHaveValue(objective);
  });

test('the mobile AI shortcut also works from the basic editor', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await fixture(page);
  await openTopicManagement(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await page.getByRole('button', { name: '让 AI 调整', exact: true }).click();
  await expect(page.locator('#chat-input')).toHaveValue(new RegExp(id));
  expect(state.requests.filter((request) => request.method === 'POST')).toEqual(
    [],
  );
});

test.describe('touch topic navigation', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });
  test('opening navigation exposes a usable management action without hover', async ({
    page,
  }) => {
    await fixture(page);
    await page.getByRole('button', { name: '导航', exact: true }).tap();
    const action = page.getByRole('button', {
      name: '管理专题：技术观察',
      exact: true,
    });
    await expect(action).toHaveCSS('opacity', '1');
    const box = await action.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await action.tap();
    await expect(page.locator('#topic-management')).toBeVisible();
    await expect(page.locator('#topics-page')).toBeHidden();
    await page.getByRole('button', { name: '返回内容', exact: true }).tap();
    await expect(page.locator('#topic-management')).toBeHidden();
  });
});

test('view publishers retain their actual upstream automation even without directly linked tasks', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/topics/' + id, (route) =>
    route.fulfill({ json: { topic: { ...topic, taskIds: [] } } }),
  );
  await page.goto('/#topic/' + id + '?panel=overview');
  await page.reload();
  await expect(page.locator('[data-topic-update-state]')).toContainText(
    '已开启自动整理',
  );
  await expect(page.locator('[data-manager-source]')).toHaveCount(1);
  await page.getByText('最近更新记录', { exact: true }).click();
  await expect(page.locator('[data-manager-activity="workflow"]')).toHaveCount(
    2,
  );
});

test('late activity metadata retains the focused record action', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/research/tasks', async (route) => {
    await gate;
    return route.fallback();
  });
  try {
    await page.goto('/#topic/' + id + '?panel=overview');
    await page.getByText('最近更新记录', { exact: true }).click();
    const action = page.locator(
      '[data-manager-activity="workflow"][data-object-id="' + publishId + '"]',
    );
    await expect(action).toBeVisible();
    await action.focus();
    release();
    await expect(
      page.locator('[data-manager-activity="discovery"]'),
    ).toBeVisible();
    await expect(action).toBeFocused();
  } finally {
    release();
  }
});

test('retrying sources during an older pending discovery read restores the shared refresh action', async ({
  page,
}) => {
  await fixture(page);
  await openTopicManagement(page);
  await expect(page.locator('[data-topic-update-state]')).toContainText(
    '已开启自动整理',
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let discoveries = 0;
  let tasks = 0;
  await page.route('**/api/research/tasks', async (route) => {
    if (++discoveries === 1) await gate;
    return route.fallback();
  });
  await page.route('**/api/tasks', (route) =>
    ++tasks === 1
      ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
      : route.fallback(),
  );
  try {
    await page.getByRole('button', { name: '刷新状态', exact: true }).click();
    await expect(page.locator('[data-manager-source]')).toHaveCount(1);
    await page.getByRole('button', { name: '重试更新', exact: true }).click();
    const refresh = page.getByRole('button', { name: '刷新状态', exact: true });
    await expect(refresh).toBeEnabled();
    await expect(page.locator('[data-topic-update-state]')).toContainText(
      '已开启自动整理',
    );
    release();
    await expect(refresh).toBeEnabled();
  } finally {
    release();
  }
});

for (const width of [390, 1280])
  test(
    'business action requires explicit host input and recovers a pending submission ' +
      width,
    async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const name = 'biz_quote',
        release = publishId + ':1';
      const { requests } = await fixture(page, {
        customPage: {
          html:
            topic.page.html +
            '<button data-topic-service="biz_quote">报价</button><button data-topic-service="biz_other">未绑定</button>',
          css: '',
          actions: [{ name, release }],
        },
      });
      const frame = page.frameLocator('.topic-custom-page');
      let version = release;
      const submissions: Record<string, unknown>[] = [];
      await page.route('**/api/services/**', (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === 'POST') {
          submissions.push(req.postDataJSON());
          return route.fulfill({
            status: 202,
            json: { status: 'running', runId },
          });
        }
        if (url.pathname.includes('/requests/')) {
          expect(url.searchParams.get('taskId')).toBe(publishId);
          expect(
            url.pathname.endsWith('/' + submissions[0].requestId),
          ).toBeTruthy();
          return route.fulfill({
            json: {
              status: 'succeeded',
              itemFailures: 0,
              output: { total: 12, note: '<script>blocked()</script>' },
            },
          });
        }
        return route.fulfill({
          json: {
            item: {
              name,
              title: '订单报价',
              description: '按数量计算',
              taskId: publishId,
              release: version,
              inputSchema: {
                type: 'object',
                properties: {
                  units: { type: 'integer', title: '数量', minimum: 1 },
                },
                required: ['units'],
              },
              outputSchema: { properties: { total: { title: '总价' } } },
            },
          },
        });
      });
      await frame.getByText('未绑定').click();
      const dialog = page.locator('dialog.topic-service');
      await expect(dialog).toHaveCount(0);
      expect(requests.some((r) => r.path.includes('/services/'))).toBeFalsy();
      await frame.getByText('报价').click();
      await expect(dialog.getByText('订单报价')).toBeVisible();
      await dialog.getByLabel('数量').fill('0');
      await dialog.getByText('确认执行').click();
      expect(submissions).toEqual([]);
      await dialog.getByLabel('数量').fill('4');
      await dialog.getByText('确认执行').click();
      await expect(dialog.getByText('查询结果')).toBeVisible();
      expect(submissions).toHaveLength(1);
      expect(submissions[0]).toMatchObject({ release, input: { units: 4 } });
      await dialog.getByText('关闭').click();
      await frame.getByText('报价').click();
      await dialog.getByText('查询结果').click();
      await expect(dialog.getByText('总价')).toBeVisible();
      await expect(dialog.getByText('12', { exact: true })).toBeVisible();
      await expect(dialog.locator('script')).toHaveCount(0);
      expect(
        await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBeTruthy();
      expect(submissions).toHaveLength(1);
      await page.keyboard.press('Escape');
      version = publishId + ':2';
      await frame.getByText('报价').click();
      await expect(dialog.getByText('此操作已更新')).toBeVisible();
      await expect(dialog.getByText('确认执行')).toBeHidden();
      expect(submissions).toHaveLength(1);
    },
  );

test('business action keeps one request key across a lost submission and an empty lookup', async ({
  page,
}) => {
  const name = 'biz_add',
    release = publishId + ':1';
  await fixture(page, {
    customPage: {
      html:
        topic.page.html +
        '<button data-topic-service="biz_add">提交记录</button>',
      css: '',
      actions: [{ name, release }],
    },
  });
  const ids: string[] = [];
  await page.route('**/api/services/**', (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      ids.push(request.postDataJSON().requestId);
      if (ids.length === 1) return route.abort('failed');
      return route.fulfill({
        json: { status: 'succeeded', output: 'recorded', itemFailures: 0 },
      });
    }
    if (request.url().includes('/requests/'))
      return route.fulfill({
        status: 404,
        json: { error: 'TASK_RUN_NOT_FOUND' },
      });
    return route.fulfill({
      json: {
        item: {
          name,
          taskId: publishId,
          release,
          title: 'Add',
          description: 'Test',
          inputSchema: { type: 'object' },
        },
      },
    });
  });
  await page.frameLocator('.topic-custom-page').getByText('提交记录').click();
  const dialog = page.locator('dialog.topic-service');
  await dialog.getByText('确认执行').click();
  await dialog.getByText('查询结果').click();
  await expect(dialog.getByText('按原请求重试')).toBeVisible();
  expect(ids).toHaveLength(1);
  await dialog.getByText('按原请求重试').click();
  await expect(dialog.getByText('recorded')).toBeVisible();
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
});

test('standalone topic keeps table inputs and workflows without inactive application actions or history links', async ({page}) => {
  const {requests} = await fixture(page,{standalone:true});
  await openTopicManagement(page);
  const manager = page.locator('#topic-management');
  await expect(manager.getByRole('tab',{name:'来源发现'})).toHaveCount(0);
  await manager.getByRole('tab',{name:'运行记录'}).click();
  await expect(manager.locator('[data-topic-activity-kind]')).toBeVisible();
  await expect(manager.locator('[data-topic-discovery]')).toHaveCount(0);
  await expect(manager.locator('[data-topic-activity-kind] option')).toHaveText(['全部类型','工作流']);
  await expect(manager.locator('[data-topic-workflow]').first()).toBeVisible();
  await manager.getByRole('tab',{name:'数据来源'}).click();
  await expect(manager.locator('.topic-input-tables')).toBeVisible();
  await expect(manager.locator('[data-topic-adjust="add-source"]')).toHaveCount(0);
  await expect(manager.locator('[data-topic-source]')).toHaveCount(0);
  expect(requests.filter(({path}) => path === '/api/research/tasks' || path === '/api/sources/catalog')).toEqual([]);
});

test('a topic already open drops cached discovery activity after deactivation and restores links on enable', async ({page}) => {
  const installation = {active:true, revision:1};
  await fixture(page,{installation});
  await openTopicManagement(page);
  const manager=page.locator('#topic-management');
  await manager.getByRole('tab',{name:'运行记录'}).click();
  const discovery = manager.locator('[data-topic-discovery]');
  await expect(discovery.first()).toBeVisible();
  for(const active of [false,true]) {
    installation.active=active;
    installation.revision++;
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await expect(manager.locator('[data-topic-activity-kind] option[value="discovery"]')).toHaveCount(active?1:0);
    if(active) await expect(discovery.first()).toBeVisible();
    else await expect(discovery).toHaveCount(0);
    await expect(manager.locator('[data-topic-workflow]').first()).toBeVisible();
  }
});

for (const width of [390,1280]) test('published app collects repeatable line items and optional groups without JSON at '+width, async ({page})=>{
  await page.setViewportSize({width,height:844});
  const name='biz_basket', release=publishId+':1';
  await fixture(page,{customPage:{
    html:topic.page.html+'<button data-topic-service="biz_basket">核算订单</button>',
    css:'',actions:[{name,release}],
  }});
  const sent:unknown[]=[];
  await page.route('**/api/services/biz_basket',route=>{
    if(route.request().method()==='POST'){
      sent.push(route.request().postDataJSON().input);
      return route.fulfill({json:{status:'succeeded',output:{amount:8}}});
    }
    return route.fulfill({json:{item:{
      name,release,taskId:publishId,title:'核算订单',description:'只试算',inputSchema:{
        type:'object',required:['lines'],properties:{
          lines:{type:'array',minItems:1,maxItems:2,title:'订单明细',items:{
            type:'object',required:['sku','count','paid'],properties:{
              sku:{title:'商品',type:'string'},count:{title:'件数',type:'integer',minimum:0},
              paid:{title:'已付款',type:'boolean'},
            },
          }},
          address:{type:'object',title:'收货地址',properties:{city:{type:'string',title:'城市'}},required:['city']},
          note:{type:'array',items:{type:'string'},title:'备注'},
        },
      },
    }}});
  });
  await page.frameLocator('.topic-custom-page').getByText('核算订单').click();
  const dialog=page.locator('dialog.topic-service');
  const add=dialog.getByRole('button',{name:'添加一项 · 订单明细'});
  await expect(add).toBeVisible();
  await expect(dialog.locator('textarea')).toHaveCount(0);
  const submit=dialog.getByRole('button',{name:'确认执行'});
  await submit.click();
  await expect(dialog.getByRole('status')).toContainText('至少需要 1 项');
  await add.click();
  await add.click();
  await expect(add).toBeDisabled();
  await dialog.getByLabel('商品').last().fill('<img src=x>');
  await dialog.getByLabel('件数').last().fill('0');
  await dialog.getByLabel('已付款').last().selectOption({label:'否'});
  await dialog.getByRole('button',{name:'删除第 1 项 · 订单明细'}).click();
  await expect(dialog.getByLabel('商品')).toHaveValue('<img src=x>');
  await expect(add).toBeEnabled();
  await dialog.getByRole('checkbox',{name:'填写收货地址'}).check();
  await submit.click();
  expect(sent).toEqual([]);
  await dialog.getByLabel('城市').fill('苏州');
  const address=dialog.getByRole('checkbox',{name:'填写收货地址'});
  await address.uncheck();
  await expect(dialog.getByLabel('城市')).not.toBeVisible();
  if(width === 1280) {
    await address.check();
    await expect(dialog.getByLabel('城市')).toHaveValue('苏州');
  }
  await dialog.getByRole('checkbox',{name:'填写备注'}).check();
  await dialog.getByRole('button',{name:'添加一项 · 备注'}).click();
  await dialog.getByLabel('备注 1').fill('仓库自提');
  if(width === 390) await dialog.getByRole('button',{name:'删除第 1 项 · 备注'}).click();
  await expect(dialog.locator('img')).toHaveCount(0);
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await submit.click();
  await expect.poll(()=>sent).toEqual([{lines:[{sku:'<img src=x>',count:0,paid:false}],...(width===1280?{address:{city:'苏州'},note:['仓库自提']}:{note:[]})}]);
});
