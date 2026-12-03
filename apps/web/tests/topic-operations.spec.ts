import { expect, test, type Page } from '@playwright/test';
import { openNavigation } from './navigation';
import { auditAcrossThemes } from './accessibility-check';

const topicId = '11111111-1111-4111-8111-111111111111';
const sourceId = '22222222-2222-4222-8222-222222222222';
const unrelatedSource = '33333333-3333-4333-8333-333333333333';
const flowId = '44444444-4444-4444-8444-444444444444';
const tableFlowId = '55555555-5555-4555-8555-555555555555';
const discoveryId = '66666666-6666-4666-8666-666666666666';
const runId = '77777777-7777-4777-8777-777777777777';
const now = '2026-11-29T08:00:00Z';
const source = {
  id: sourceId,
  name: '官方技术动态',
  type: 'rss',
  url: 'https://example.com/feed',
  enabled: true,
  itemCount: 128,
  recentItemCount: 4,
  intervalSeconds: 1200,
  updatedAt: now,
  lastSuccessAt: now,
  lastRun: {
    id: runId,
    status: 'failed',
    startedAt: now,
    error: 'HTTP_TIMEOUT',
  },
};
const discovery = {
  id: discoveryId,
  name: '寻找原创发布者',
  enabled: true,
  mode: 'find',
  intervalSeconds: 86400,
  nextRunAt: '2026-11-30T08:00:00Z',
  lastRun: { status: 'partial', startedAt: now, savedSources: 0 },
};
const flows = [
  {
    id: flowId,
    name: '收集与整理',
    description: '整理采集内容并保留出处',
    revision: 1,
    nodeCount: 1,
    enabled: true,
    intervalSeconds: 1200,
    onCollection: { sourceIds: [sourceId], contentKinds: ['document'] },
    lastRun: { id: runId, status: 'succeeded', startedAt: now },
    topic: { id: topicId, name: '开源技术观察' },
  },
  {
    id: tableFlowId,
    name: '生成专题内容',
    description: '读取已整理的条目，形成专题输出',
    revision: 1,
    nodeCount: 1,
    enabled: true,
    onTable: { tableId: 'organized' },
    lastRun: { id: runId, status: 'succeeded', startedAt: now },
    topic: { id: topicId, name: '开源技术观察' },
  },
  {
    id: 'unrelated',
    name: '其他专题的流程',
    enabled: false,
    onCollection: { sourceIds: [unrelatedSource], contentKinds: ['message'] },
  },
];
const topic = {
  id: topicId,
  name: '开源技术观察',
  objective:
    '持续收集开源技术的原始发布、工具进展与实践案例，按内容组织并保留出处。',
  revision: 1,
  taskIds: [flowId, tableFlowId],
  researchTaskIds: [discoveryId],
  researchTasks: [{ id: discoveryId, name: discovery.name, enabled: true }],
  viewCount: 1,
  views: [
    {
      id: 'feed',
      title: '最新内容',
      tableId: 'published',
      layout: 'list',
      fields: [
        { key: 'title', label: '标题' },
        { key: 'summary', label: '摘要' },
      ],
      where: {},
      reader: { summary: 'summary' },
    },
  ],
};
async function fixture(page: Page, failOverview = false) {
  let failed = failOverview;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === '/api/overview')
      return failed
        ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
        : json({
            sources: [
              source,
              { ...source, id: unrelatedSource, name: '其他专题的来源' },
            ],
            serverTime: now,
          });
    if (path === '/api/settings') return json({ language: 'zh' });
    if (path === '/api/topics') return json({ items: [topic] });
    if (path === '/api/topics/' + topicId) return json({ topic });
    if (path === '/api/tasks') return json({ items: flows });
    if (path === '/api/tasks/' + flowId)
      return json({
        task: {
          id: flowId,
          revision: 1,
          definition: {
            ...flows[0],
            input: null,
            nodes: [
              {
                id: 'organize',
                name: '整理内容',
                code: 'export default async function () { return null; }',
                dependsOn: [],
                tools: [],
                mcp: [],
              },
            ],
          },
        },
        runs: [],
      });
    if (path === '/api/research/tasks')
      return json({
        items: [
          discovery,
          {
            ...discovery,
            id: 'unrelated-discovery',
            name: '其他专题的发现任务',
          },
        ],
      });
    if (path === '/api/research/tasks/' + discoveryId)
      return json({
        task: {
          ...discovery,
          objective: '寻找原创发布渠道',
          guidance: '',
          summary: '',
          nextActions: [],
        },
        runs: [],
        candidates: [],
      });
    if (path === '/api/tables')
      return json({
        items: [
          { id: 'organized', title: '整理后的条目', publisherTaskId: flowId },
          { id: 'published', title: '专题内容', publisherTaskId: tableFlowId },
        ],
      });
    if (path === '/api/tables/published/rows')
      return json({
        items: [
          {
            key: 'a',
            value: {
              title: '一条有来源依据的内容',
              summary: '这里呈现已收集和整理的信息。',
            },
          },
        ],
        nextOffset: null,
      });
    if (/\/sources\/.*\/(?:items|runs|repairs)$/.test(path)) return json([]);
    return json({ items: [] });
  });
  return {
    errors,
    recover: () => {
      failed = false;
    },
  };
}

test('the topic exposes its sources, discovery, workflows and activity as direct navigation', async ({
  page,
}, testInfo) => {
  const state = await fixture(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  const tabs = page.getByRole('tablist', { name: '专题导航' });
  for (const name of [
    '内容',
    '概览',
    '数据来源',
    '来源发现',
    '工作流',
    '运行记录',
  ])
    await expect(tabs.getByRole('tab', { name, exact: true })).toBeVisible();
  await tabs.getByRole('tab', { name: '概览', exact: true }).click();
  await expect(page.locator('.topic-process-map')).toContainText('1 个来源');
  await expect(page.locator('.topic-process-map')).toContainText('2 个工作流');
  await expect(page.locator('.topic-process-map')).toContainText(
    '1 个展示视图',
  );
  await page.screenshot({ path: testInfo.outputPath('topic-overview.png') });
  await tabs.getByRole('tab', { name: '数据来源', exact: true }).click();
  await expect(page.locator('.topic-source-row')).toHaveCount(1);
  await expect(page.locator('.topic-source-row')).toContainText('官方技术动态');
  await expect(page.locator('[data-topic-content]')).not.toContainText(
    '其他专题的来源',
  );
  await page.getByRole('searchbox', { name: '搜索本专题来源' }).fill('不存在');
  await expect(page.getByText('没有匹配的来源。')).toBeVisible();
  await page.getByRole('searchbox', { name: '搜索本专题来源' }).fill('');
  await page.getByLabel('来源状态', { exact: true }).selectOption('failed');
  await expect(page.locator('.topic-source-row')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('topic-sources.png') });
  await tabs.getByRole('tab', { name: '来源发现', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '寻找原创发布者', exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-topic-content]')).not.toContainText(
    '其他专题的发现任务',
  );
  await tabs.getByRole('tab', { name: '工作流', exact: true }).click();
  const map = page.locator('[data-topic-flow-map]');
  await expect(map.locator('.kind-workflow')).toHaveCount(2);
  await expect(map).toContainText('指定渠道内容新增或更新');
  await expect(map.locator('.flow-start-channels')).toContainText(
    '官方技术动态',
  );
  await expect(map).toContainText('整理后的条目');
  await expect(map).not.toContainText('其他专题的流程');
  await page.screenshot({ path: testInfo.outputPath('topic-workflows.png') });
  await tabs.getByRole('tab', { name: '运行记录', exact: true }).click();
  await expect(page.locator('[data-topic-content]')).toContainText('已完成');
  await expect(page.locator('[data-topic-content]')).toContainText('失败');
  expect(state.errors).toEqual([]);
});

test('source and workflow details return to their exact topic panel', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto('/#topic/' + topicId + '?panel=inputs');
  await page.locator('.topic-source-row').click();
  await expect(page.locator('#collection-view')).toBeVisible();
  await page.getByRole('button', { name: '返回专题' }).click();
  await expect(
    page.getByRole('tab', { name: '数据来源', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: '工作流', exact: true }).click();
  const map = page.locator('[data-topic-flow-map]');
  await map.locator('[data-node-label="收集与整理"]').click();
  const enter = map.getByRole('button', { name: '进入工作流', exact: true });
  await expect(enter).toBeVisible();
  await map.getByRole('button', { name: '放大关系图', exact: true }).click();
  const scale = await map.locator('[data-canvas-scale]').textContent();
  await enter.click();
  await expect(page.locator('[data-task-title]')).toHaveText('收集与整理');
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  await expect(page.locator('[data-task-graph]')).toBeVisible();
  await expect(page.locator('[data-task-list]')).toBeHidden();
  await expect(page.locator('[data-task-chat-host]')).toBeHidden();
  await expect(page.locator('[data-task-lineage]')).toBeHidden();
  await page.getByText('输入与发布连接', { exact: true }).click();
  await expect(page.locator('[data-task-lineage]')).toBeVisible();
  await page.getByRole('button', { name: '返回专题' }).click();
  await expect(
    page.getByRole('tab', { name: '工作流', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(map.locator('[data-canvas-scale]')).toHaveText(scale!);
  await expect(
    map.getByRole('button', { name: '进入工作流', exact: true }),
  ).toBeFocused();
  expect(state.errors).toEqual([]);
});

for (const trigger of ['table', 'collection']) {
  test(`recent ${trigger} run shows recorded inputs, full return value and saved result`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { errors } = await fixture(page);
    const node = {
      id: 'organize',
      name: '整理内容',
      dependsOn: [],
      outputFields: ['count'],
      tools: [],
      mcp: [],
      code: 'export default async function () { return null; }',
    };
    const definition = { ...flows[0], input: null, nodes: [node] };
    const summary = {
      id: runId,
      revision: 1,
      status: 'succeeded',
      trigger,
      startedAt: now,
    };
    await page.route('**/api/tasks/' + flowId, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      await route.fulfill({
        json: {
          task: { id: flowId, revision: 2, definition },
          runs: [summary],
        },
      });
    });
    const sourceBody = '这是运行当时收到的完整正文。<em>纯文本</em>';
    const returnBody = '这是实际生成的正文，字段未列在输出声明里。';
    const contentHash = 'a'.repeat(64);
    const itemIds = [sourceId, unrelatedSource];
    const changedBody = '这是后续更新后的正文';
    if (trigger === 'collection') {
      for (const [index, itemId] of itemIds.entries()) {
        await page.route('**/api/items/' + itemId, (route) =>
          route.fulfill({
            json: {
              id: itemId,
              contentHash: index ? 'b'.repeat(64) : contentHash,
              content: index ? changedBody : sourceBody,
            },
          }),
        );
      }
    }
    await page.route('**/api/task-runs/' + runId, (route) =>
      route.fulfill({
        json: {
          run: {
            ...summary,
            definition,
            steps: [
              {
                nodeId: node.id,
                status: 'succeeded',
                events: [],
                input: {
                  input: { language: '中文' },
                  ...(trigger === 'table'
                    ? {
                        tableEvent: {
                          changes: [
                            {
                              key: 'record',
                              operation: 'put',
                              value: { article: { body: sourceBody } },
                            },
                          ],
                        },
                      }
                    : {
                        event: {
                          changes: itemIds.map((itemId) => ({
                            itemId,
                            contentHash,
                          })),
                        },
                      }),
                },
                output: {
                  count: 1,
                  records: [{ article: { body: returnBody } }],
                },
              },
            ],
          },
          results: [
            {
              id: 'saved',
              nodeId: node.id,
              title: '保存的摘要',
              content: '这是另行保存的业务结果。',
            },
          ],
        },
      }),
    );
    await page.goto('/#topic/' + topicId + '?panel=flows');
    const map = page.locator('[data-topic-flow-map]');
    await map.locator('[data-node-label="收集与整理"]').press('Enter');
    await map
      .getByRole('button', { name: '查看最近运行', exact: true })
      .click();
    const detail = page.locator('[data-task-detail]');
    await expect(
      detail.getByRole('button', { name: '输入与输出', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    if (trigger === 'collection') {
      await detail.getByRole('button', { name: '查看第 1 条采集内容' }).click();
      await detail.getByRole('button', { name: '查看第 2 条采集内容' }).click();
      await expect(
        detail.getByText('该条目已更新，当前版本与本次运行记录不一致。'),
      ).toBeVisible();
      await expect(detail.getByText(changedBody)).toHaveCount(0);
    }
    await expect(
      detail
        .locator('[data-task-input]')
        .getByText(sourceBody, { exact: true }),
    ).toBeVisible();
    await expect(detail.locator('[data-task-input] em')).toHaveCount(0);
    await expect(
      detail
        .locator('[data-task-output]')
        .getByText(returnBody, { exact: true }),
    ).toBeVisible();
    await expect(
      detail.getByText('这是另行保存的业务结果。', { exact: true }),
    ).toBeVisible();
    const detailHref = page.url();
    const address = new URLSearchParams(new URL(detailHref).hash.split('?')[1]);
    expect(address.get('run')).toBe(runId);
    expect(address.get('from')).toContain('#topic/' + topicId);
    await page.reload();
    await expect(page.locator('[data-run-heading]')).toBeVisible();
    await expect(
      page.locator(`[data-open-topic="${topicId}"]`),
    ).toHaveAttribute('aria-current', 'page');
    const card = page.locator('[data-task-flow] .task-card');
    await expect(
      card.getByRole('button', { name: '运行记录', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await card.getByRole('button', { name: '返回运行记录' }).click();
    const runRow = card.locator('[data-task-run-list] [data-open-run]');
    await expect(runRow).toBeFocused();
    await runRow.click();
    await expect(card.locator('[data-run-heading]')).toBeVisible();
    await page.getByRole('button', { name: '返回专题' }).click();
    await map.locator('[data-node-label="收集与整理"]').click();
    await map.getByRole('button', { name: '进入工作流', exact: true }).click();
    await expect(
      card.getByRole('button', { name: '工作流程', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(card.getByText('输出去向', { exact: true })).toBeVisible();
    await expect(card.locator('[data-run-heading]')).toBeHidden();
    await expect(detail).toBeHidden();
    await expect(
      card.getByRole('combobox', { name: '任务版本与运行记录' }),
    ).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test('tab links preserve history and keyboard focus, and unavailable state can be retried', async ({
  page,
}) => {
  const state = await fixture(page, true);
  await page.goto('/#topic/' + topicId + '?panel=inputs');
  await expect(
    page.getByRole('alert').filter({ hasText: '部分状态暂时无法读取' }),
  ).toBeVisible();
  await expect(page.locator('.topic-input-scope')).toContainText('收集与整理');
  state.recover();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('.topic-source-row')).toHaveCount(1);
  await page
    .getByRole('tab', { name: '数据来源', exact: true })
    .press('ArrowRight');
  await expect(
    page.getByRole('tab', { name: '来源发现', exact: true }),
  ).toBeFocused();
  await expect(page).toHaveURL(/panel=discovery/);
  await page.goBack();
  await expect(
    page.getByRole('tab', { name: '数据来源', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  await page.reload();
  await expect(
    page.getByRole('tab', { name: '数据来源', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
});

test('desktop space is available to the page and the 52px rail persists without hiding accessible names', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fixture(page);
  await page.goto('/');
  await expect(page.locator('.reader-card')).toHaveCount(1);
  const sidebar = await page.locator('.sidebar').boundingBox();
  const content = await page.locator('.content').boundingBox();
  expect(sidebar!.width).toBeLessThanOrEqual(176);
  expect(content!.width).toBeGreaterThanOrEqual(1440 - 176);
  expect(content!.y).toBeLessThanOrEqual(1);
  await expect(page.locator('.workspace-topbar')).toHaveCount(0);
  await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
  expect((await page.locator('.sidebar').boundingBox())!.width).toBe(52);
  await expect(
    page.getByRole('button', { name: '开源技术观察', exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole('button', { name: '展开侧栏', exact: true }),
  ).toBeVisible();
  expect((await page.locator('.sidebar').boundingBox())!.width).toBe(52);
});

for (const width of [320, 390, 768, 1440]) {
  test(`topic operations remain navigable and fit ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page);
    await page.goto('/#topic/' + topicId + '?panel=overview');
    await expect(page.locator('.topic-process-map')).toBeVisible();
    for (const panel of ['数据来源', '来源发现', '工作流', '运行记录']) {
      await page.getByRole('tab', { name: panel, exact: true }).click();
      await expect(
        page.locator(
          panel === '工作流'
            ? '[data-topic-flow-map] .flow-viewport'
            : '.topic-operation-heading',
        ),
      ).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
    await openNavigation(page);
    await expect(
      page.getByRole('button', { name: '开源技术观察', exact: true }),
    ).toBeVisible();
  });
}

test('all-source subscriptions are labeled explicitly without pretending to infer content selection', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/tasks', (route) =>
    route.fulfill({
      json: {
        items: flows.map((task) =>
          task.id === flowId
            ? {
                ...task,
                onCollection: { sourceIds: [], contentKinds: ['document'] },
              }
            : task,
        ),
      },
    }),
  );
  await page.goto('/#topic/' + topicId + '?panel=inputs');
  await expect(page.locator('.topic-source-row')).toHaveCount(2);
  await expect(page.locator('.topic-operation-heading')).toContainText(
    '实际收录范围由各工作流的整理规则决定',
  );
  await expect(page.locator('.topic-input-scope')).toContainText(
    '全部来源 · 文档',
  );
});

test('topic sources follow declared upstream handoffs while keeping unrelated sources out', async ({
  page,
}) => {
  const state = await fixture(page);
  const scoped = { ...topic, taskIds: [tableFlowId] };
  await page.route('**/api/topics', (route) =>
    route.fulfill({ json: { items: [scoped] } }),
  );
  await page.route('**/api/topics/' + topicId, (route) =>
    route.fulfill({ json: { topic: scoped } }),
  );
  await page.route('**/api/tasks', (route) =>
    route.fulfill({
      json: {
        items: flows.map((flow) =>
          flow.id === flowId
            ? {
                ...flow,
                topic: undefined,
                dataFlow: { inputs: [], outputs: ['organized'] },
              }
            : flow.id === tableFlowId
              ? {
                  ...flow,
                  dataFlow: { inputs: ['organized'], outputs: ['published'] },
                }
              : flow,
        ),
      },
    }),
  );
  await page.goto('/');
  await page.getByRole('tab', { name: '数据来源', exact: true }).click();
  await expect(page.locator('.topic-input-scope')).toContainText('收集与整理');
  await expect(page.locator('.topic-input-scope')).toContainText('专题外上游');
  await expect(page.locator('[data-topic-source-rows]')).toContainText(
    '官方技术动态',
  );
  await expect(page.locator('[data-topic-source-rows]')).not.toContainText(
    '其他专题的来源',
  );
  await expect(page.locator('.topic-input-tables')).toContainText(
    '生成专题内容',
  );
  expect(state.errors).toEqual([]);
});

test('topic discovery remains available while unrelated source, table and workflow reads are pending', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  for (const path of ['overview', 'tasks', 'tables'])
    await page.route('**/api/' + path, async (route) => {
      await gate;
      return route.fallback();
    });
  try {
    await page.goto('/#topic/' + topicId + '?panel=discovery');
    await expect(
      page.getByRole('button', { name: '查看发现任务', exact: true }),
    ).toBeVisible();
    await expect(page.locator('[data-topic-content]')).toContainText(
      '寻找原创发布者',
    );
    await expect(page.locator('[data-topic-content]')).not.toContainText(
      '正在读取',
    );
  } finally {
    release();
  }
});

for (const width of [390, 1440])
  test(`a topic-opened workflow returns from model setup with its original assistant and parent panel at ${width}px`, async ({
    page,
  }) => {
    const state = await fixture(page);
    await page.setViewportSize({ width, height: 844 });
    await page.route('**/api/settings/llm', (route) =>
      route.fulfill({
        json: { llm: { profiles: [], routing: { rules: [] } } },
      }),
    );
    await page.route('**/api/agent/chat/stream', (route) =>
      route.fulfill({
        status: 400,
        json: { error: 'LLM_NOT_CONFIGURED', message: '请先配置 AI 模型' },
      }),
    );
    await page.goto(
      '/#topic/' + topicId + '?panel=flows&view=feed&q=保留筛选%26范围',
    );
    const map = page.locator('[data-topic-flow-map]');
    await expect(map.locator('.react-flow')).toBeVisible();
    const parentHash = new URL(page.url()).hash;
    await map.locator('[data-node-label="收集与整理"]').click();
    await map.getByRole('button', { name: '进入工作流', exact: true }).click();
    await expect(page.locator('[data-task-title]')).toHaveText('收集与整理');
    await expect(page).toHaveURL(/#tasks\/.*[?&]from=/);
    await page.getByRole('button', { name: '展开助手', exact: true }).click();
    await page.locator('#chat-input').fill('请解释这条工作流的采集范围');
    await page.locator('#chat-send').click();
    const setup = page.getByRole('button', {
      name: '配置 AI 模型',
      exact: true,
    });
    await expect(setup).toBeVisible();
    await expect(page).toHaveURL(/#tasks\/.*[?&]from=/);
    await page.locator('#chat-input').fill('待发送的补充问题');
    await setup.click();
    await expect(page.locator('#settings-llm')).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/#tasks\/.*[?&]from=/);
    await expect(page.locator('#tasks-page')).toBeVisible();
    await expect(page.locator('[data-task-title]')).toHaveText('收集与整理');
    await expect(setup).toBeVisible();
    await expect(page.locator('#chat-input')).toHaveValue('待发送的补充问题');
    await expect(setup).toBeInViewport({ ratio: 0.99 });
    await expect(setup).toBeFocused();
    await page.getByRole('button', { name: '返回专题' }).click();
    await expect(
      page.getByRole('tab', { name: '工作流', exact: true }),
    ).toHaveAttribute('aria-selected', 'true');
    await expect(map).toBeVisible();
    expect(new URL(page.url()).hash).toBe(parentHash);
    expect(state.errors).toEqual([]);
  });

for (const width of [390, 1440])
  for (const kind of ['sources', 'research'] as const) {
    test(`${kind} opened from a topic keeps its address and exact return after reload and settings at ${width}px`, async ({
      page,
    }, info) => {
      const state = await fixture(page);
      await page.setViewportSize({ width, height: 900 });
      const panel = kind === 'sources' ? 'inputs' : 'discovery';
      const parent =
        '#topic/' +
        topicId +
        '?view=feed&q=' +
        new URLSearchParams({ q: '技术 & 原始发布' }).toString().slice(2) +
        '&panel=' +
        panel;
      await page.goto('/' + parent);
      if (kind === 'sources') await page.locator('.topic-source-row').click();
      else
        await page
          .getByRole('button', { name: discovery.name, exact: true })
          .click();
      const object = kind === 'sources' ? sourceId : discoveryId;
      expect(new URL(page.url()).hash.split('?')[0]).toBe(
        '#' + kind + '/' + object,
      );
      let child = new URL(page.url()).hash;
      expect(new URLSearchParams(child.split('?')[1]).get('from')).toBe(parent);
      await page.reload();
      if (kind === 'sources') {
        await expect(page.locator('#collection-view')).toBeVisible();
        await expect(page.locator('.source-identity h2')).toHaveText(
          source.name,
        );
      } else {
        await expect(page.locator('#research-page')).toBeVisible();
        await expect(page.locator('[data-research-name]')).toHaveText(
          discovery.name,
        );
      }
      const heading = page.locator(
        kind === 'sources' ? '#source-detail h2' : '[data-research-name]',
      );
      await expect(heading).toBeFocused();
      const box = await heading.boundingBox();
      expect(box!.y).toBeGreaterThanOrEqual(48);
      expect(box!.y + box!.height).toBeLessThan(900 * 0.4);
      await expect(page.locator('#return-topic')).toBeVisible();
      await expect(
        page.locator(`[data-open-topic="${topicId}"]`),
      ).toHaveAttribute('aria-current', 'page');
      await expect(
        page.locator(kind === 'sources' ? '#nav-all' : '#nav-research'),
      ).not.toHaveAttribute('aria-current', 'page');
      if (kind === 'sources') await page.locator('#tab-repairs').click();
      else await page.locator('[data-research-tab="candidates"]').click();
      child = new URL(page.url()).hash;
      expect(new URLSearchParams(child.split('?')[1]).get('view')).toBe(
        kind === 'sources' ? 'repairs' : 'candidates',
      );
      await page.reload();
      await expect(
        page.locator(
          kind === 'sources'
            ? '#tab-repairs'
            : '[data-research-tab="candidates"]',
        ),
      ).toHaveAttribute(
        kind === 'sources' ? 'aria-selected' : 'aria-pressed',
        'true',
      );
      await page.screenshot({
        path: info.outputPath(`${kind}-${width}.png`),
        fullPage: true,
      });
      if (width === 1440)
        await auditAcrossThemes(
          page,
          info,
          kind === 'sources' ? 'topic-source-detail' : 'topic-discovery-detail',
        );
      await openNavigation(page);
      await page.locator('#nav-settings').click();
      await expect(page.locator('#settings-page')).toBeVisible();
      await page.goBack();
      await expect(
        page.locator(
          kind === 'sources' ? '#collection-view' : '#research-page',
        ),
      ).toBeVisible();
      expect(new URL(page.url()).hash).toBe(child);
      await page.locator('#return-topic').click();
      await expect(page.locator('#topics-page')).toBeVisible();
      expect(new URL(page.url()).hash).toBe(parent);
      await expect(
        page.getByRole('tab', {
          name: kind === 'sources' ? '数据来源' : '来源发现',
          exact: true,
        }),
      ).toHaveAttribute('aria-selected', 'true');
      expect(state.errors).toEqual([]);
    });
  }

test('an unavailable direct source keeps its identity, rejects an external parent and recovers through retry', async ({
  page,
}, info) => {
  const state = await fixture(page);
  const missing = '88888888-8888-4888-8888-888888888888';
  let available = false;
  await page.route('**/api/overview', (route) =>
    route.fulfill({
      json: {
        sources: [
          source,
          ...(available
            ? [{ ...source, id: missing, name: '恢复读取的来源' }]
            : []),
        ],
        serverTime: now,
      },
    }),
  );
  await page.goto(
    '/#sources/' +
      missing +
      '?from=' +
      encodeURIComponent('https://example.invalid/#topic/' + topicId),
  );
  await expect(page.locator('#source-detail h2')).toHaveText('数据源暂不可用');
  expect(new URL(page.url()).hash).toBe('#sources/' + missing);
  await expect(page.locator('#return-topic')).toBeHidden();
  await expect(page.locator('#run-source')).toHaveCount(0);
  await expect(page.locator('#source-config')).toHaveCount(0);
  await expect(page.locator('#collection-view .tabs-row')).toBeHidden();
  await auditAcrossThemes(page, info, 'source-direct-unavailable');
  available = true;
  await page.locator('#retry-source-location').click();
  await expect(page.locator('#source-detail h2')).toHaveText('恢复读取的来源');
  await expect(page.locator('#source-detail h2')).toBeFocused();
  await expect(page.locator('#collection-view .tabs-row')).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#sources/' + missing);
  expect(state.errors).toEqual([]);
});

test('a topic collection run retains its run address through reload and Back from another source tab', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.route('**/api/runs/' + runId, (route) =>
    route.fulfill({
      json: {
        id: runId,
        sourceId,
        status: 'failed',
        itemCount: 0,
        startedAt: now,
        finishedAt: now,
        error: 'HTTP_TIMEOUT',
        logs: '本次采集的诊断证据',
      },
    }),
  );
  await page.goto('/#topic/' + topicId + '?panel=runs');
  await page
    .locator(
      `[data-topic-source="${sourceId}"][data-topic-source-run="${runId}"]`,
    )
    .last()
    .waitFor({ state: 'visible' });
  const parent = new URL(page.url()).hash;
  await page
    .locator(
      `[data-topic-source="${sourceId}"][data-topic-source-run="${runId}"]`,
    )
    .last()
    .click();
  const href = new URL(page.url()).hash;
  expect(href.split('?')[0]).toBe('#sources/' + sourceId);
  expect(new URLSearchParams(href.split('?')[1]).get('run')).toBe(runId);
  await expect(page.locator('.run-entry details')).toHaveAttribute('open', '');
  await page.reload();
  await expect(page.locator('.run-entry details')).toHaveAttribute('open', '');
  await expect(page.locator('.run-log')).toContainText('本次采集的诊断证据');
  await page.locator('#tab-items').click();
  expect(
    new URLSearchParams(new URL(page.url()).hash.split('?')[1]).has('run'),
  ).toBe(false);
  await page.goBack();
  await expect(page.locator('.run-entry details')).toHaveAttribute('open', '');
  expect(new URL(page.url()).hash).toBe(href);
  await page.locator('#return-topic').click();
  expect(new URL(page.url()).hash).toBe(parent);
  await expect(
    page.getByRole('tab', { name: '运行记录', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  expect(state.errors).toEqual([]);
});

test('late source run evidence from an older visit cannot replace a newer visit to the same source', async ({
  page,
}) => {
  const state = await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  await page.route('**/api/runs/' + runId, async (route) => {
    const serial = ++reads;
    if (serial === 1) await gate;
    return route.fulfill({
      json: {
        id: runId,
        sourceId,
        status: 'failed',
        itemCount: 0,
        startedAt: now,
        finishedAt: now,
        logs: serial === 1 ? '过期访问的诊断' : '当前访问的诊断',
      },
    });
  });
  const href = '#sources/' + sourceId + '?run=' + runId;
  await page.goto('/' + href);
  await expect.poll(() => reads).toBe(1);
  await page.goto('/#sources/' + unrelatedSource);
  await expect(page.locator('#source-detail h2')).toHaveText('其他专题的来源');
  await page.goto('/' + href);
  await expect(page.locator('.run-log')).toContainText('当前访问的诊断');
  const oldResponse = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/runs/' + runId,
  );
  release();
  await (await oldResponse).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(page.locator('.run-log')).toContainText('当前访问的诊断');
  await expect(page.locator('#collection-view')).not.toContainText(
    '过期访问的诊断',
  );
  expect(state.errors).toEqual([]);
});

test('switching discovery addresses hides the previous task controls before its new inventory returns', async ({
  page,
}) => {
  const state = await fixture(page);
  const next = '88888888-8888-4888-8888-888888888888';
  let hold = false,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/research/tasks', async (route) => {
    if (hold) await gate;
    return route.fulfill({
      json: {
        items: [discovery, { ...discovery, id: next, name: '另一个发现目标' }],
      },
    });
  });
  await page.route('**/api/research/tasks/' + next + '*', (route) =>
    route.fulfill({
      json: {
        task: {
          ...discovery,
          id: next,
          name: '另一个发现目标',
          objective: '新的目标',
          guidance: '',
          nextActions: [],
        },
        runs: [],
        candidates: [],
      },
    }),
  );
  await page.goto('/#research/' + discoveryId);
  await expect(page.locator('[data-research-name]')).toHaveText(discovery.name);
  hold = true;
  await page.goto('/#research/' + next);
  await expect(page.locator('[data-research-detail]')).toBeHidden();
  await expect(page.locator('[data-research-loading]')).toBeVisible();
  const filter = page.locator('[data-research-filter]');
  await filter.focus();
  release();
  await expect(page.locator('[data-research-name]')).toHaveText(
    '另一个发现目标',
  );
  await expect(filter).toBeFocused();
  expect(new URL(page.url()).hash).toBe('#research/' + next);
  expect(state.errors).toEqual([]);
});

test('acknowledged source deletion leaves a reloadable inventory and retains its topic return', async ({
  page,
}) => {
  const state = await fixture(page);
  let deleted = false;
  await page.route('**/api/overview', (route) =>
    route.fulfill({
      json: {
        sources: deleted ? [] : [source],
        serverTime: now,
      },
    }),
  );
  await page.route('**/api/sources/' + sourceId, (route) => {
    if (route.request().method() === 'DELETE') {
      deleted = true;
      return route.fulfill({ json: { deleted: true } });
    }
    return route.fallback();
  });
  await page.goto('/#topic/' + topicId + '?panel=inputs');
  await page.locator('.topic-source-row').waitFor({ state: 'visible' });
  const parent = new URL(page.url()).hash;
  await page.locator('.topic-source-row').click();
  await page.locator('#source-management-toggle').click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#delete-source').click();
  await expect(page.locator('.source-card')).toHaveCount(0);
  const after = new URL(page.url()).hash;
  expect(after.split('?')[0]).toBe('#sources');
  expect(new URLSearchParams(after.split('?')[1]).get('from')).toBe(parent);
  await page.reload();
  await expect(page.locator('#collection-view')).toBeVisible();
  await expect(page.locator('#return-topic')).toBeVisible();
  await expect(page.locator('#source-detail')).not.toContainText(
    '数据源暂不可用',
  );
  await page.locator('#return-topic').click();
  await expect(page.locator('#topics-page')).toBeVisible();
  expect(new URL(page.url()).hash).toBe(parent);
  expect(state.errors).toEqual([]);
});

for (const [kind, object] of [
  ['tasks', flowId],
  ['sources', sourceId],
  ['research', discoveryId],
]) {
  test(`${kind} canonicalization replaces its history entry so Back can leave the detail`, async ({
    page,
  }) => {
    const state = await fixture(page);
    await page.goto('/#chat');
    await expect(page.locator('#chat-page')).toBeVisible();
    await page.goto(
      '/#' +
        kind +
        '/' +
        object +
        '?view=unknown&from=' +
        encodeURIComponent('https://example.invalid/#topic/' + topicId),
    );
    await expect(
      page.locator(
        kind === 'tasks'
          ? '#tasks-page'
          : kind === 'sources'
            ? '#collection-view'
            : '#research-page',
      ),
    ).toBeVisible();
    await expect
      .poll(() => new URL(page.url()).hash)
      .toBe('#' + kind + '/' + object);
    await page.goBack();
    await expect(page.locator('#chat-page')).toBeVisible();
    expect(new URL(page.url()).hash).toBe('#chat');
    expect(state.errors).toEqual([]);
  });
}

test('a pending workflow index cannot replace a newer browser address before its route event runs', async ({
  page,
}) => {
  const state = await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tasks', async (route) => {
    await gate;
    return route.fallback();
  });
  await page.goto('/#tasks/' + flowId);
  await expect(page.locator('[data-task-title]')).toHaveText('收集与整理');
  await expect(page.locator('#chat-input')).toBeDisabled();
  // Browser history changes the address before the queued hashchange is delivered.
  await page.evaluate(() => history.replaceState(null, '', '#chat'));
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/tasks',
  );
  release();
  await (await response).finished();
  await expect(page.locator('#chat-input')).toBeEnabled();
  expect(new URL(page.url()).hash).toBe('#chat');
  await page.evaluate(() =>
    window.dispatchEvent(new HashChangeEvent('hashchange')),
  );
  await expect(page.locator('#chat-page')).toBeVisible();
  expect(state.errors).toEqual([]);
});
