import { expect, test, type Page } from '@playwright/test';
import { openNavigation, openTopicManagement } from './navigation';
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
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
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

test('management sources respect declared scope and all-source subscriptions', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto('/#topic/' + topicId + '?panel=overview');
  await expect(page.locator('[data-manager-source]')).toHaveCount(1);
  await expect(page.locator('[data-manager-source]')).toHaveText(source.name);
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
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(page.locator('[data-manager-source]')).toHaveCount(2);
  await expect(page.locator('[data-topic-source-state]')).toContainText(
    '实际收录由专题的整理方式决定',
  );
  expect(state.errors).toEqual([]);
});

test('declared upstream handoffs retain source scope without unrelated sources', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.route('**/api/topics/' + topicId, (route) =>
    route.fulfill({ json: { topic: { ...topic, taskIds: [tableFlowId] } } }),
  );
  await page.route('**/api/tasks', (route) =>
    route.fulfill({
      json: {
        items: flows.map((task) =>
          task.id === flowId
            ? {
                ...task,
                topic: undefined,
                dataFlow: { inputs: [], outputs: ['organized'] },
              }
            : task.id === tableFlowId
              ? {
                  ...task,
                  dataFlow: { inputs: ['organized'], outputs: ['published'] },
                }
              : task,
        ),
      },
    }),
  );
  await page.goto('/#topic/' + topicId + '?panel=overview');
  await expect(page.locator('[data-manager-source]')).toHaveCount(1);
  await expect(page.locator('[data-manager-source]')).toHaveText(source.name);
  expect(state.errors).toEqual([]);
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
      '/#topic/' + topicId + '?panel=overview&view=feed&q=保留筛选%26范围',
    );
    await expect(
      page.getByRole('heading', { name: '信息来源', exact: true }),
    ).toBeVisible();
    const parentHash = new URL(page.url()).hash;
    await page.goto(
      '/#tasks/' + flowId + '?from=' + encodeURIComponent(parentHash),
    );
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
      page.getByRole('heading', { name: '信息来源', exact: true }),
    ).toBeVisible();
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
      const panel = 'overview';
      const parent =
        '#topic/' +
        topicId +
        '?view=feed&q=' +
        new URLSearchParams({ q: '技术 & 原始发布' }).toString().slice(2) +
        '&panel=' +
        panel;
      await page.goto('/' + parent);
      if (kind === 'sources')
        await page.locator('[data-manager-source]').click();
      else {
        await page.getByText('最近更新记录', { exact: true }).click();
        await page
          .getByRole('button', {
            name: '查看详情：' + discovery.name,
            exact: true,
          })
          .click();
      }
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
      await expect(page.locator('#topic-management')).toBeVisible();
      await expect(page.locator('#topics-page')).toBeHidden();
      expect(new URL(page.url()).hash).toBe(parent);
      await expect(
        page.getByRole('heading', { name: '信息来源', exact: true }),
      ).toBeVisible();
      expect(state.errors).toEqual([]);
    });
  }

test('an unavailable direct source keeps its identity, rejects an external parent and recovers through retry', async ({
  page,
}, info) => {
  const state = await fixture(page);
  const missing = '88888888-8888-4888-8888-888888888888';
  let available = false;
  await page.route('**/api/{overview,sources/catalog}*', (route) =>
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
  await page.goto('/#topic/' + topicId + '?panel=overview');
  await page.getByText('最近更新记录', { exact: true }).click();
  const entry = page.locator(
    '[data-manager-activity="source"][data-run-id="' + runId + '"]',
  );
  await expect(entry).toBeVisible();
  const parent = new URL(page.url()).hash;
  await entry.click();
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
    page.getByRole('heading', { name: '更新情况', exact: true }),
  ).toBeVisible();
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

test('switching discovery addresses hides the previous task controls before its new detail returns', async ({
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
  await page.route('**/api/research/tasks/' + next + '*', async (route) => {
    if (hold) await gate;
    return route.fulfill({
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
    });
  });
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
  await page.route('**/api/{overview,sources/catalog}*', (route) =>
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
  await page.goto('/#topic/' + topicId + '?panel=overview');
  await page.locator('[data-manager-source]').waitFor({ state: 'visible' });
  const parent = new URL(page.url()).hash;
  await page.locator('[data-manager-source]').click();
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
  await expect(page.locator('#topic-management')).toBeVisible();
  await expect(page.locator('#topics-page')).toBeHidden();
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

for (const width of [320, 390, 768, 1920])
  test(`restored operational pages retain data and actions at ${width}px`, async ({
    page,
  }, info) => {
    const state = await fixture(page);
    await page.setViewportSize({ width, height: 958 });
    await page.goto('/#topic/' + topicId + '?panel=inputs&view=feed');
    const manager = page.locator('#topic-management');
    const tab = (name: string) =>
      manager.getByRole('tab', { name, exact: true });
    await expect(manager.getByRole('tab')).toHaveCount(5);
    await expect(tab('数据来源')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.topic-source-row')).toHaveCount(1);
    await expect(page.locator('.topic-source-row')).toContainText('128');
    await expect(
      page.locator('.topic-source-row > :nth-child(3)'),
    ).toBeVisible();
    await expect(
      page.locator('.topic-source-row > :nth-child(4)'),
    ).toBeVisible();
    await page
      .getByRole('searchbox', { name: '搜索本专题来源' })
      .fill('没有的来源');
    await expect(page.locator('.topic-source-row')).toHaveCount(0);
    await page.getByRole('searchbox', { name: '搜索本专题来源' }).fill('官方');
    await page.getByLabel('来源状态', { exact: true }).selectOption('failed');
    await expect(page.locator('.topic-source-row')).toHaveCount(1);
    await page.screenshot({
      path: info.outputPath('restored-sources-' + width + '.png'),
    });
    await tab('来源发现').click();
    await expect(page.locator('.topic-flow-row')).toContainText(discovery.name);
    await expect(page.locator('.topic-flow-row')).toContainText('24');
    await expect(
      page.getByRole('button', { name: '查看发现任务', exact: true }),
    ).toBeVisible();
    await tab('工作流').click();
    await expect(
      page.locator('[data-topic-flow-map] .react-flow'),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath('restored-workflows-' + width + '.png'),
    });
    await tab('运行记录').click();
    await expect(
      page.getByRole('heading', { name: '最近运行', exact: true }),
    ).toBeVisible();
    await expect(
      page.locator(
        '[data-topic-workflow="' +
          flowId +
          '"][data-topic-run="' +
          runId +
          '"]',
      ),
    ).toHaveCount(2);
    await expect(
      page.locator(
        '[data-topic-source="' +
          sourceId +
          '"][data-topic-source-run="' +
          runId +
          '"]',
      ),
    ).toHaveCount(2);
    await expect(page.locator('#topics-page')).toBeHidden();
    expect(
      await manager.evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    await tab('概览').click();
    await expect(page.locator('.topic-overview-connections')).toContainText(
      '2 个关联流程',
    );
    await page
      .getByRole('button', { name: '内容展示 1 个内容视图', exact: true })
      .click();
    await expect(
      page.getByRole('heading', { name: '展示视图', exact: true }),
    ).toBeVisible();
    await expect(page.locator('[data-topic-management-content]')).toContainText(
      '专题内容',
    );
    await page.getByRole('button', { name: '查看内容', exact: true }).click();
    await expect(manager).toBeHidden();
    await expect(
      page.getByRole('heading', { name: '一条有来源依据的内容', exact: true }),
    ).toBeVisible();
    expect(state.errors).toEqual([]);
  });

test('operational tabs support keyboard, bookmarks and the exact return from discovery', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto('/#topic/' + topicId + '?panel=inputs&view=feed&q=保留查询');
  const tabs = page.getByRole('tablist', { name: '专题管理功能' });
  await tabs.getByRole('tab', { name: '数据来源', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  const discoveryTab = tabs.getByRole('tab', { name: '来源发现', exact: true });
  await expect(discoveryTab).toBeFocused();
  await expect(page).toHaveURL(/panel=discovery/);
  const parent = new URL(page.url()).hash;
  await page.getByRole('button', { name: '查看发现任务', exact: true }).click();
  await expect(page.locator('[data-research-name]')).toHaveText(discovery.name);
  await page.reload();
  await page.locator('#return-topic').click();
  await expect(discoveryTab).toHaveAttribute('aria-selected', 'true');
  expect(new URL(page.url()).hash).toBe(parent);
  await page.goBack();
  await expect(page.locator('#research-page')).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('a pending workflow read does not hide discovery or replace its page later', async ({
  page,
}) => {
  const state = await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/tasks', async (route) => {
    await gate;
    return route.fallback();
  });
  try {
    await page.goto('/#topic/' + topicId + '?panel=inputs');
    await page.getByRole('tab', { name: '来源发现', exact: true }).click();
    await expect(
      page.getByRole('button', { name: '查看发现任务', exact: true }),
    ).toBeVisible();
    release();
    await expect(
      page.getByRole('tab', { name: '来源发现', exact: true }),
    ).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-topic-management-content]')).toContainText(
      discovery.name,
    );
    expect(state.errors).toEqual([]);
  } finally {
    release();
  }
});

test('a failed operational read is recoverable without rewriting connections', async ({
  page,
}) => {
  const state = await fixture(page);
  let fail = true;
  await page.route('**/api/tasks', (route) =>
    fail
      ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
      : route.fallback(),
  );
  await page.goto('/#topic/' + topicId + '?panel=inputs');
  await expect(page.locator('[data-topic-management-content]')).toContainText(
    '暂时无法读取',
  );
  fail = false;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('.topic-source-row')).toHaveCount(1);
  await page.getByRole('button', { name: '调整关联', exact: true }).click();
  await expect(page.locator('#chat-input')).toHaveValue(new RegExp(topicId));
  await expect(page.locator('#chat-input')).toHaveValue(
    /当前的来源|当前专题的关联/,
  );
  expect(state.errors).toEqual([]);
});

test('all restored operational pages remain accessible in both themes', async ({
  page,
}, info) => {
  await fixture(page);
  await page.goto('/#topic/' + topicId + '?panel=inputs');
  for (const section of ['数据来源', '来源发现', '工作流', '运行记录']) {
    await page.getByRole('tab', { name: section, exact: true }).click();
    const content = page.locator('[data-topic-management-content]');
    await expect(content.locator('.topic-loading')).toHaveCount(0);
    if (section === '工作流')
      await expect(content.locator('.react-flow')).toBeVisible();
    await auditAcrossThemes(page, info, 'restored-' + section);
  }
});

test('the restored graph still opens the editable workflow and returns to its own topic tab', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto('/#topic/' + topicId + '?panel=flows&view=feed');
  const map = page.locator('[data-topic-flow-map]');
  await map.locator('[data-node-label="收集与整理"]').click();
  await map.getByRole('button', { name: '进入工作流', exact: true }).click();
  await expect(page.locator('[data-task-title]')).toHaveText('收集与整理');
  const card = page.locator('#tasks-page .task-card');
  await card.locator('[data-node="organize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  await expect(
    card.getByRole('textbox', { name: '执行代码', exact: true }),
  ).toBeEditable();
  await expect(
    card.getByRole('button', { name: '保存步骤', exact: true }),
  ).toBeVisible();
  await page.locator('#return-topic').click();
  await expect(
    page.getByRole('tab', { name: '工作流', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-topic-flow-map] .react-flow')).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('missing table connections remain unknown until retry restores the upstream source scope', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.route('**/api/topics/' + topicId, (route) =>
    route.fulfill({ json: { topic: { ...topic, taskIds: [tableFlowId] } } }),
  );
  let fail = true;
  await page.route('**/api/tables', (route) =>
    fail
      ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
      : route.fallback(),
  );
  await page.goto('/#topic/' + topicId + '?panel=inputs');
  await expect(page.locator('[data-topic-management-content]')).toContainText(
    '无法确认全部来源范围',
  );
  await expect(
    page.locator('[data-topic-management-content]'),
  ).not.toContainText('未声明直接采集输入');
  fail = false;
  await page
    .locator('.topic-operation-notice')
    .getByRole('button', { name: '重试', exact: true })
    .click();
  await expect(page.locator('.topic-source-row')).toHaveCount(1);
  await expect(page.locator('.topic-source-row')).toContainText(source.name);
  expect(state.errors).toEqual([]);
});

test('reading a long source inventory retains the visible row when management reflows', async ({
  page,
}) => {
  const state = await fixture(page);
  const inventory = Array.from({ length: 30 }, (_, i) => ({
    ...source,
    id: sourceId.slice(0, -4) + String(i).padStart(4, '0'),
    name: '保留阅读的来源 ' + i,
  }));
  await page.route('**/api/{overview,sources/catalog}*', (route) =>
    route.fulfill({ json: { sources: inventory, serverTime: now } }),
  );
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
  await page.setViewportSize({ width: 1440, height: 958 });
  await page.goto('/#topic/' + topicId + '?panel=inputs');
  await expect(page.locator('.topic-source-row')).toHaveCount(30);
  const target = page.locator('.topic-source-row').nth(18);
  await target.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
  });
  await expect
    .poll(async () =>
      target.evaluate(
        (el) =>
          el.getBoundingClientRect().top -
          document
            .querySelector('.topic-management-body')!
            .getBoundingClientRect().top,
      ),
    )
    .toBeLessThan(30);
  // Let the ordinary scroll event capture the reader's current row.
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  await page.setViewportSize({ width: 390, height: 900 });
  await expect(target).toBeInViewport();
  await expect
    .poll(async () =>
      Math.abs(
        await target.evaluate(
          (el) =>
            el.getBoundingClientRect().top -
            document
              .querySelector('.topic-management-body')!
              .getBoundingClientRect().top,
        ),
      ),
    )
    .toBeLessThan(50);
  expect(state.errors).toEqual([]);
});

test('topic-only installation does not enter absent discovery or fetch unavailable source inventories',async({page})=>{
  await fixture(page);
  const unexpected:string[]=[];
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[{id:'topics',title:'专题',requires:[],views:['topic.directory'],state:'enabled'}]}}));
  await page.route(/\/api\/(research\/tasks|sources\/catalog)(\?.*)?$/,route=>{
    unexpected.push(new URL(route.request().url()).pathname);
    return route.fulfill({status:404,json:{error:'APPLICATION_DISABLED'}});
  });
  await page.goto('/#topic/'+topicId+'?panel=discovery');
  const manager=page.locator('#topic-management');
  await expect(manager.locator('[data-manager-refresh]')).toBeVisible();
  await expect(manager.locator('[data-topic-panel="discovery"]')).toHaveCount(0);
  await expect(manager.getByRole('tab',{name:'来源发现'})).toHaveCount(0);
  await expect(manager.getByRole('tab',{name:'工作流'})).toBeVisible();
  expect(unexpected).toEqual([]);
});
