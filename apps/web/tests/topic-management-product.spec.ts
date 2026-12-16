import { test, expect, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
const topicId = 'a1111111-1111-4111-8111-111111111111',
  flowId = 'b2222222-2222-4222-8222-222222222222',
  publishId = 'c3333333-3333-4333-8333-333333333333',
  discoveryId = 'd4444444-4444-4444-8444-444444444444',
  runId = 'e5555555-5555-4555-8555-555555555555';
const at = '2026-12-04T00:00:00Z';
const topic = {
  id: topicId,
  revision: 1,
  name: '专题管理验收',
  objective: '保留完整信息，让日常管理清晰易用。',
  taskIds: [flowId, publishId],
  researchTaskIds: [discoveryId],
  views: [
    {
      id: 'feed',
      title: '精选内容',
      tableId: 'published',
      layout: 'list',
      where: {},
      fields: [{ key: 'title', label: '标题' }],
    },
  ],
  page: {
    html: '<main><h1>我的内容画布</h1></main>',
    css: 'main{padding:32px}',
  },
};
const flows = [
  {
    id: flowId,
    revision: 1,
    name: '收集原始信息',
    description: '核对来源并保留原始证据',
    enabled: true,
    nodeCount: 1,
    onCollection: { sourceIds: [], contentKinds: ['document'] },
    dataFlow: { inputs: [], outputs: ['organized'] },
    lastRun: { id: runId, status: 'failed', startedAt: at },
  },
  {
    id: publishId,
    revision: 1,
    name: '整理专题内容',
    description: '生成可阅读的专题结果',
    enabled: true,
    nodeCount: 1,
    onTable: { tableId: 'organized' },
    dataFlow: { inputs: ['organized'], outputs: ['published'] },
    lastRun: { id: runId, status: 'succeeded', startedAt: at },
  },
];
const sources = Array.from({ length: 130 }, (_, index) => ({
  id: 'f6666666-6666-4666-8666-' + String(index).padStart(12, '0'),
  name: '来源 ' + String(index + 1).padStart(3, '0'),
  url: 'https://source-' + index + '.example/feed',
  type: 'rss',
  enabled: index % 3 !== 0,
  running: false,
  lastSuccessAt: at,
  lastRun: {
    id: runId,
    status: index % 4 === 0 ? 'failed' : 'succeeded',
    startedAt: at,
  },
  description: '原始发布渠道',
  updatedAt: at,
}));
async function fixture(
  page: Page,
  options: {
    holdCounts?: boolean;
    language?: 'zh' | 'en';
    emptyWorkflows?: boolean;
  } = {},
) {
  const catalog = structuredClone(sources);
  const workflowEntries = options.emptyWorkflows ? [] : structuredClone(flows);
  const requests: { path: string; query: URLSearchParams }[] = [];
  let release!: () => void;
  const counts = new Promise<void>((resolve) => (release = resolve));
  let fail = false;
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    requests.push({ path: url.pathname, query: url.searchParams });
    const json = (value: unknown) => route.fulfill({ json: value });
    if (url.pathname === '/api/settings')
      return json({ language: options.language ?? 'zh' });
    if (url.pathname === '/api/sources/catalog')
      return fail
        ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
        : json({ sources: catalog, serverTime: at });
    if (url.pathname === '/api/sources/metrics') {
      if (options.holdCounts) await counts;
      return json({
        items: (url.searchParams.get('ids') ?? '').split(',').map((id) => ({
          id,
          itemCount: sources.findIndex((source) => source.id === id) + 100,
          recentItemCount: 1,
        })),
      });
    }
    if (url.pathname === '/api/overview' && url.searchParams.has('sourceId'))
      return json({
        sources: catalog
          .filter((source) => source.id === url.searchParams.get('sourceId'))
          .map((source) => ({ ...source, itemCount: 100, recentItemCount: 1 })),
        serverTime: at,
      });
    if (/\/sources\/[^/]+\/(items|runs|repairs)$/.test(url.pathname))
      return json([]);
    if (url.pathname === '/api/overview')
      return route.fulfill({
        status: 503,
        json: { error: 'FULL_OVERVIEW_SHOULD_NOT_BLOCK_TOPIC_MANAGEMENT' },
      });
    if (url.pathname === '/api/topics')
      return json({ items: [{ ...topic, viewCount: 1 }] });
    if (url.pathname === '/api/topics/' + topicId) return json({ topic });
    if (url.pathname === '/api/tasks') return json({ items: workflowEntries });
    if (url.pathname === '/api/tasks/' + flowId)
      return json({
        task: {
          id: flowId,
          revision: workflowEntries[0].revision,
          definition: {
            ...workflowEntries[0],
            nodes: Array.from(
              { length: workflowEntries[0].nodeCount },
              (_, index) => ({
                id: 'collect-' + index,
                name: '核对来源',
                dependsOn: [],
                tools: [],
                tables: [],
                mcp: [],
                code: 'export default async function(){return null;}',
              }),
            ),
          },
        },
        runs: [],
      });
    if (url.pathname === '/api/research/tasks')
      return json({
        items: [
          {
            id: discoveryId,
            name: '持续寻找渠道',
            enabled: true,
            mode: 'find',
            intervalSeconds: 86400,
            nextRunAt: at,
            lastRun: { status: 'succeeded', startedAt: at },
          },
        ],
      });
    if (url.pathname === '/api/tables')
      return json({
        items: [
          { id: 'organized', title: '整理后的信息', publisherTaskId: flowId },
          { id: 'published', title: '专题输出', publisherTaskId: publishId },
        ],
      });
    return json({ items: [] });
  });
  await page.goto('/#topic/' + topicId + '?panel=inputs&view=feed');
  return {
    requests,
    catalog,
    workflows: workflowEntries,
    release,
    fail: () => (fail = true),
    recover: () => (fail = false),
  };
}
const tab = (page: Page, name: string) =>
  page.getByRole('tab', { name, exact: true });

for (const [width, height] of [
  [320, 650],
  [390, 844],
  [768, 1024],
  [1024, 768],
  [1638, 978],
  [2048, 1022],
  [3840, 2160],
])
  test(`topic graph fills its workspace and owns its controls at ${width}x${height}`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height });
    await fixture(page);
    await tab(page, '工作流').click();
    const map = page.locator('[data-topic-flow-map]');
    await expect(map.locator('[data-canvas-fit]')).toBeEnabled();
    await expect(
      page.getByRole('button', { name: /^(添加|新建)工作流$/ }),
    ).toHaveCount(0);
    await expect
      .poll(() =>
        map.evaluate((el) => {
          const body = el
            .closest('.topic-management-body')!
            .getBoundingClientRect();
          const bounds = el.getBoundingClientRect();
          return Math.max(
            Math.abs(bounds.bottom - body.bottom + 8),
            Math.abs(bounds.top - body.top - 8),
          );
        }),
      )
      .toBeLessThan(2);
    const viewport = map.locator('.flow-viewport');
    for (const control of [
      page.locator('[data-topic-flow-mode=map]'),
      page.locator('[data-topic-flow-mode=list]'),
      map.locator('[data-map-relations]'),
      map.locator('[data-map-refresh]'),
      map.locator('[data-canvas-fit]'),
    ]) {
      await expect(control).toBeVisible();
      const frame = (await viewport.boundingBox())!;
      const box = (await control.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(frame.x);
      expect(box.y).toBeGreaterThanOrEqual(frame.y);
      expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width);
      expect(box.y + box.height).toBeLessThanOrEqual(frame.y + frame.height);
      expect(
        await control.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
          );
        }),
      ).toBe(true);
    }
    if (width === 2048)
      await page.screenshot({
        path: info.outputPath('topic-graph-full-workspace.png'),
      });
    await map.locator('[data-map-relations]').click();
    await expect(map.locator('[data-canvas-fit]')).toBeEnabled();
    await expect(
      map.locator('.flow-viewport > [data-flow-toolbar]'),
    ).toHaveCount(1);
    const camera = map.locator('.react-flow__viewport');
    const position = await camera.getAttribute('style');
    await page.locator('[data-topic-flow-mode=list]').click();
    await expect(page.locator('[data-topic-flow-list]')).toBeVisible();
    await page.locator('[data-topic-flow-mode=map]').click();
    await expect(camera).toHaveAttribute('style', position!);
    await map.locator('[data-map-refresh]').click();
    await expect(map.locator('[data-canvas-fit]')).toBeEnabled();
    await expect(
      map.locator('.flow-viewport > [data-flow-toolbar]'),
    ).toHaveCount(1);
  });

for (const width of [1280, 2048])
  test(`links render and the canvas pans through the gap between floating controls at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 1022 });
    await fixture(page);
    await tab(page, '工作流').click();
    const map = page.locator('[data-topic-flow-map]');
    await expect(map.locator('[data-canvas-fit]')).toBeEnabled();
    const viewport = map.locator('.flow-viewport');
    expect((await map.locator('.react-flow').boundingBox())!.y).toBeCloseTo(
      (await viewport.boundingBox())!.y,
      0,
    );
    const left = (await page
      .locator('[data-topic-flow-mode=list]')
      .boundingBox())!;
    const right = (await map.locator('[data-map-relations]').boundingBox())!;
    const gap = {
      x: (left.x + left.width + right.x) / 2,
      y: left.y + left.height / 2,
    };
    const edge = map
      .locator(
        `[data-flow-from="task:${flowId}"][data-flow-to="task:${publishId}"] .react-flow__edge-path`,
      )
      .first();
    const edgePoint = () =>
      edge.evaluate((element) => {
        const path = element as SVGPathElement;
        const point = path
          .getPointAtLength(path.getTotalLength() / 2)
          .matrixTransform(path.getScreenCTM()!);
        return { x: point.x, y: point.y };
      });
    const before = await edgePoint();
    const start = await map.locator('.react-flow__pane').evaluate((el) => {
      const r = el.getBoundingClientRect();
      for (const y of [0.8, 0.65, 0.5])
        for (const x of [0.5, 0.8, 0.2]) {
          const point = { x: r.x + r.width * x, y: r.y + r.height * y };
          if (document.elementFromPoint(point.x, point.y) === el) return point;
        }
      throw new Error('No visible canvas background for panning');
    });
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(
      start.x + gap.x - before.x,
      start.y + gap.y - before.y,
      { steps: 12 },
    );
    await page.mouse.up();
    await expect
      .poll(async () => Math.abs((await edgePoint()).y - gap.y))
      .toBeLessThan(2);
    expect(
      await edge.evaluate((el) => {
        const path = el as SVGPathElement;
        const point = path
          .getPointAtLength(path.getTotalLength() / 2)
          .matrixTransform(path.getScreenCTM()!);
        return el
          .closest('.flow-edge')!
          .contains(document.elementFromPoint(point.x, point.y));
      }),
    ).toBe(true);
    await page.screenshot({
      path: info.outputPath('curve-visible-between-controls.png'),
    });
    const camera = map.locator('.react-flow__viewport');
    const position = await camera.getAttribute('style');
    await page.mouse.move(gap.x, gap.y + 18);
    await page.mouse.down();
    await page.mouse.move(gap.x + 35, gap.y + 30, { steps: 5 });
    await page.mouse.up();
    await expect(camera).not.toHaveAttribute('style', position!);
    for (const control of [
      page.locator('[data-topic-flow-mode=map]'),
      page.locator('[data-topic-flow-mode=list]'),
      map.locator('[data-map-relations]'),
      map.locator('[data-map-refresh]'),
    ])
      expect(
        await control.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
          );
        }),
      ).toBe(true);
  });

test.describe('touch topic graph', () => {
  test.use({ hasTouch: true });
  for (const width of [320, 390])
    test(`touch controls and the first processing node remain reachable at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await fixture(page);
      await tab(page, '工作流').click();
      const map = page.locator('[data-topic-flow-map]');
      await expect(map.locator('[data-canvas-fit]')).toBeEnabled();
      expect(
        await page.evaluate(() => matchMedia('(pointer: coarse)').matches),
      ).toBe(true);
      for (const selector of [
        '[data-map-relations]',
        '[data-map-refresh]',
        '[data-canvas-fit]',
      ]) {
        const control = map.locator(selector);
        const bounds = (await control.boundingBox())!;
        expect(bounds.height).toBeGreaterThanOrEqual(44);
        expect(
          await control.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return el.contains(
              document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
            );
          }),
        ).toBe(true);
      }
      await map.locator('[data-flow-node="task:' + flowId + '"]').click();
      await expect(map.locator('[data-map-inspector]')).toContainText(
        '核对来源并保留原始证据',
      );
    });
});

for (const emptyWorkflows of [false, true])
  test(`workflow orchestration uses topic AI conversation with ${emptyWorkflows ? 'empty' : 'existing'} workflows`, async ({
    page,
  }) => {
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') writes.push(request.url());
    });
    await fixture(page, { emptyWorkflows });
    await tab(page, '工作流').click();
    await expect(
      page.getByRole('button', { name: /^(添加|新建)工作流$/ }),
    ).toHaveCount(0);
    await page.getByRole('button', { name: '让 AI 调整', exact: true }).click();
    await expect(page.locator('#chat-input')).toHaveValue(new RegExp(topicId));
    await expect(page.locator('#chat-input')).toHaveValue(/工作流/);
    expect(writes).toEqual([]);
  });

test.describe('compact source reading priority', () => {
  test.use({ hasTouch: true });
  for (const language of ['zh', 'en'] as const)
    test(`${language} source scope stays available without displacing the phone source list`, async ({
      page,
    }) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.setViewportSize({ width: 390, height: 844 });
      const state = await fixture(page, { language });
      const disclosure = page.locator('.topic-input-scope-disclosure');
      const summary = disclosure.locator('summary');
      await expect(summary).toBeVisible();
      await expect(disclosure).not.toHaveAttribute('open');
      const first = page.locator('.topic-source-row').first();
      await expect(first).toBeVisible();
      expect((await first.boundingBox())!.y).toBeLessThan(844 * 0.7);
      await summary.focus();
      await summary.press('Enter');
      await expect(disclosure).toHaveAttribute('open', '');
      await expect(disclosure.locator('[data-topic-workflow]')).toContainText(
        '收集原始信息',
      );
      state.catalog[0]!.name = '刷新后仍保留输入范围';
      await page.locator('[data-topic-refresh]').click();
      await expect(first).toContainText('刷新后仍保留输入范围');
      await expect(disclosure).toHaveAttribute('open', '');
      await summary.focus();
      await summary.press('Enter');
      await expect(disclosure).not.toHaveAttribute('open');
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect(disclosure).not.toHaveAttribute('open');
      await summary.press('Enter');
      await expect(disclosure.locator('[data-topic-workflow]')).toBeVisible();
      expect(
        state.requests.filter(
          (request) => request.path === '/api/sources/catalog',
        ).length,
      ).toBeGreaterThan(1);
    });

  test('wide source management shows its declared input scope on first entry', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await fixture(page);
    await expect(page.locator('.topic-input-scope-disclosure')).toHaveAttribute(
      'open',
      '',
    );
    await expect(
      page.locator('.topic-input-scope [data-topic-workflow]'),
    ).toBeVisible();
  });

  for (const language of ['zh', 'en'] as const)
    test(`${language} landscape source management keeps touch controls usable and scope optional`, async ({
      page,
    }) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.setViewportSize({ width: 844, height: 390 });
      await fixture(page, { language });
      const scope = page.locator('.topic-input-scope-disclosure');
      await expect(scope).not.toHaveAttribute('open');
      for (const button of await page
        .locator(
          '.topic-manager-heading-actions .button, .topic-management-tabs [role="tab"], .topic-section-actions .button',
        )
        .all()) {
        const rect = (await button.boundingBox())!;
        expect(rect.height).toBeGreaterThanOrEqual(44);
        expect(rect.width).toBeGreaterThanOrEqual(44);
        expect(rect.y).toBeGreaterThanOrEqual(0);
        expect(rect.y + rect.height).toBeLessThanOrEqual(390);
        expect(
          await button.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return el.contains(
              document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
            );
          }),
        ).toBe(true);
      }
      const search = page.locator('[data-topic-source-search]');
      await search.fill('来源 129');
      await expect(page.locator('.topic-source-row')).toHaveCount(1);
      const source = page.locator('.topic-source-row');
      await source.scrollIntoViewIfNeeded();
      await expect(source).toBeInViewport();
      await expect(source).toContainText('来源 129');
      const summary = scope.locator('summary');
      await summary.focus();
      await summary.press('Enter');
      await expect(scope.locator('[data-topic-workflow]')).toBeVisible();
      await summary.press('Enter');
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect(scope).not.toHaveAttribute('open');
      await expect(search).toHaveValue('来源 129');
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
      ).toBe(false);
    });
});

test('source navigation is usable without exact counters and never requests the full global overview', async ({
  page,
}) => {
  const state = await fixture(page, { holdCounts: true });
  try {
    await expect(page.locator('.topic-source-row')).toHaveCount(50);
    await expect(page.locator('[data-source-item-count]').first()).toHaveText(
      '…',
    );
    await tab(page, '来源发现').click();
    await expect(
      page.getByRole('button', { name: '查看发现任务', exact: true }),
    ).toBeVisible();
    await tab(page, '工作流').click();
    await expect(
      page.locator('[data-topic-flow-map] .react-flow'),
    ).toBeVisible();
    await tab(page, '运行记录').click();
    await expect(page.locator('.topic-activity-row')).toHaveCount(50);
    expect(
      state.requests.filter((request) => request.path === '/api/overview'),
    ).toHaveLength(0);
    expect(
      state.requests.filter(
        (request) =>
          request.path.includes('/tables/') && request.path.endsWith('/rows'),
      ),
    ).toHaveLength(0);
    state.release();
    await tab(page, '数据来源').click();
    await expect(page.locator('[data-source-item-count]').first()).toHaveText(
      '100',
    );
  } finally {
    state.release();
  }
});

test('all source rows remain searchable and pageable with counters scoped to at most one visible page', async ({
  page,
}) => {
  const state = await fixture(page);
  await expect(page.locator('.topic-source-row')).toHaveCount(50);
  await expect(page.locator('[data-source-item-count]').first()).toHaveText(
    '100',
  );
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(page.locator('.topic-source-row').first()).toContainText(
    '来源 051',
  );
  await page
    .getByRole('searchbox', { name: '搜索本专题来源' })
    .fill('来源 130');
  await expect(page.locator('.topic-source-row')).toHaveCount(1);
  await expect(page.locator('.topic-source-row')).toContainText('来源 130');
  await expect(page.locator('[data-source-item-count]')).toHaveText('229');
  expect(
    state.requests
      .filter((request) => request.path === '/api/sources/metrics')
      .every(
        (request) => (request.query.get('ids') ?? '').split(',').length <= 50,
      ),
  ).toBe(true);
});

test('tab switches retain mounted pages, filters, scroll and the map instead of repeating reads', async ({
  page,
}) => {
  const state = await fixture(page);
  await expect(page.locator('.topic-source-row')).toHaveCount(50);
  await page.getByRole('searchbox', { name: '搜索本专题来源' }).fill('来源 01');
  const source = await page
    .locator('.topic-source-row')
    .first()
    .elementHandle();
  await tab(page, '工作流').click();
  await expect(page.locator('[data-topic-flow-map] .react-flow')).toBeVisible();
  const canvas = await page
    .locator('[data-topic-flow-map] .react-flow')
    .elementHandle();
  await tab(page, '数据来源').click();
  await expect(
    page.getByRole('searchbox', { name: '搜索本专题来源' }),
  ).toHaveValue('来源 01');
  expect(await source!.evaluate((node) => node.isConnected)).toBe(true);
  await tab(page, '工作流').click();
  expect(await canvas!.evaluate((node) => node.isConnected)).toBe(true);
  const listRead = state.requests.filter(
    (request) => request.path === '/api/tasks',
  ).length;
  await tab(page, '来源发现').click();
  await tab(page, '工作流').click();
  expect(
    state.requests.filter((request) => request.path === '/api/tasks').length,
  ).toBe(listRead);
  expect(
    state.requests.filter((request) => request.path === '/api/sources/catalog')
      .length,
  ).toBeLessThanOrEqual(2);
});

test('workflow presentations retain the complete diagram and provide readable purposes and direct edit destinations', async ({
  page,
}) => {
  await fixture(page);
  await tab(page, '工作流').click();
  await expect(page.locator('[data-topic-flow-map] .react-flow')).toBeVisible();
  const canvas = await page
    .locator('[data-topic-flow-map] .react-flow')
    .elementHandle();
  await page.getByRole('button', { name: '流程列表', exact: true }).click();
  await expect(page.locator('[data-topic-flow-list]')).toContainText(
    '核对来源并保留原始证据',
  );
  await page
    .locator('[data-topic-flow-list]')
    .getByRole('button', { name: '打开流程', exact: true })
    .first()
    .click();
  await expect(page.locator('[data-task-title]')).toHaveText('收集原始信息');
  await page.locator('#return-topic').click();
  await expect(page.locator('[data-topic-flow-list]')).toBeVisible();
  await page.getByRole('button', { name: '关系图', exact: true }).click();
  expect(await canvas!.evaluate((node) => node.isConnected)).toBe(true);
});

test('activity supports owner-relevant outcome and type filters without discarding complete history links', async ({
  page,
}) => {
  await fixture(page);
  await tab(page, '运行记录').click();
  await expect(page.locator('.topic-activity-row')).toHaveCount(50);
  await page.getByLabel('运行类型', { exact: true }).selectOption('workflow');
  await expect(page.locator('.topic-activity-row')).toHaveCount(2);
  await page.getByLabel('运行结果', { exact: true }).selectOption('attention');
  await expect(page.locator('.topic-activity-row')).toHaveCount(1);
  await expect(page.locator('.topic-activity-row')).toContainText(
    '收集原始信息',
  );
  await expect(
    page.locator(
      '[data-topic-workflow="' + flowId + '"][data-topic-run="' + runId + '"]',
    ),
  ).toHaveCount(2);
  await tab(page, '数据来源').click();
  await tab(page, '运行记录').click();
  await expect(page.getByLabel('运行结果', { exact: true })).toHaveValue(
    'attention',
  );
});

test('a failed refresh retains usable source data and an explicit recovery action', async ({
  page,
}) => {
  const state = await fixture(page);
  await expect(page.locator('.topic-source-row')).toHaveCount(50);
  state.fail();
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(page.locator('.topic-source-row')).toHaveCount(50);
  await expect(page.locator('[data-topic-session-status]')).toContainText(
    '部分数据暂不可用',
  );
  state.recover();
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(page.locator('[data-topic-session-status]')).toContainText(
    '读取于',
  );
});

for (const width of [320, 390, 768, 1920, 3840])
  test(`the complete management flow is usable at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 958 });
    await fixture(page);
    await expect(page.locator('.topic-source-row')).toHaveCount(50);
    await expect(page.locator('[data-source-item-count]').first()).toHaveText(
      '100',
    );
    await expect(
      page
        .locator('.topic-source-row')
        .first()
        .locator(':scope > :nth-child(3)'),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath('sources-' + width + '.png'),
    });
    for (const name of ['来源发现', '工作流', '运行记录', '概览']) {
      await tab(page, name).click();
      if (name === '工作流')
        await expect(
          page.locator('[data-topic-flow-map] .react-flow'),
        ).toBeVisible();
      if ([390, 1920].includes(width))
        await page.screenshot({
          path: info.outputPath(name + '-' + width + '.png'),
        });
      expect(
        await page
          .locator('#topic-management')
          .evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
      await expect(page.locator('#topics-page')).toBeHidden();
    }
    await page.getByRole('button', { name: '返回内容', exact: true }).click();
    await expect(
      page
        .frameLocator('.topic-custom-page')
        .getByRole('heading', { name: '我的内容画布' }),
    ).toBeVisible();
  });

test('the redesigned source, workflow and activity states stay accessible in both themes', async ({
  page,
}, info) => {
  await fixture(page);
  await expect(page.locator('[data-source-item-count]').first()).toHaveText(
    '100',
  );
  for (const name of ['数据来源', '工作流', '运行记录']) {
    await tab(page, name).click();
    if (name === '工作流')
      await expect(
        page.locator('[data-topic-flow-map] .react-flow'),
      ).toBeVisible();
    await auditAcrossThemes(page, info, 'product-' + name);
  }
});

test('returning from a source detail revalidates changed state without losing the source filter', async ({
  page,
}) => {
  const state = await fixture(page);
  await expect(page.locator('.topic-source-row')).toHaveCount(50);
  await page
    .getByRole('searchbox', { name: '搜索本专题来源' })
    .fill('来源 002');
  await page.locator('.topic-source-row').click();
  await expect(page.locator('.source-identity h2')).toHaveText('来源 002');
  state.catalog[1].enabled = false;
  await page.locator('#return-topic').click();
  await expect(
    page.getByRole('searchbox', { name: '搜索本专题来源' }),
  ).toHaveValue('来源 002');
  await expect(page.locator('.topic-source-row')).toContainText('已暂停');
});

test('a changed workflow revision is reflected when returning from its detail', async ({
  page,
}) => {
  const state = await fixture(page);
  await tab(page, '工作流').click();
  await page
    .locator('[data-topic-flow-map] [data-node-label="收集原始信息"]')
    .click();
  await page
    .locator('[data-topic-flow-map]')
    .getByRole('button', { name: '进入工作流', exact: true })
    .click();
  await expect(page.locator('[data-task-title]')).toHaveText('收集原始信息');
  state.workflows[0].revision = 2;
  state.workflows[0].nodeCount = 2;
  await page.locator('#return-topic').click();
  await expect(
    page.locator(
      '[data-topic-flow-map] [data-flow-node="task:' + flowId + '"]',
    ),
  ).toContainText(/2\s*步/);
});

for (const [section, action, intent] of [
  ['数据来源', '添加来源', '添加信息来源'],
  ['来源发现', '添加发现任务', '来源发现任务'],
] as const)
  test(`${section} provides a contextual creation draft without a hidden automatic write`, async ({
    page,
  }) => {
    const posts: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') posts.push(request.url());
    });
    await fixture(page);
    await tab(page, section).click();
    await page.getByRole('button', { name: action, exact: true }).click();
    await expect(page.locator('#chat-input')).toHaveValue(new RegExp(topicId));
    await expect(page.locator('#chat-input')).toHaveValue(new RegExp(intent));
    expect(posts).toEqual([]);
  });
