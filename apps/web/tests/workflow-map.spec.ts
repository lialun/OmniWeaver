import { auditAcrossThemes } from './accessibility-check';
import { test, expect, type Page } from '@playwright/test';
import { openNavigation } from './navigation';
const a = '11111111-1111-4111-8111-111111111111',
  b = '22222222-2222-4222-8222-222222222222',
  c = '33333333-3333-4333-8333-333333333333',
  topicId = '44444444-4444-4444-8444-444444444444';
const topic = {
  id: topicId,
  name: '技术观察',
  objective: '跟踪公开进展',
  taskIds: [b],
  views: [
    {
      id: 'feed',
      title: '最新动态',
      tableId: 'published',
      layout: 'list',
      fields: [{ key: 'title', label: '标题' }],
      where: {},
    },
  ],
  revision: 1,
  researchTaskIds: [],
  viewCount: 1,
};
const tasks = [
  {
    id: a,
    name: '原始内容整理',
    description: '保留出处并整理成结构化条目',
    enabled: true,
    onCollection: { sourceIds: [], contentKinds: ['document'] },
    nodeCount: 3,
    revision: 1,
    lastRun: {
      id: '55555555-5555-4555-8555-555555555555',
      status: 'succeeded',
      startedAt: '2026-11-29T08:00:00Z',
    },
  },
  {
    id: b,
    name: '专题发布',
    description: '筛选后发布到专题内容',
    enabled: true,
    onTable: { tableId: 'organized', operations: ['put'], batchSize: 5 },
    nodeCount: 1,
    revision: 1,
    topic: { id: topicId, name: '技术观察' },
    lastRun: { status: 'running' },
  },
  {
    id: c,
    name: '独立的其他工作流',
    description: '与此专题无关',
    enabled: false,
    nodeCount: 1,
    revision: 1,
  },
];
const tables = [
  { id: 'organized', title: '整理后的条目', publisherTaskId: a },
  { id: 'published', title: '专题发布内容', publisherTaskId: b },
  { id: 'reference', title: '参考资料' },
];
async function fixture(page: Page, failTables = false) {
  let failing = failTables;
  const currentTasks = structuredClone(tasks);
  const requests: string[] = [],
    errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/api/**', (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    requests.push(req.method() + ' ' + path);
    const json = (v: unknown) => route.fulfill({ json: v });
    if (path === '/api/settings') return json({ language: 'zh' });
    if (path === '/api/overview' || path === '/api/sources/catalog')
      return json({ sources: [], serverTime: '2026-11-29T08:00:00Z' });
    if (path === '/api/tasks') return json({ items: currentTasks });
    const task = currentTasks.find((t) => path === '/api/tasks/' + t.id);
    if (task) {
      const definition = {
        ...task,
        intervalSeconds: 600,
        timeoutSeconds: 600,
        input: null,
        datasets: task.id === a ? [{ name: 'archive', title: '原文归档' }] : [],
        nodes: (task.id === a
          ? [
              {
                id: 'read',
                name: '读取输入',
                dependsOn: [],
                outputFields: ['items'],
              },
              {
                id: 'clean',
                name: '整理文字',
                dependsOn: ['read'],
                outputFields: ['documents'],
              },
              {
                id: 'metadata',
                name: '整理元数据',
                dependsOn: ['read'],
                outputFields: ['sources'],
              },
            ]
          : [
              {
                id: 'publish',
                name: '发布内容',
                dependsOn: [],
                outputFields: ['published'],
              },
            ]
        ).map((n) => ({
          ...n,
          description: '处理完整输入并保留出处',
          code: 'export default async function(){return {published:1};}',
          tools: [],
          mcp: [],
          timeoutSeconds: 60,
          tables: [{ id: 'reference', access: 'read' }],
        })),
      };
      return json({ task: { id: task.id, revision: 1, definition }, runs: [] });
    }
    if (path === '/api/tables')
      return failing
        ? route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } })
        : json({ items: tables });
    if (
      path === '/api/tables/published/rows' ||
      path === '/api/tables/organized/rows'
    )
      return json({
        items: [
          { key: 'one', value: { title: '已发布的示例内容' }, version: '1' },
        ],
        nextOffset: null,
      });
    if (path === '/api/topics') return json({ items: [topic] });
    if (path === '/api/topics/' + topicId) return json({ topic });
    return json({ items: [] });
  });
  return {
    errors,
    requests,
    tasks: currentTasks,
    recover: () => {
      failing = false;
    },
    complete: () => {
      currentTasks[1].lastRun!.status = 'succeeded';
    },
  };
}
async function openOverview(page: Page) {
  await page.goto('/#tasks');
  await page.locator('[data-workspace-map] [data-map-relations]').click();
  await expect(page.locator('[data-workspace-map] .kind-workflow')).toHaveCount(
    3,
  );
}

for (const [width, height] of [
  [320, 650],
  [390, 844],
  [768, 1024],
  [1024, 768],
  [1440, 900],
  [2112, 1567],
  [3840, 2160],
])
  test(`the global graph fills the available workspace at ${width}x${height}`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height });
    await fixture(page);
    await page.goto('/#tasks');
    const map = page.locator('[data-workspace-map]');
    await expect(map.locator('[data-canvas-fit]')).toBeEnabled();
    const bottomGap = () =>
      map.evaluate((el) => {
        const content = el.closest('.content')!;
        return Math.abs(
          innerHeight -
            parseFloat(getComputedStyle(content).paddingBottom) -
            el.getBoundingClientRect().bottom,
        );
      });
    await expect.poll(bottomGap).toBeLessThan(2);
    const viewport = map.locator('.flow-viewport');
    const before = (await viewport.boundingBox())!;
    expect(before.width).toBeGreaterThan(
      width < 901 ? width - 45 : width - 225,
    );
    expect(before.height).toBeGreaterThanOrEqual(260);
    const legend = (await map.locator('.workflow-map-legend').boundingBox())!;
    expect(before.y + before.height).toBeCloseTo(legend.y, 0);
    if (height > 1200) expect(before.height).toBeGreaterThan(1000);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    if (width === 2112)
      await page.screenshot({
        path: info.outputPath('full-height-global-map.png'),
      });
    await map.locator(`[data-flow-node="task:${a}"]`).click();
    await expect(map.locator('[data-map-inspector]')).toBeVisible();
    if (width >= 1024) {
      await expect.poll(bottomGap).toBeLessThan(2);
      expect((await viewport.boundingBox())!.height).toBeCloseTo(
        before.height,
        0,
      );
    }
    await map.locator('[data-map-clear]').click();
    await expect.poll(bottomGap).toBeLessThan(2);
  });

test('resizing a tall graph keeps its camera and short-screen controls usable', async ({
  page,
}) => {
  await fixture(page);
  await page.setViewportSize({ width: 2112, height: 1567 });
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await expect(map.locator('[data-canvas-fit]')).toBeEnabled();
  const viewport = map.locator('.flow-viewport');
  const before = (await viewport.boundingBox())!.height;
  await viewport.focus();
  await viewport.press('ArrowRight');
  const camera = map.locator('.react-flow__viewport');
  const position = await camera.getAttribute('style');
  await page.setViewportSize({ width: 2112, height: 1800 });
  await expect
    .poll(async () => (await viewport.boundingBox())!.height)
    .toBeGreaterThan(before + 200);
  await expect(camera).toHaveAttribute('style', position!);
  await page.setViewportSize({ width: 390, height: 450 });
  for (const control of [
    '[data-canvas-fit]',
    '[data-canvas-in]',
    '[data-map-relations]',
  ]) {
    const button = map.locator(control);
    await button.scrollIntoViewIfNeeded();
    const bounds = (await button.boundingBox())!;
    expect(bounds.y).toBeGreaterThanOrEqual(56);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(451);
    await button.click();
  }
});

for (const touch of [false, true])
  test.describe(`${touch ? 'touch' : 'pointer'} initial map`, () => {
    test.use({ hasTouch: touch });
    for (const width of [320, 390, 1512])
      test(`initial workflow map exposes readable processing and retains its camera on return at ${width}px`, async ({
        page,
      }, info) => {
        await page.setViewportSize({ width, height: 900 });
        const state = await fixture(page);
        await page.goto('/#tasks');
        const map = page.locator('[data-workspace-map]');
        const first = map.locator(`[data-flow-node="task:${a}"]`);
        await expect(first).toBeVisible();
        await expect
          .poll(() =>
            first.evaluate((node) => {
              const rect = node.getBoundingClientRect(),
                frame = node.closest('.flow-viewport')!.getBoundingClientRect();
              const x = rect.x + rect.width / 2,
                y = rect.y + rect.height / 2;
              const nav = node
                .closest('[data-map-canvas]')!
                .querySelector('[data-flow-toolbar]')
                ?.getBoundingClientRect();
              const controls = node
                .closest('[data-map-canvas]')!
                .querySelector('.flow-canvas-controls')!
                .getBoundingClientRect();
              return (
                rect.width >= 180 &&
                rect.top >= Math.max(56, frame.top, nav?.bottom ?? 0) &&
                rect.bottom <= Math.min(innerHeight, controls.top) &&
                x >= frame.left &&
                x <= frame.right &&
                node.contains(document.elementFromPoint(x, y))
              );
            }),
          )
          .toBe(true);
        await expect(map.locator('[data-map-inspector]')).toBeHidden();
        await expect(
          map.locator('[aria-pressed=true][data-flow-node]'),
        ).toHaveCount(0);
        await page.screenshot({
          path: info.outputPath(`initial-processing-${width}.png`),
        });
        await first.click();
        await expect(first).toHaveAttribute('aria-pressed', 'true');
        const viewport = map.locator('.react-flow__viewport');
        const camera = await viewport.getAttribute('style');
        await map
          .getByRole('button', { name: '进入工作流', exact: true })
          .click();
        await expect(page.locator('[data-task-flow] .task-node')).toHaveCount(
          3,
        );
        await page.locator('[data-workspace-mode=map]').click();
        await expect(first).toHaveAttribute('aria-pressed', 'true');
        await expect(viewport).toHaveAttribute('style', camera!);
        expect(state.errors).toEqual([]);
        expect(
          state.requests.every((request) => request.startsWith('GET ')),
        ).toBe(true);
      });
  });
for (const width of [390, 1512])
  test(`explicit workflow context wins over initial chain positioning at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const state = await fixture(page);
    await page.goto('/#tasks');
    const map = page.locator('[data-workspace-map]');
    const selected = map.locator(`[data-flow-node="task:${c}"]`);
    await selected.press('Enter');
    await map.getByRole('button', { name: '进入工作流', exact: true }).click();
    await page.locator('[data-task-flow] [data-action=relations]').click();
    await expect(selected).toHaveAttribute('aria-pressed', 'true');
    await expect(map.locator(`[data-flow-node="task:${a}"]`)).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect
      .poll(() =>
        selected.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          return (
            rect.width >= 180 &&
            node.contains(
              document.elementFromPoint(
                rect.x + rect.width / 2,
                rect.y + rect.height / 2,
              ),
            )
          );
        }),
      )
      .toBe(true);
    expect(state.requests.every((request) => request.startsWith('GET '))).toBe(
      true,
    );
    expect(state.errors).toEqual([]);
  });

test('late workflow declarations preserve an explicit camera choice', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tasks/' + a, async (route) => {
    await gate;
    await route.fallback();
  });
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  const first = map.locator(`[data-flow-node="task:${a}"]`);
  await expect
    .poll(() =>
      first.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return node.contains(
          document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          ),
        );
      }),
    )
    .toBe(true);
  await map.getByRole('button', { name: '原始比例', exact: true }).click();
  await expect(map.locator('[data-canvas-scale]')).toHaveText('100%');
  const viewport = map.locator('.react-flow__viewport');
  const camera = await viewport.getAttribute('style');
  const response = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/tasks/' + a,
  );
  release();
  await (await response).finished();
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  await expect(viewport).toHaveAttribute('style', camera!);
  await expect(map.locator('[data-canvas-scale]')).toHaveText('100%');
  await expect(map.locator('[data-map-inspector]')).toBeHidden();
  expect(state.requests.every((request) => request.startsWith('GET '))).toBe(
    true,
  );
  expect(state.errors).toEqual([]);
});

async function openMap(page: Page) {
  await openOverview(page);
  await page
    .locator('[data-workspace-map]')
    .getByLabel('关系图范围')
    .selectOption(topicId);
  await expect(page.locator('[data-workspace-map] .kind-workflow')).toHaveCount(
    2,
  );
}
async function findNode(page: Page, name: string) {
  const map = page.locator('[data-workspace-map]');
  const node = map.locator(
    `[data-flow-node][data-node-label="${name}"], [data-flow-node][data-node-label^="${name} · "]`,
  );
  await node.first().evaluate((el: HTMLElement) => el.click());
}

test('a shared article library ends the platform graph and starts each topic independently', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[0], { scope: 'platform' });
  await page.route('**/api/tables', (route) =>
    route.fulfill({
      json: {
        items: tables.map((table) =>
          table.id === 'organized' ? { ...table, title: '文章库' } : table,
        ),
      },
    }),
  );
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  const scope = map.getByLabel('关系图范围');
  const output = map.locator('[data-flow-node="table:organized"]');
  const input = map.locator(`[data-flow-node="start:${b}"]`);
  const direct = map.locator(
    `[data-flow-from="task:${a}"][data-flow-to="task:${b}"]`,
  );
  await expect(output).toContainText('文章库');
  await expect(input).toContainText('文章库');
  await expect(direct).toHaveCount(0);
  await scope.selectOption('platform');
  await expect(output).toBeVisible();
  await expect(input).toHaveCount(0);
  await scope.selectOption(topicId);
  await expect(map.locator(`[data-flow-node="task:${a}"]`)).toHaveCount(0);
  await expect(input).toBeVisible();
  await map.locator('[data-map-relations]').click();
  await expect(direct).toHaveCount(0);
  await expect(input).toContainText('文章库');
});

test('the complete platform graph has start conditions, final destinations and all workflows; topic boundaries stay visible', async ({
  page,
}, testInfo) => {
  const state = await fixture(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openOverview(page);
  const map = page.locator('[data-workspace-map]');
  await expect(map.locator('.kind-workflow')).toHaveCount(3);
  await expect(
    map.locator(`[data-flow-node="task:${a}"] .flow-node-description`),
  ).toHaveText(tasks[0].description);
  await expect(
    map.locator(`[data-flow-node="task:${a}"] .flow-node-description`),
  ).toBeVisible();
  await expect(map.locator('[data-flow-node^="start:"]')).toHaveCount(1);
  await expect(map.locator('.kind-end')).toHaveCount(0);
  await expect(map.locator('[data-flow-node^="group:"]')).toHaveCount(0);
  await expect(map.locator('[data-external="true"]')).toHaveCount(0);
  await expect(
    map.locator(
      '[data-flow-from="start:' + a + '"][data-flow-to="task:' + a + '"]',
    ),
  ).toHaveCount(1);
  await map.getByLabel('关系图范围').selectOption(topicId);
  await expect(map.locator('.kind-workflow')).toHaveCount(2);
  await expect(
    map.locator('[data-flow-node="task:' + a + '"]'),
  ).toHaveAttribute('data-external', 'true');
  await expect(
    map.locator('[data-flow-node="task:' + b + '"]'),
  ).not.toHaveAttribute('data-external', 'true');
  await expect(
    map.locator(
      '[data-flow-from="task:' + a + '"][data-flow-to="task:' + b + '"]',
    ),
  ).toHaveCount(1);
  await findNode(page, '原始内容整理');
  const inspector = map.locator('[data-map-inspector]');
  await expect(inspector.locator('[data-flow-input]')).toHaveCount(0);
  await expect(inspector.locator('[data-flow-output]')).toContainText(
    '整理后的条目',
  );
  await expect(inspector.locator('[data-flow-output]')).toContainText(
    '原文归档',
  );
  await expect(inspector.locator('[data-flow-consumers]')).toContainText(
    '专题发布',
  );
  const order = await inspector
    .locator('[data-flow-input],[data-flow-output],[data-flow-consumers]')
    .evaluateAll((nodes) =>
      nodes.map((node) => Object.keys((node as HTMLElement).dataset)[0]),
    );
  expect(order).toEqual(['flowOutput', 'flowConsumers']);
  await map.getByRole('button', { name: '清除节点选择', exact: true }).click();
  await map.getByRole('button', { name: '适应画布', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('workflow-global.png') });
  expect(state.errors).toEqual([]);
  expect(state.requests.every((request) => request.startsWith('GET '))).toBe(
    true,
  );
});

test('keyboard selection and zoom lead from the map into real editable steps and outputs', async ({
  page,
}, testInfo) => {
  const state = await fixture(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openMap(page);
  const map = page.locator('[data-workspace-map]');
  await expect(map.getByRole('searchbox')).toHaveCount(0);
  await expect(map.getByRole('button', { name: /展开画布/ })).toHaveCount(0);
  await map.locator('[data-flow-node="task:' + a + '"]').press('Enter');
  await expect(
    map.locator('[data-flow-node="task:' + a + '"]'),
  ).toHaveAttribute('aria-pressed', 'true');
  await map.getByRole('button', { name: '原始比例', exact: true }).click();
  await map.getByRole('button', { name: '缩小关系图', exact: true }).click();
  await expect(map.locator('[data-canvas-scale]')).toHaveText('85%');
  await map.getByRole('button', { name: '原始比例', exact: true }).click();
  await map.getByRole('button', { name: '进入工作流', exact: true }).click();
  const card = page.locator('[data-task-flow]');
  await expect(card.locator('.task-node')).toHaveCount(3);
  await expect(card.locator('.kind-end')).toHaveCount(2);
  await expect(card.locator('[data-task-lineage]')).toContainText(
    '整理后的条目',
  );
  await expect(card.locator('[data-task-lineage]')).toContainText('专题发布');
  const triggerX = await card
      .locator('.task-trigger')
      .evaluate((e) => e.getBoundingClientRect().x),
    stepX = await card
      .locator('[data-node="read"]')
      .evaluate((e) => e.getBoundingClientRect().x);
  expect(triggerX).toBeLessThan(stepX);
  await card.locator('[data-flow-node="@output:clean"]').click();
  await expect(
    card.locator('.task-inspector-tabs [data-inspector-tab="output"]'),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(card.locator('[data-task-output]')).toContainText('运行');
  await card.getByRole('button', { name: '关闭步骤详情', exact: true }).click();
  await card.getByRole('button', { name: '适应画布', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('workflow-steps.png') });
  await card
    .getByRole('button', { name: '查看全局关系', exact: false })
    .click();
  await expect(map).toBeVisible();
  await expect(map.locator('[data-map-inspector] h3')).toHaveText(
    '原始内容整理',
  );
  expect(state.errors).toEqual([]);
});

test('published table opens real rows and view destination navigates to topic content', async ({
  page,
}) => {
  await fixture(page);
  await openMap(page);
  const map = page.locator('[data-workspace-map]');
  await map.locator('[data-node-label="专题发布"]').click();
  await findNode(page, '专题发布');
  await map
    .locator('[data-flow-output]')
    .getByRole('button', { name: '写入数据表 专题发布内容', exact: false })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('选择数据表')).toHaveValue('published');
  await expect(dialog.locator('[data-rows]')).toContainText('已发布的示例内容');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await findNode(page, '专题发布');
  await map.locator('[data-inspector-section="views"] > summary').click();
  await map
    .locator('[data-flow-output]')
    .getByRole('link', { name: '技术观察 · 最新动态', exact: false })
    .click();
  await expect(page).toHaveURL(new RegExp('#topic/' + topicId));
});

for (const [width, height] of [
  [320, 800],
  [390, 844],
  [768, 900],
  [1024, 540],
  [1920, 902],
])
  test(`workflow map controls and inspector fit at ${width} × ${height}`, async ({
    page,
  }) => {
    const state = await fixture(page);
    await page.setViewportSize({ width, height });
    await openMap(page);
    const map = page.locator('[data-workspace-map]');
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    const viewport = map.locator('.flow-viewport');
    const transform = map.locator('.react-flow__viewport');
    const before = await transform.getAttribute('style');
    await viewport.focus();
    await viewport.press('ArrowRight');
    await expect(transform).not.toHaveAttribute('style', before!);
    await findNode(page, '原始内容整理');
    await expect(map.locator('[data-map-inspector]')).toContainText(
      '接下来触发',
    );
    const layout = await map.evaluate((root) => {
      const bounds = (selector: string) =>
        root.querySelector(selector)!.getBoundingClientRect();
      const canvas = bounds('.flow-viewport');
      const toolbar = bounds('.workflow-map-tools');
      // The toolbar belongs to the canvas, above its navigable graph area.
      const area = bounds('.workflow-map-canvas-area');
      const controls = bounds('.flow-canvas-controls');
      const inspector = bounds('[data-map-inspector]');
      const minimap = bounds('.react-flow__minimap');
      return {
        toolbarInMap:
          toolbar.top >= area.top &&
          toolbar.right <= area.right &&
          toolbar.top >= canvas.top &&
          toolbar.bottom <= canvas.bottom,
        controlsFit:
          controls.left >= canvas.left && controls.right <= canvas.right,
        inspectorSeparate:
          inspector.left >= canvas.right - 1 ||
          inspector.top >= canvas.bottom - 1,
        minimapClear:
          !minimap.width ||
          minimap.left >= controls.right ||
          minimap.bottom <= controls.top,
      };
    });
    expect(layout).toEqual({
      toolbarInMap: true,
      controlsFit: true,
      inspectorSeparate: true,
      minimapClear: true,
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(state.errors).toEqual([]);
  });

test('an open inspector reflows when the browser becomes narrow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 902 });
  await fixture(page);
  await openMap(page);
  const map = page.locator('[data-workspace-map]');
  await findNode(page, '原始内容整理');
  const inspector = map.locator('[data-map-inspector]');
  const viewport = map.locator('.flow-viewport');
  const wideCanvas = (await viewport.boundingBox())!;
  expect((await inspector.boundingBox())!.x).toBeGreaterThanOrEqual(
    wideCanvas.x + wideCanvas.width - 1,
  );
  await page.setViewportSize({ width: 600, height: 530 });
  const narrowCanvas = (await viewport.boundingBox())!;
  expect((await inspector.boundingBox())!.y).toBeGreaterThanOrEqual(
    narrowCanvas.y + narrowCanvas.height - 1,
  );
  await expect(inspector).toContainText('原始内容整理');
  await expect(map.locator('.react-flow__minimap')).toBeHidden();
});

test('unavailable output metadata is distinguished from a graph with no outputs and refresh recovers', async ({
  page,
}) => {
  const state = await fixture(page, true);
  await openOverview(page);
  const map = page.locator('[data-workspace-map]');
  await map.getByLabel('关系图范围').selectOption(topicId);
  await expect(map.locator('[data-map-notice]')).toContainText('发布表未加载');
  state.recover();
  await map.getByRole('button', { name: '刷新关系', exact: true }).click();
  await expect(
    map.locator(
      '[data-flow-from="task:' + a + '"][data-flow-to="task:' + b + '"]',
    ),
  ).toHaveCount(1);
  await expect(map.locator('[data-map-notice]')).not.toContainText(
    '发布表未加载',
  );
  expect(state.errors).toEqual([]);
});

test('live status updates stop running edges without resetting canvas navigation', async ({
  page,
}) => {
  await page.clock.install();
  const state = await fixture(page);
  await openMap(page);
  const map = page.locator('[data-workspace-map]');
  await expect(map.locator('.is-running')).toHaveCount(1);
  await map.getByRole('button', { name: '原始比例', exact: true }).click();
  await map.getByRole('button', { name: '缩小关系图', exact: true }).click();
  const viewport = map.locator('.react-flow__viewport');
  const before = await viewport.getAttribute('style');
  state.complete();
  await page.clock.fastForward(5500);
  await expect(map.locator('.is-running')).toHaveCount(0);
  await expect(map.locator('[data-flow-node="task:' + b + '"]')).toContainText(
    '最近成功',
  );
  await expect(map.locator('[data-canvas-scale]')).toHaveText('85%');
  expect(await viewport.getAttribute('style')).toBe(before);
  expect(state.errors).toEqual([]);
});

test('every linked and upstream workflow is shown with inputs and outputs while views remain a content endpoint', async ({
  page,
}, testInfo) => {
  const state = await fixture(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const upstream = Array.from({ length: 12 }, (_, i) => ({
    id: '77777777-7777-4777-8777-' + String(i).padStart(12, '0'),
    name: '前置处理 ' + (i + 1),
    revision: 1,
    nodeCount: 1,
    enabled: true,
    onTable: { tableId: i === 0 ? 'organized' : 'stage_' + (i - 1) },
    lastRun: { status: 'succeeded' },
  }));
  const others = Array.from({ length: 15 }, (_, i) => ({
    id: '88888888-8888-4888-8888-' + String(i).padStart(12, '0'),
    name: '独立关联流程 ' + (i + 1),
    revision: 1,
    nodeCount: 1,
    enabled: false,
  }));
  const denseTopic = {
    ...topic,
    taskIds: [b, ...others.map((t) => t.id)],
    views: Array.from({ length: 6 }, (_, i) => ({
      ...topic.views[0],
      id: 'view_' + i,
      title: '内容视图 ' + (i + 1),
    })),
  };
  await page.route('**/api/tasks', (route) =>
    route.fulfill({
      json: {
        items: [
          tasks[0],
          ...upstream,
          { ...tasks[1], onTable: { tableId: 'stage_11' } },
          ...others,
        ],
      },
    }),
  );
  await page.route('**/api/tables', (route) =>
    route.fulfill({
      json: {
        items: [
          ...tables,
          ...upstream.map((t, i) => ({
            id: 'stage_' + i,
            title: '阶段产出 ' + (i + 1),
            publisherTaskId: t.id,
          })),
        ],
      },
    }),
  );
  await page.route('**/api/topics', (route) =>
    route.fulfill({ json: { items: [denseTopic] } }),
  );
  await page.route('**/api/topics/' + topicId, (route) =>
    route.fulfill({ json: { topic: denseTopic } }),
  );
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await map.locator('[data-map-relations]').click();
  await map.getByLabel('关系图范围').selectOption(topicId);
  await expect(map.locator('.kind-workflow')).toHaveCount(29);
  await expect(map.locator('.kind-workflow-group')).toHaveCount(0);
  await expect(map.locator('.kind-view')).toHaveCount(1);
  await expect(map.locator('.kind-table')).toHaveCount(1);
  await expect(map.locator('[data-map-related-task]')).toHaveCount(0);
  await expect(map.locator('details.workflow-map-other')).toHaveCount(0);
  await expect(
    map.locator('[data-flow-node="task:' + a + '"] .workflow-port'),
  ).toHaveCount(0);
  await expect(map.locator('.flow-chain-frame')).toHaveCount(16);
  await page.screenshot({
    path: testInfo.outputPath('workflow-dense-overview.png'),
  });
  await findNode(page, '独立关联流程 15');
  await expect(map.locator('[data-map-inspector] h3')).toHaveText(
    '独立关联流程 15',
  );
  await expect(
    map.getByRole('button', { name: '进入工作流', exact: true }),
  ).toBeVisible();
  await map.getByRole('button', { name: '清除节点选择', exact: true }).click();
  await findNode(page, '专题内容');
  await expect(map.locator('[data-map-inspector] a')).toHaveCount(6);
  await map.getByRole('button', { name: '清除节点选择', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('workflow-grouped.png') });
  expect(state.errors).toEqual([]);
});

test('a direct publication path bypasses intervening workflows instead of crossing their cards', async ({
  page,
}) => {
  await fixture(page);
  const mixedTopic = {
    ...topic,
    views: [
      ...topic.views,
      {
        ...topic.views[0],
        id: 'archive',
        title: '原始归档',
        tableId: 'organized',
      },
    ],
  };
  await page.route('**/api/topics', (route) =>
    route.fulfill({ json: { items: [mixedTopic] } }),
  );
  await page.route('**/api/topics/' + topicId, (route) =>
    route.fulfill({ json: { topic: mixedTopic } }),
  );
  await openMap(page);
  const map = page.locator('[data-workspace-map]');
  await expect(
    map.locator(
      '[data-flow-from="task:' +
        a +
        '"][data-flow-to="table:' +
        'organized' +
        '"] .react-flow__edge-path',
    ),
  ).toHaveCount(1);
  const overlaps = await map.locator('.kind-workflow').evaluateAll((nodes) => {
    const boxes = nodes.map((node) => node.getBoundingClientRect());
    return boxes.some((a, i) =>
      boxes.some(
        (b, j) =>
          i !== j &&
          a.x < b.right &&
          a.right > b.x &&
          a.y < b.bottom &&
          a.bottom > b.y,
      ),
    );
  });
  expect(overlaps).toBe(false);
  const crosses = await map
    .locator(
      '[data-flow-from="task:' +
        a +
        '"][data-flow-to="table:' +
        'organized' +
        '"] .react-flow__edge-path',
    )
    .evaluate((el) => {
      const path = el as SVGPathElement,
        matrix = path.getScreenCTM()!;
      const obstacle = document
        .querySelector(
          '[data-flow-node="task:22222222-2222-4222-8222-222222222222"]',
        )!
        .getBoundingClientRect();
      for (let d = 0; d < path.getTotalLength(); d += 3) {
        const p = path.getPointAtLength(d).matrixTransform(matrix);
        if (
          p.x > obstacle.left &&
          p.x < obstacle.right &&
          p.y > obstacle.top &&
          p.y < obstacle.bottom
        )
          return true;
      }
      return false;
    });
  expect(crosses).toBe(false);

  await expect(map.locator('.kind-view')).toHaveCount(1);
});

test('the canvas pans in both directions, nodes drag with attached edges and the minimap is usable', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openMap(page);
  const map = page.locator('[data-workspace-map]');
  const pane = map.locator('.react-flow__pane');
  const viewport = map.locator('.react-flow__viewport');
  const box = (await pane.boundingBox())!;
  const origin = await viewport.getAttribute('style');
  const x = box.x + 90,
    y = box.y + box.height - 110;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 180, y - 60, { steps: 10 });
  await page.mouse.up();
  await expect(viewport).not.toHaveAttribute('style', origin!);
  const moved = await viewport.getAttribute('style');
  await page.mouse.move(x + 180, y - 60);
  await page.mouse.down();
  await page.mouse.move(x, y, { steps: 10 });
  await page.mouse.up();
  await expect(viewport).not.toHaveAttribute('style', moved!);
  await findNode(page, '原始内容整理');
  const node = map.locator('[data-flow-node="task:' + a + '"]');
  const before = (await node.boundingBox())!;
  const edge = map
    .locator('[data-flow-from="task:' + a + '"] .react-flow__edge-path')
    .first();
  const path = await edge.getAttribute('d');
  await page.mouse.move(before.x + before.width / 2, before.y + 45);
  await page.mouse.down();
  await page.mouse.move(before.x + before.width / 2 + 100, before.y + 105, {
    steps: 10,
  });
  await page.mouse.up();
  await expect
    .poll(async () => (await node.boundingBox())!.x)
    .toBeGreaterThan(before.x + 80);
  await expect(edge).not.toHaveAttribute('d', path!);
  const mini = (await map.locator('.react-flow__minimap-svg').boundingBox())!;
  expect(mini.width).toBeGreaterThan(100);
  expect(mini.height).toBeGreaterThan(60);
  const previous = await viewport.getAttribute('style');
  await map
    .locator('.react-flow__minimap-svg')
    .click({ position: { x: mini.width * 0.8, y: mini.height * 0.7 } });
  await expect(viewport).not.toHaveAttribute('style', previous!);
  expect(state.errors).toEqual([]);
});

for (const width of [390, 1024])
  for (const view of ['overview', 'steps'] as const)
    test(`remote touch scrolling pans the ${view} canvas without zooming at ${width}px`, async ({
      page,
    }) => {
      // Orca forwards a remote finger swipe as wheel input to a desktop page.
      // hasTouch alone would not exercise this path.
      const state = await fixture(page);
      await page.setViewportSize({ width, height: 900 });
      await openMap(page);
      let map = page.locator('[data-workspace-map]');
      if (view === 'steps') {
        await findNode(page, '原始内容整理');
        await map
          .getByRole('button', { name: '进入工作流', exact: true })
          .click();
        map = page.locator('.task-card:visible');
      }
      await expect(map.locator('[data-canvas-fit]')).toBeEnabled();
      const viewport = map.locator('.react-flow__viewport');
      const camera = () =>
        viewport.evaluate((el) => {
          const transform = new DOMMatrixReadOnly(
            getComputedStyle(el).transform,
          );
          return { x: transform.e, y: transform.f, zoom: transform.a };
        });
      const pane = map.locator('.react-flow__pane');
      await pane.scrollIntoViewIfNeeded();
      const box = (await pane.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const before = await camera();
      const pageScroll = await page.evaluate(() => ({
        x: scrollX,
        y: scrollY,
      }));
      await page.mouse.wheel(160, 100);
      await expect
        .poll(async () => (await camera()).x)
        .toBeLessThan(before.x - 30);
      await expect
        .poll(async () => (await camera()).y)
        .toBeLessThan(before.y - 20);
      expect((await camera()).zoom).toBeCloseTo(before.zoom);
      await page.mouse.wheel(-160, -100);
      await expect
        .poll(async () => (await camera()).x)
        .toBeCloseTo(before.x, 0);
      await expect
        .poll(async () => (await camera()).y)
        .toBeCloseTo(before.y, 0);
      expect((await camera()).zoom).toBeCloseTo(before.zoom);
      expect(await page.evaluate(() => ({ x: scrollX, y: scrollY }))).toEqual(
        pageScroll,
      );
      expect(state.errors).toEqual([]);
    });

test('long connection details scroll without moving the canvas', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/tables', (route) =>
    route.fulfill({
      json: {
        items: tables.map((table) => ({
          ...table,
          title: table.title.repeat(40),
        })),
      },
    }),
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openMap(page);
  const map = page.locator('[data-workspace-map]');
  await expect(map.locator('[data-canvas-fit]')).toBeEnabled();
  const label = map.locator('.flow-edge-label').first();
  await label.focus();
  await label.press('Enter');
  const details = map.locator('.flow-edge-popover');
  await expect(details).toBeVisible();
  expect(
    await details.evaluate((el) => el.scrollHeight > el.clientHeight),
  ).toBe(true);
  const viewport = map.locator('.react-flow__viewport');
  const camera = await viewport.getAttribute('style');
  await details.hover();
  await page.mouse.wheel(0, 100);
  await expect
    .poll(() => details.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
  await expect(viewport).toHaveAttribute('style', camera!);
});

test('a topic keeps downstream readers in details without widening the diagram', async ({
  page,
}) => {
  const state = await fixture(page);
  state.tasks[2].onTable = {
    tableId: 'published',
    operations: ['put'],
    batchSize: 5,
  };
  await openOverview(page);
  const map = page.locator('[data-workspace-map]');
  await map.getByLabel('关系图范围').selectOption(topicId);
  await expect(map.locator('.kind-workflow')).toHaveCount(2);
  const external = map.locator('[data-flow-node="task:' + c + '"]');
  await expect(external).toHaveCount(0);
  await expect(
    map.locator(
      '[data-flow-from="task:' + b + '"][data-flow-to="task:' + c + '"]',
    ),
  ).toHaveCount(0);
  await findNode(page, '专题发布');
  await expect(map.locator('[data-flow-consumers]')).toContainText(
    '独立的其他工作流',
  );
  await expect(map.locator('[data-flow-consumers]')).toContainText('专题外');
  await map.locator('[data-flow-consumers] [data-map-jump]').click();
  await expect(map.locator('[data-map-inspector] h3')).toHaveText(
    '独立的其他工作流',
  );
  await expect(external).toHaveCount(0);
  await expect(map.locator('.kind-workflow')).toHaveCount(2);
  await map.getByLabel('关系图范围').selectOption('all');
  await expect(map.locator('[data-external="true"]')).toHaveCount(0);
  expect(state.errors).toEqual([]);
});

test('manual entry fills only the gap when automatic triggering is disabled', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[2], { onTable: { tableId: 'organized' } });
  Object.assign(state.tasks[1], {
    lastRun: { status: 'running', trigger: 'manual' },
  });
  await openOverview(page);
  const map = page.locator('[data-workspace-map]');
  await expect(map.locator('.kind-workflow')).toHaveCount(3);
  await expect(map.locator('[data-flow-node^="start:"]')).toHaveCount(1);
  await expect(map.locator('[data-flow-node="start:' + c + '"]')).toHaveCount(
    0,
  );
  await expect(map.locator('[data-flow-node="task:' + c + '"]')).toContainText(
    '自动运行未启用',
  );
  await expect(
    map.locator(`[data-flow-from="start:${a}"][data-flow-to="task:${a}"]`),
  ).toHaveCount(1);
  await expect(map.locator('[data-flow-node^="manual:"]')).toHaveCount(1);
  await expect(map.locator(`[data-flow-node="manual:${c}"]`)).toHaveText(
    '手动触发通过工作流详情发起运行',
  );
  await expect(
    map.locator(
      `[data-flow-from="manual:${c}"][data-flow-to="task:${c}"] .react-flow__edge-path`,
    ),
  ).toBeVisible();
  await expect(
    map.locator(`[data-flow-from="task:${a}"][data-flow-to="task:${c}"]`),
  ).toHaveCount(0);
  await expect(
    map.locator(`[data-flow-from="task:${a}"][data-flow-to="task:${b}"]`),
  ).not.toHaveClass(/is-running/);
  await map.getByRole('button', { name: '适应画布', exact: true }).click();
  await map.locator(`[data-flow-node="manual:${c}"]`).click();
  const manualInspector = map.locator('[data-map-inspector]');
  await expect(manualInspector.locator('h3')).toHaveText('手动触发');
  await expect(
    manualInspector.locator('[data-trigger-workflows]'),
  ).toContainText('独立的其他工作流');
  await expect(
    manualInspector.getByRole('button', { name: /进入工作流/ }),
  ).toBeVisible();
  expect(state.requests.every((request) => request.startsWith('GET '))).toBe(
    true,
  );
  expect(state.errors).toEqual([]);
});

test('data destinations preserve writes while scheduled readers stay independent', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[0], {
    dataFlow: {
      inputs: [],
      outputs: ['organized'],
      inputDescription: '新采集的原始材料',
      outputDescription: '整理结果供专题读取',
    },
  });
  Object.assign(state.tasks[1], {
    onTable: undefined,
    intervalSeconds: 600,
    dataFlow: {
      inputs: ['organized'],
      outputs: ['published'],
      inputDescription: '读取已整理结果',
      outputDescription: '保存供读者查看的专题内容',
    },
  });
  Object.assign(state.tasks[2], {
    enabled: true,
    onTable: { tableId: 'published' },
    dataFlow: { inputs: ['published'], outputs: [] },
  });
  await page.route('**/api/tables', (route) =>
    route.fulfill({
      json: { items: tables.map(({ id, title }) => ({ id, title })) },
    }),
  );
  await openOverview(page);
  const map = page.locator('[data-workspace-map]');
  await expect(
    map.locator(`[data-flow-from="task:${a}"][data-flow-to="task:${b}"]`),
  ).toHaveCount(0);
  await expect(
    map.locator(`[data-flow-from="task:${b}"][data-flow-to="task:${c}"]`),
  ).not.toHaveClass(/tentative/);
  await expect(map.locator(`[data-flow-node="start:${b}"]`)).toContainText(
    '每 10 分钟',
  );
  await expect(map.locator(`[data-flow-node="start:${c}"]`)).toHaveCount(0);
  await expect(
    map.locator(`[data-flow-from="task:${b}"][data-flow-to="table:published"]`),
  ).toHaveCount(1);
  await map.getByLabel('关系图范围').selectOption(topicId);
  await expect(map.locator('.kind-workflow')).toHaveCount(1);
  await expect(map.locator(`[data-flow-node="task:${a}"]`)).toHaveCount(0);
  await expect(map.locator(`[data-flow-node="task:${c}"]`)).toHaveCount(0);
  await findNode(page, '专题发布');
  await expect(map.locator('[data-flow-input]')).toHaveCount(0);
  await expect(map.locator('[data-flow-output]')).toContainText('专题发布内容');
  await expect(map.locator('[data-flow-consumers]')).toContainText(
    '独立的其他工作流',
  );
  await map.getByRole('button', { name: '进入工作流', exact: true }).click();
  await expect(page.locator('[data-task-lineage]')).toContainText(
    '整理后的条目',
  );
  await expect(page.locator('[data-task-lineage]')).toContainText(
    '专题发布内容',
  );
  await expect(page.locator('[data-task-lineage]')).toContainText(
    '独立的其他工作流',
  );
  expect(state.errors).toEqual([]);
});

test('workflow inspectors keep run failures in history instead of repeating recovery actions on the map', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[0], {
    lastRun: {
      id: '55555555-5555-4555-8555-555555555555',
      status: 'succeeded',
      trigger: 'manual',
    },
    lastAutomaticRun: {
      id: '66666666-6666-4666-8666-666666666666',
      status: 'failed',
      trigger: 'collection',
      errorCode: 'LLM_HTTP_429',
      startedAt: '2026-11-29T07:00:00Z',
    },
  });
  await openOverview(page);
  await findNode(page, '原始内容整理');
  await expect(page.locator('.workflow-run-issue')).toHaveCount(0);
  const panel = page.locator('[data-map-inspector]');
  await expect(panel).not.toContainText('LLM_HTTP_429');
  await expect(
    panel.getByRole('button', { name: '查看最近运行', exact: true }),
  ).toHaveAttribute('data-map-run', '55555555-5555-4555-8555-555555555555');
  expect(state.requests.every((r) => r.startsWith('GET '))).toBe(true);
});

test('dataset reads stay inspectable without becoming diagram trigger lines', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[2], {
    enabled: true,
    intervalSeconds: 900,
    dataFlow: {
      inputs: [],
      outputs: [],
      datasetInputs: [{ taskId: a, dataset: 'archive', title: '原文归档' }],
      inputDescription: '定期读取已保存的归档结果',
      outputDescription: '保存校验报告',
    },
  });
  await openOverview(page);
  const map = page.locator('[data-workspace-map]');
  await expect(
    map.locator(`[data-flow-from="task:${a}"][data-flow-to="task:${c}"]`),
  ).toHaveCount(0);
  await expect(map.locator(`[data-flow-node="start:${c}"]`)).toContainText(
    '每 15 分钟',
  );
  await findNode(page, '原始内容整理');
  await expect(map.locator('[data-flow-consumers]')).toContainText(
    '读取结果集 · 原文归档',
  );
  await expect(map.locator('[data-flow-consumers]')).toContainText(
    '独立的其他工作流',
  );
  expect(state.errors).toEqual([]);
});

test('a manual skip success cannot hide the most recent automatic failure on an enabled workflow card', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[0], {
    lastAutomaticRun: {
      id: '66666666-6666-4666-8666-666666666666',
      status: 'failed',
      trigger: 'collection',
      errorCode: 'TASK_UPSTREAM_UNAVAILABLE',
      startedAt: '2026-11-29T07:00:00Z',
    },
    lastRun: { status: 'succeeded', trigger: 'manual' },
  });
  await openOverview(page);
  await expect(page.locator(`[data-flow-node="task:${a}"]`)).toContainText(
    '上次自动失败',
  );
  await expect(
    page.locator(`[data-flow-node="task:${a}"] .flow-node-state`),
  ).toHaveAttribute('data-status', 'failed');
});

test('a saved output names its source-discovery reader and leads to the owning topic discovery panel', async ({
  page,
}) => {
  const state = await fixture(page);
  const discoveryId = '77777777-7777-4777-8777-777777777777';
  Object.assign(state.tasks[2], {
    dataFlow: {
      inputs: [],
      outputs: ['reference'],
      outputDescription: '保存来源质量反馈',
    },
  });
  await page.route('**/api/research/tasks', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: discoveryId,
            name: '依据反馈寻找来源',
            enabled: true,
            contextTables: ['reference'],
          },
          {
            id: '88888888-8888-4888-8888-888888888888',
            name: '已停用的评测读取声明',
            enabled: false,
            contextTables: ['reference'],
          },
        ],
      },
    }),
  );
  await page.route('**/api/topics/' + topicId, (route) =>
    route.fulfill({
      json: { topic: { ...topic, researchTaskIds: [discoveryId] } },
    }),
  );
  await openOverview(page);
  await expect(page.locator('[data-workspace-map] .kind-end')).toHaveCount(0);
  await expect(
    page.locator(`[data-flow-node="task:${c}"] .flow-manual-note`),
  ).toContainText('自动运行未启用');
  await findNode(page, '独立的其他工作流');
  await page.locator('[data-inspector-section="relations"] > summary').click();
  const readers = page.locator('[data-flow-discovery-readers]');
  await expect(readers).toContainText('依据反馈寻找来源');
  await expect(readers.getByText('另有 1 个未启用的读取声明')).toBeVisible();
  await readers.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`topic/${topicId}\\?panel=overview`));
  expect(state.errors).toEqual([]);
});

test('a calendar workflow shows its real weekly clock, time zone and next occurrence in the graph', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[0], {
    onCollection: undefined,
    onSchedule: {
      frequency: 'weekly',
      weekday: 1,
      time: '10:00',
      timeZone: 'Asia/Shanghai',
    },
    nextRunAt: '2026-11-30T02:00:00.000Z',
  });
  await openOverview(page);
  const map = page.locator('[data-workspace-map]');
  await expect(map.locator(`[data-flow-node="start:${a}"]`)).toContainText(
    '每周一 10:00',
  );
  await expect(map.locator(`[data-flow-node="start:${a}"]`)).toContainText(
    'Asia/Shanghai',
  );
  await map.locator(`[data-flow-node="start:${a}"]`).click();
  await expect(map.locator('[data-map-inspector]')).toContainText(
    'Asia/Shanghai',
  );
  await expect(map.locator('[data-map-inspector]')).toContainText('10:00');
  await expect(map.locator('[data-map-inspector]')).toContainText('下次计划');
  await findNode(page, '原始内容整理');
  await expect(map.locator('[data-flow-input]')).toHaveCount(0);
  expect(state.errors).toEqual([]);
});

test('an event trigger and dataset read from the same upstream share one labeled connection', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[1], {
    dataFlow: {
      inputs: ['organized'],
      outputs: ['published'],
      datasetInputs: [{ taskId: a, dataset: 'archive', title: '原文归档' }],
    },
  });
  await openOverview(page);
  const edge = page.locator(
    `[data-flow-from="task:${a}"][data-flow-to="task:${b}"]`,
  );
  await expect(edge).toHaveCount(1);
  await expect(edge).not.toHaveClass(/tentative/);
  await expect(
    page.locator('.flow-edge-label').filter({ hasText: '原文归档' }),
  ).toContainText('整理后的条目');
  expect(state.errors).toEqual([]);
});

test('selection traces full ancestry without pulling in sibling destinations; chain focus restores the camera', async ({
  page,
}, testInfo) => {
  const state = await fixture(page);
  Object.assign(state.tasks[2], {
    enabled: true,
    onTable: { tableId: 'published' },
  });
  await openOverview(page);
  const map = page.locator('[data-workspace-map]');
  await findNode(page, '独立的其他工作流');
  await expect(map.locator(`[data-flow-node="task:${a}"]`)).not.toHaveClass(
    /is-dimmed/,
  );
  await expect(map.locator(`[data-flow-node="start:${a}"]`)).not.toHaveClass(
    /is-dimmed/,
  );
  await expect(
    map.locator(`[data-flow-node="content:${topicId}"]`),
  ).toHaveClass(/is-dimmed/);
  const viewport = map.locator('.react-flow__viewport');
  const before = await viewport.getAttribute('style');
  await map.getByRole('button', { name: '聚焦链路', exact: true }).click();
  await expect(map.locator('.flow-hidden-count')).toHaveText('已隐藏 2 个节点');
  await expect(
    map.locator(`[data-flow-node="content:${topicId}"]`),
  ).toHaveCount(0);
  await expect(map.locator('.kind-workflow')).toHaveCount(3);
  await page.screenshot({ path: testInfo.outputPath('workflow-focus.png') });
  await map.getByRole('button', { name: '返回全部', exact: true }).click();
  await expect(
    map.locator(`[data-flow-node="content:${topicId}"]`),
  ).toHaveCount(1);
  await expect(viewport).toHaveAttribute('style', before!);
  expect(state.errors).toEqual([]);
});

test('scheduled reads stay in details and real trigger explanations remain available', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[1], {
    onTable: undefined,
    intervalSeconds: 600,
    dataFlow: { inputs: ['organized'], outputs: ['published'] },
  });
  await openOverview(page);
  const map = page.locator('[data-workspace-map]');
  await expect(
    map.locator(`[data-flow-from="task:${a}"][data-flow-to="task:${b}"]`),
  ).toHaveCount(0);
  await expect(map.locator(`[data-flow-node="start:${b}"]`)).toContainText(
    '每 10 分钟',
  );
  await findNode(page, '专题发布');
  await expect(map.locator('[data-flow-input]')).toHaveCount(0);
  await map.locator(`[data-flow-node="start:${b}"]`).click();
  await expect(map.locator('[data-flow-input]')).toContainText('整理后的条目');
  Object.assign(state.tasks[1], {
    onTable: { tableId: 'organized' },
    dataFlow: {
      inputs: ['organized'],
      outputs: ['published'],
      datasetInputs: [{ taskId: a, dataset: 'archive', title: '原文归档' }],
    },
  });
  await map.getByRole('button', { name: '刷新关系', exact: true }).click();
  const datasetConnection = map.getByRole('button', {
    name: /连接详情：.*原文归档/,
  });
  await datasetConnection.focus();
  await datasetConnection.press('Enter');
  await expect(map.locator('.flow-edge-popover')).toContainText('变化触发');
  await expect(map.locator('.flow-edge-popover')).toContainText('读取结果集');
  expect(state.errors).toEqual([]);
});

test('arranging a dragged graph restores its layout and external errors remain readable', async ({
  page,
}) => {
  const state = await fixture(page);
  state.tasks[0].lastRun!.status = 'failed';
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openMap(page);
  const map = page.locator('[data-workspace-map]');
  await findNode(page, '原始内容整理');
  const node = map.locator(`[data-flow-node="task:${a}"]`);
  await expect(node).toContainText('失败');
  expect(await node.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
  const element = map.locator(`.react-flow__node[data-id="task:${a}"]`);
  const original = await element.getAttribute('style');
  const box = (await node.boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + 45);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 100, { steps: 8 });
  await page.mouse.up();
  await expect(element).not.toHaveAttribute('style', original!);
  await map.getByRole('button', { name: '重新整理', exact: true }).click();
  await expect(element).toHaveAttribute('style', original!);
  expect(state.errors).toEqual([]);
});

test('data destinations preserve shared collection entries and never reveal read cycles or outside workflows', async ({
  page,
}, info) => {
  const state = await fixture(page);
  const input = { sourceIds: ['source-one'], contentKinds: ['document'] };
  for (const task of state.tasks)
    Object.assign(task, {
      onTable: undefined,
      dataFlow: { inputs: ['published'], outputs: ['published'] },
    });
  for (const task of state.tasks.slice(0, 2))
    Object.assign(task, { onCollection: input });
  await page.route('**/api/topics/' + topicId, (r) =>
    r.fulfill({ json: { topic: { ...topic, taskIds: [a, b] } } }),
  );
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await map.getByLabel('关系图范围').selectOption(topicId);
  await expect(map.locator('[data-flow-node^="start:"]')).toHaveCount(1);
  await expect(map.locator('.kind-workflow')).toHaveCount(2);
  await expect(
    map.getByRole('button', { name: '全部关系', exact: true }),
  ).toHaveCount(0);
  await map.getByRole('button', { name: '显示数据去向', exact: true }).click();
  await expect(map.locator('[data-flow-node^="start:"]')).toHaveCount(1);
  await expect(map.locator('.kind-workflow')).toHaveCount(2);
  await expect(map.locator('.kind-table')).toHaveCount(1);
  await expect(map.locator('.kind-end')).toHaveCount(0);
  await expect(map.locator(`[data-flow-node="task:${c}"]`)).toHaveCount(0);
  await expect(
    map.locator(`[data-flow-from="task:${a}"][data-flow-to="task:${b}"]`),
  ).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('data-destinations.png') });
  await findNode(page, '专题发布内容');
  await map
    .locator('[data-map-inspector]')
    .getByRole('button', { name: '查看数据 ↗' })
    .click();
  await expect(page.getByRole('dialog').locator('[data-rows]')).toContainText(
    '已发布的示例内容',
  );
  await page
    .getByRole('dialog')
    .getByRole('button', { name: '关闭', exact: true })
    .click();
  await map.getByRole('button', { name: '隐藏数据去向', exact: true }).click();
  await expect(map.locator('.kind-table')).toHaveCount(0);
  await expect(map.locator('[data-flow-node^="start:"]')).toHaveCount(1);
  expect(state.requests.every((r) => r.startsWith('GET '))).toBe(true);
  expect(state.errors).toEqual([]);
});

test('a view-only topic retains its publishing workflow in simple view', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/topics/' + topicId, (r) =>
    r.fulfill({ json: { topic: { ...topic, taskIds: [] } } }),
  );
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await map.getByLabel('关系图范围').selectOption(topicId);
  await expect(map.locator('.kind-workflow')).toHaveCount(2);
  await expect(map.locator(`[data-flow-node="task:${b}"]`)).toHaveCount(1);
  await expect(map.locator('.kind-view')).toHaveCount(1);
  await expect(map.locator('.flow-edge')).toHaveCount(3);
});

test('collection entries expose exact selected channel names and preserve shared subscription scope', async ({
  page,
}, info) => {
  const state = await fixture(page);
  const channels = Array.from({ length: 6 }, (_, i) => ({
    id: 'channel-' + i,
    name: '测试渠道 ' + (i + 1),
    type: 'api',
    url: 'https://channels.fixture.example/' + i,
    enabled: false,
    intervalSeconds: 600,
    config: {},
    itemCount: 0,
    recentItemCount: 0,
    updatedAt: '2026-11-30T00:00:00Z',
    createdAt: '2026-11-30T00:00:00Z',
  }));
  const ids = channels.slice(0, 5).map((source) => source.id);
  Object.assign(state.tasks[0], {
    onCollection: { sourceIds: ids, contentKinds: ['document'] },
  });
  Object.assign(state.tasks[1], {
    onTable: undefined,
    onCollection: {
      sourceIds: [...ids].reverse(),
      contentKinds: ['document'],
      onlyNew: true,
    },
  });
  await page.route('**/api/{overview,sources/catalog}*', (r) =>
    r.fulfill({ json: { sources: channels } }),
  );
  await page.route('**/api/sources/**', (r) =>
    new URL(r.request().url()).pathname === '/api/sources/catalog'
      ? r.fallback()
      : r.fulfill({ json: [] }),
  );
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  const entry = map.locator('[data-flow-node^="start:"]');
  await expect(entry).toHaveCount(1);
  await expect(entry).toContainText('指定渠道');
  await expect(entry.locator('.flow-start-channels li')).toHaveCount(5);
  for (const channel of channels.slice(0, 5))
    await expect(entry).toContainText(channel.name);
  await expect(entry).not.toContainText('测试渠道 6');
  await entry.click();
  const scope = map.locator('[data-flow-source-scope]');
  await expect(scope).toContainText('仅以下指定渠道');
  await expect(scope.locator('li')).toHaveCount(5);
  await expect(scope).not.toContainText('测试渠道 6');
  await page.screenshot({ path: info.outputPath('channel-scope.png') });
  for (const task of state.tasks.slice(0, 2))
    task.onCollection!.sourceIds = channels.map((source) => source.id);
  await map.getByRole('button', { name: '刷新关系', exact: true }).click();
  await expect(entry.locator('.flow-start-channels li')).toHaveCount(6);
  await expect(entry).toContainText('另有 1 个');
  await entry.click();
  await expect(map.locator('[data-flow-source-scope] li')).toHaveCount(6);
  for (const task of state.tasks.slice(0, 2))
    Object.assign(task.onCollection!, { onlyNew: true });
  await map.getByRole('button', { name: '刷新关系', exact: true }).click();
  await expect(entry).toContainText('指定渠道首次采集成功');
  await expect(entry).not.toContainText('内容新增或更新');
  expect(state.requests.every((r) => r.startsWith('GET '))).toBe(true);
  expect(state.errors).toEqual([]);
});

test('all-channel subscriptions and unavailable channel names are distinguished from restricted scope', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await expect(map.locator('[data-flow-node^="start:"]')).toContainText(
    '全部渠道（含以后新增）',
  );
  await map.locator('[data-flow-node^="start:"]').click();
  await expect(map.locator('[data-flow-source-scope]')).toContainText(
    '包括以后新增的渠道',
  );
  Object.assign(state.tasks[0], {
    onCollection: {
      sourceIds: ['unknown-channel'],
      contentKinds: ['document'],
    },
  });
  await page.route('**/api/{overview,sources/catalog}*', (r) =>
    r.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } }),
  );
  await map.getByRole('button', { name: '刷新关系', exact: true }).click();
  await expect(map.locator('[data-flow-node^="start:"]')).toContainText(
    '1 个指定渠道',
  );
  await expect(map.locator('[data-flow-node^="start:"]')).toContainText(
    '名称未加载 · unknown-channel',
  );
  await expect(map.locator('[data-flow-node^="start:"]')).not.toContainText(
    '全部渠道',
  );
  await map.locator('[data-flow-node^="start:"]').click();
  await expect(map.locator('[data-flow-source-scope]')).toContainText(
    'unknown-channel',
  );
  await page.route('**/api/{overview,sources/catalog}*', (r) =>
    r.fulfill({ json: { sources: [] } }),
  );
  await map.getByRole('button', { name: '刷新关系', exact: true }).click();
  await expect(map.locator('[data-flow-node^="start:"]')).toContainText(
    '未找到渠道 · unknown-channel',
  );
  await expect(map.locator('[data-flow-node^="start:"]')).not.toContainText(
    '全部渠道',
  );
  expect(state.errors).toEqual([]);
});

test('simple view collapses intermediate writes to the same content while preserving the real trigger and independent writers', async ({
  page,
}, info) => {
  const state = await fixture(page);
  Object.assign(state.tasks[0], {
    dataFlow: { inputs: [], outputs: ['organized', 'published'] },
  });
  Object.assign(state.tasks[1], {
    dataFlow: { inputs: ['organized'], outputs: ['published'] },
  });
  Object.assign(state.tasks[2], {
    dataFlow: { inputs: [], outputs: ['published'] },
  });
  await page.route('**/api/tables', (r) =>
    r.fulfill({
      json: {
        items: tables.map((table) =>
          table.id === 'published'
            ? { id: table.id, title: table.title }
            : table,
        ),
      },
    }),
  );
  await page.route('**/api/topics/' + topicId, (r) =>
    r.fulfill({ json: { topic: { ...topic, taskIds: [a, b, c] } } }),
  );
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await map.getByLabel('关系图范围').selectOption(topicId);
  const output = (id: string) =>
    map.locator(
      `[data-flow-from="task:${id}"][data-flow-to="content:${topicId}"]`,
    );
  await expect(output(a)).toHaveCount(0);
  await expect(output(b)).toHaveCount(1);
  await expect(output(c)).toHaveCount(1);
  await expect(
    map.locator(`[data-flow-from="task:${a}"][data-flow-to="task:${b}"]`),
  ).toHaveCount(1);
  await map.locator(`[data-flow-node="task:${a}"]`).click();
  await expect(map.locator('[data-map-inspector]')).toContainText(
    '专题发布内容',
  );
  await expect(map.locator('[data-map-inspector]')).toContainText('最新动态');
  await map.getByRole('button', { name: '清除节点选择' }).click();
  await page.screenshot({
    path: info.outputPath('serial-content-mainline.png'),
  });
  await map.getByRole('button', { name: '显示数据去向', exact: true }).click();
  for (const id of [a, b, c]) {
    await expect(output(id)).toHaveCount(0);
    await expect(
      map.locator(
        `[data-flow-from="task:${id}"][data-flow-to="table:published"]`,
      ),
    ).toHaveCount(1);
  }
  await expect(
    map.locator(
      `[data-flow-from="table:published"][data-flow-to="content:${topicId}"]`,
    ),
  ).toHaveCount(1);
  await map.getByRole('button', { name: '隐藏数据去向', exact: true }).click();
  await expect(output(a)).toHaveCount(0);
  expect(state.requests.every((r) => r.startsWith('GET '))).toBe(true);
  expect(state.errors).toEqual([]);
});

test('simple view keeps a writer when its downstream workflow publishes a different table', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[0], {
    dataFlow: { inputs: [], outputs: ['organized', 'published'] },
  });
  Object.assign(state.tasks[1], {
    dataFlow: { inputs: ['organized'], outputs: ['reference'] },
  });
  await page.route('**/api/tables', (r) =>
    r.fulfill({
      json: {
        items: tables
          .filter((t) => t.id !== 'published')
          .concat({
            id: 'published',
            title: '专题发布内容',
            publisherTaskId: a,
          }),
      },
    }),
  );
  await page.route('**/api/topics/' + topicId, (r) =>
    r.fulfill({ json: { topic: { ...topic, taskIds: [a, b] } } }),
  );
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await map.getByLabel('关系图范围').selectOption(topicId);
  await expect(
    map.locator(
      `[data-flow-from="task:${a}"][data-flow-to="content:${topicId}"]`,
    ),
  ).toHaveCount(1);
  await expect(
    map.locator(
      `[data-flow-from="task:${b}"][data-flow-to="content:${topicId}"]`,
    ),
  ).toHaveCount(0);
});

test('storage has a cylinder shape, saved actions explain edges and manual work stays below the automatic chain', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1920, height: 902 });
  const state = await fixture(page);
  Object.assign(state.tasks[0], {
    dataFlow: {
      inputs: [],
      outputs: ['organized', 'published'],
      outputDescription: '保存正文与出处；保留原始材料。',
    },
  });
  Object.assign(state.tasks[1], {
    dataFlow: {
      inputs: ['organized'],
      outputs: ['published'],
      inputDescription: '原文保存后触发；只处理配置范围。',
      outputDescription: '补充摘要与标签；逐步保存结果。',
    },
  });
  Object.assign(state.tasks[2], {
    dataFlow: {
      inputs: [],
      outputs: ['published'],
      outputDescription: '回补历史标签；按需处理。',
    },
  });
  await page.route('**/api/topics/' + topicId, (r) =>
    r.fulfill({ json: { topic: { ...topic, taskIds: [a, b, c] } } }),
  );
  await page.route('**/api/tables', (r) =>
    r.fulfill({
      json: {
        items: tables.map((table) =>
          table.id === 'published'
            ? { id: table.id, title: table.title }
            : table,
        ),
      },
    }),
  );
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await map.getByLabel('关系图范围').selectOption(topicId);
  await map.getByRole('button', { name: '显示数据去向', exact: true }).click();
  await expect(
    map.locator('.kind-table .flow-storage-shape ellipse'),
  ).toHaveCount(1);
  await expect(
    map.getByRole('button', { name: '连接详情：保存正文与出处', exact: true }),
  ).toHaveCount(1);
  await expect(
    map.getByRole('button', { name: '连接详情：补充摘要与标签', exact: true }),
  ).toHaveCount(1);
  await expect(
    map.getByRole('button', { name: '连接详情：原文保存后触发', exact: true }),
  ).toHaveCount(1);
  await expect
    .poll(() =>
      map.evaluate((root) => {
        const canvas = root
          .querySelector('.flow-viewport')!
          .getBoundingClientRect();
        return [
          ...root.querySelectorAll('.kind-workflow, .kind-table, .kind-view'),
        ].every((node) => {
          const card = node.getBoundingClientRect();
          return card.left >= canvas.left && card.right <= canvas.right - 10;
        });
      }),
    )
    .toBe(true);
  const writePath = (id: string) =>
    map.locator(
      `[data-flow-from="task:${id}"][data-flow-to="table:published"] .react-flow__edge-path`,
    );
  const endHeight = (el: SVGPathElement) =>
    el.getPointAtLength(el.getTotalLength()).y;
  const upper = await writePath(a).evaluate(endHeight);
  const main = await writePath(b).evaluate(endHeight);
  const lower = await writePath(c).evaluate(endHeight);
  expect(upper).toBeLessThan(main - 10);
  expect(lower).toBeGreaterThan(main + 10);
  const manualStaysBelow = await writePath(c).evaluate(
    (el: SVGPathElement, main) => {
      const length = el.getTotalLength();
      for (let at = 0; at <= length; at += 4) {
        if (el.getPointAtLength(at).y <= main) return false;
      }
      return true;
    },
    main,
  );
  expect(manualStaysBelow).toBe(true);
  const manualStart = map.locator(`[data-flow-node="manual:${c}"]`);
  const manualWorkflow = map.locator(`[data-flow-node="task:${c}"]`);
  await expect(manualStart).toContainText('手动触发');
  await expect(manualWorkflow).toContainText('处理步骤');
  const startBox = (await manualStart.boundingBox())!;
  const workflowBox = (await manualWorkflow.boundingBox())!;
  expect(startBox.x + startBox.width).toBeLessThan(workflowBox.x);
  expect(
    Math.abs(
      startBox.y +
        startBox.height / 2 -
        (workflowBox.y + workflowBox.height / 2),
    ),
  ).toBeLessThan(2);
  await expect(map.locator('.workflow-port')).toHaveCount(0);
  await expect
    .poll(() =>
      map.locator('.kind-workflow').evaluateAll((ns) => {
        const boxes = new Map(
          ns.map((n) => [
            n.getAttribute('data-flow-node'),
            n.getBoundingClientRect(),
          ]),
        );
        const first = boxes.get('task:11111111-1111-4111-8111-111111111111')!,
          second = boxes.get('task:22222222-2222-4222-8222-222222222222')!,
          manual = boxes.get('task:33333333-3333-4333-8333-333333333333')!;
        return (
          Math.abs(
            first.top + first.height / 2 - (second.top + second.height / 2),
          ) < 2 && manual.top > Math.max(first.bottom, second.bottom) + 20
        );
      }),
    )
    .toBe(true);
  await map.getByRole('button', { name: '适应画布', exact: true }).click();
  await page.screenshot({ path: info.outputPath('typed-data-diagram.png') });
  const enrichmentConnection = map.getByRole('button', {
    name: '连接详情：补充摘要与标签',
    exact: true,
  });
  await enrichmentConnection.focus();
  await enrichmentConnection.press('Enter');
  await expect(map.locator('.flow-edge-popover')).toContainText('逐步保存结果');
  expect(state.errors).toEqual([]);
});

test('workflow inspector leads with purpose and actions, folds views and technical fields, and retains expansion during polling', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 720 });
  await page.clock.install();
  const state = await fixture(page);
  await openMap(page);
  await findNode(page, '专题发布');
  const panel = page.locator('[data-map-inspector]');
  await expect(panel.locator('.workflow-description')).toHaveCount(1);
  await expect(panel.locator('.workflow-description')).toHaveText(
    tasks[1].description,
  );
  const technical = panel.locator('[data-inspector-section="technical"]'),
    views = panel.locator('[data-inspector-section="views"]');
  await expect(technical).not.toHaveAttribute('open', '');
  await expect(views).not.toHaveAttribute('open', '');
  await expect(
    technical.getByText('资源权限', { exact: true }),
  ).not.toBeVisible();
  await expect(
    panel.getByRole('button', { name: '进入工作流', exact: true }),
  ).toBeVisible();
  await views.locator('summary').click();
  await expect(views.getByRole('link')).toBeVisible();
  await technical.locator('summary').click();
  await expect(technical.getByText('资源权限', { exact: true })).toBeVisible();
  const readingPosition = await panel.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  expect(readingPosition).toBeGreaterThan(0);
  state.complete();
  await page.clock.fastForward(5500);
  await expect(
    panel.locator('[data-inspector-section="views"]'),
  ).toHaveAttribute('open', '');
  await expect(
    panel.locator('[data-inspector-section="technical"]'),
  ).toHaveAttribute('open', '');
  expect(await panel.evaluate((el) => el.scrollTop)).toBe(readingPosition);
  await findNode(page, '原始内容整理');
  expect(await panel.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(
    panel.locator('[data-inspector-section="technical"]'),
  ).not.toHaveAttribute('open', '');
  expect(state.errors).toEqual([]);
});

test('read-only associations are accessible on demand without expanding the topic graph', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[2], {
    enabled: true,
    dataFlow: { inputs: ['published'], outputs: [] },
  });
  await openMap(page);
  await findNode(page, '专题发布');
  const panel = page.locator('[data-map-inspector]');
  const related = panel.locator('[data-inspector-section="relations"]');
  await expect(related).not.toHaveAttribute('open', '');
  await expect(
    related.getByRole('button', { name: /独立的其他工作流/ }),
  ).not.toBeVisible();
  await related.locator('summary').first().click();
  await related.getByRole('button', { name: /独立的其他工作流/ }).click();
  await expect(panel.locator('h3')).toHaveText('独立的其他工作流');
  await expect(page.locator('[data-workspace-map] .kind-workflow')).toHaveCount(
    2,
  );
  expect(state.errors).toEqual([]);
});

test('trigger entry exclusively owns workflow input information instead of repeating it in the process inspector', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[0], {
    dataFlow: {
      inputs: ['reference'],
      outputs: ['organized'],
      inputDescription: '只接收已确认的原始材料；保留来源约束。',
    },
  });
  await openMap(page);
  const map = page.locator('[data-workspace-map]'),
    panel = map.locator('[data-map-inspector]');
  await findNode(page, '原始内容整理');
  await expect(panel.locator('[data-flow-input]')).toHaveCount(0);
  await expect(panel.locator('[data-flow-source-scope]')).toHaveCount(0);
  await expect(panel).not.toContainText('只接收已确认的原始材料');
  await panel.locator('[data-inspector-section="technical"] > summary').click();
  await expect(panel).not.toContainText('默认输入与字段');
  await findNode(page, '全部渠道内容新增或更新');
  await expect(panel.locator('[data-flow-input]')).toContainText(
    '只接收已确认的原始材料',
  );
  await expect(panel.locator('[data-flow-source-scope]')).toContainText(
    '全部渠道',
  );
  await expect(
    panel.getByRole('button', { name: /读取输入表.*参考资料/ }),
  ).toHaveCount(1);
  await findNode(page, '原始内容整理');
  await expect(panel.locator('[data-flow-input]')).toHaveCount(0);
  await expect(
    panel.getByRole('button', { name: '进入工作流', exact: true }),
  ).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('table-change trigger connections retain input purpose while workflow inspectors show no duplicate input block', async ({
  page,
}) => {
  const state = await fixture(page);
  Object.assign(state.tasks[1], {
    dataFlow: {
      inputs: ['organized'],
      outputs: ['published'],
      inputDescription: '只处理已经保存的原文；不接收其他输入。',
    },
  });
  await openMap(page);
  const map = page.locator('[data-workspace-map]');
  await findNode(page, '专题发布');
  await expect(
    map.locator('[data-map-inspector] [data-flow-input]'),
  ).toHaveCount(0);
  await map
    .getByRole('button', {
      name: '连接详情：只处理已经保存的原文',
      exact: true,
    })
    .click();
  await expect(map.locator('.flow-edge-popover')).toContainText(
    '只处理已经保存的原文；不接收其他输入。',
  );
  await expect(map.locator('.flow-edge-popover')).toContainText('变化触发');
  expect(state.errors).toEqual([]);
});

test('workflow maps, relation inspection and step editing expose accessible names and contrast', async ({
  page,
}, info) => {
  await fixture(page);
  await openMap(page);
  await auditAcrossThemes(page, info, 'workflow-map');
  await expect(
    page.locator('[data-flow-node="task:' + a + '"]'),
  ).toHaveAccessibleName(/处理步骤/);
  const map = page.locator('[data-workspace-map]');
  await map.locator('[data-flow-node="task:' + a + '"]').press('Enter');
  await expect(
    map.getByRole('button', { name: '进入工作流', exact: true }),
  ).toBeVisible();
  await auditAcrossThemes(page, info, 'workflow-relation-inspector');
  const primary = map.getByRole('button', {
    name: '进入工作流',
    exact: true,
  });
  // Canvas nodes may extend underneath the independently scrolling inspector.
  // Check its whole action surface, not only the center or the ARIA scan.
  const actionIsReachable = (button: Element) => {
    const rect = button.getBoundingClientRect();
    return [0.1, 0.5, 0.9].every((x) =>
      [0.1, 0.5, 0.9].every((y) =>
        button.contains(
          document.elementFromPoint(
            rect.left + rect.width * x,
            rect.top + rect.height * y,
          ),
        ),
      ),
    );
  };
  expect(await primary.evaluate(actionIsReachable)).toBe(true);
  await map.getByRole('button', { name: '进入工作流', exact: true }).click();
  const card = page.locator('[data-task-flow]');
  await expect(card.locator('.task-node')).toHaveCount(3);
  await card.locator('[data-node="read"]').click();
  // The hidden overview and mounted step canvas must not share ARIA owners.
  const descriptionIds = await page
    .locator('[id^="react-flow__node-desc-"]')
    .evaluateAll((elements) => elements.map((element) => element.id));
  expect(descriptionIds.length).toBeGreaterThan(1);
  expect(new Set(descriptionIds).size).toBe(descriptionIds.length);
  const minimapIds = await page
    .locator('[id^="react-flow__minimap-desc-"]')
    .evaluateAll((elements) => elements.map((element) => element.id));
  expect(new Set(minimapIds).size).toBe(minimapIds.length);
  await auditAcrossThemes(page, info, 'workflow-step-inspector');
  const relations = card.locator('[data-action="relations"]');
  await relations.scrollIntoViewIfNeeded();
  expect(await relations.evaluate(actionIsReachable)).toBe(true);
  await relations.click();
  await expect(map).toBeVisible();
  await expect(
    map.locator('[data-flow-node="task:' + a + '"]'),
  ).toHaveAttribute('aria-pressed', 'true');
});

for (const touch of [false, true])
  test.describe(`${touch ? 'touch' : 'pointer'} large map fit`, () => {
    test.use({ hasTouch: touch });
    for (const width of [390, 1512])
      test(`fitting many chains keeps nodes clear of navigation and canvas tools at ${width}px`, async ({
        page,
      }, info) => {
        await page.setViewportSize({ width, height: 900 });
        const state = await fixture(page);
        state.tasks.push(
          ...Array.from({ length: 60 }, (_, index) => ({
            ...tasks[2],
            id: `60000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
            name: `Independent archive ${index}`,
          })),
        );
        await page.goto('/#tasks');
        const map = page.locator('[data-workspace-map]');
        await map.locator('[data-map-relations]').click();
        await expect(map.locator('.kind-workflow')).toHaveCount(
          state.tasks.length,
        );
        await map.locator('[data-canvas-fit]').click();
        await expect
          .poll(() =>
            map.evaluate((root) => {
              const frame = root
                .querySelector('.flow-viewport')!
                .getBoundingClientRect();
              const navigation = root
                .querySelector('[data-flow-toolbar]')!
                .getBoundingClientRect();
              const tools = [
                ...root.querySelectorAll(
                  '.flow-canvas-controls, .react-flow__minimap',
                ),
              ]
                .filter((node) => node.checkVisibility())
                .map((node) => node.getBoundingClientRect());
              const top = navigation.bottom + 8,
                bottom = Math.min(...tools.map((rect) => rect.top)) - 8;
              return [...root.querySelectorAll('[data-flow-node]')].filter(
                (node) => {
                  const rect = node.getBoundingClientRect();
                  return (
                    rect.top < top ||
                    rect.bottom > bottom ||
                    rect.left < frame.left ||
                    rect.right > frame.right
                  );
                },
              ).length;
            }),
          )
          .toBe(0);
        const scale = map.locator('[data-canvas-scale]');
        const fit = Number.parseFloat((await scale.textContent())!);
        expect(fit).toBeLessThan(10);
        await page.screenshot({
          path: info.outputPath(`many-chains-fit-${width}.png`),
        });
        await map.locator('[data-canvas-out]').click();
        await expect
          .poll(async () => Number.parseFloat((await scale.textContent())!))
          .toBeLessThanOrEqual(fit);
        await map.locator('[data-canvas-actual]').click();
        await expect
          .poll(async () => Number.parseFloat((await scale.textContent())!))
          .toBe(100);
        expect(state.errors).toEqual([]);
      });
  });

for (const width of [390, 1512]) {
  test(`fitted data destinations keep idle captions away from node targets at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const state = await fixture(page);
    await openOverview(page);
    const map = page.locator('[data-workspace-map]');
    await expect(map.locator('.kind-table').first()).toBeVisible();
    await map.locator('[data-canvas-fit]').click();
    const captions = map.locator('.flow-edge-caption');
    for (const caption of await captions.all())
      await expect(caption).toHaveCSS('opacity', '0');
    await expect
      .poll(async () => {
        const hits = await map
          .locator('[data-flow-node]')
          .evaluateAll((nodes) =>
            nodes.map((node) => {
              const bounds = node.getBoundingClientRect();
              const hit = document.elementFromPoint(
                bounds.x + bounds.width / 2,
                bounds.y + bounds.height / 2,
              );
              return {
                id: node.getAttribute('data-flow-node'),
                reachable: !!hit && node.contains(hit),
              };
            }),
          );
        return hits.filter((hit) => !hit.reachable).map((hit) => hit.id);
      })
      .toEqual([]);
    await page.screenshot({
      path: info.outputPath(`destinations-fit-${width}.png`),
    });
    const label = map.locator('.flow-edge-label').first();
    const hovered = map.locator(
      '.flow-edge-caption:is(.is-emphasized, :hover) .flow-edge-label',
    );
    await expect
      .poll(async () => {
        if (await hovered.count()) return hovered.count();
        const point = await map
          .locator('.flow-edge .react-flow__edge-interaction')
          .evaluateAll((elements) => {
            for (const element of elements) {
              const path = element as SVGPathElement;
              for (const fraction of [0.5, 0.25, 0.75, 0.1, 0.9]) {
                const position = path.getPointAtLength(
                  path.getTotalLength() * fraction,
                );
                const screen = new DOMPoint(
                  position.x,
                  position.y,
                ).matrixTransform(path.getScreenCTM()!);
                // Native pointer coordinates may round; use an interior pixel
                // that still hits this wire on every side of that rounding.
                const x = Math.round(screen.x),
                  y = Math.round(screen.y);
                const edge = path.closest('.flow-edge');
                if (
                  [-1, 0, 1].every((dx) =>
                    [-1, 0, 1].every(
                      (dy) =>
                        document
                          .elementFromPoint(x + dx, y + dy)
                          ?.closest('.flow-edge') === edge,
                    ),
                  )
                )
                  return { x, y };
              }
            }
            return null;
          });
        if (point) await page.mouse.move(point.x, point.y);
        return hovered.count();
      })
      .toBe(1);
    await hovered.click();
    await expect(map.locator('.flow-edge-popover')).toBeVisible();
    await hovered.press('Escape');
    await page.mouse.move(0, 0);
    await map.locator('[data-canvas-fit]').focus();
    await expect(label.locator('..')).toHaveCSS('opacity', '0');
    await label.focus();
    await expect(label.locator('..')).toHaveCSS('opacity', '1');
    await label.press('Enter');
    await expect(map.locator('.flow-edge-popover')).toBeVisible();
    await label.press('Escape');
    await map.locator('[data-canvas-fit]').focus();
    await expect(label.locator('..')).toHaveCSS('opacity', '0');
    expect(state.errors).toEqual([]);
    expect(state.requests.every((request) => request.startsWith('GET '))).toBe(
      true,
    );
  });
}

test('transparent on-demand connection labels do not intercept the canvas and remain reachable by keyboard', async ({
  page,
  browserName,
}) => {
  await fixture(page);
  await openMap(page);
  await page.locator('[data-workspace-map] [data-map-relations]').click();
  await expect(
    page.locator('[data-workspace-map] .flow-labels-on-demand'),
  ).toBeVisible();
  const label = page.locator('[data-workspace-map] .flow-edge-label').first();
  const point = await label.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + 3 };
  });
  await page.mouse.move(point.x, point.y);
  await expect(label.locator('..')).toHaveCSS('opacity', '0');
  expect(
    await label.evaluate((element, point) => {
      const hit = document.elementFromPoint(point.x, point.y);
      return hit === element || (hit !== null && element.contains(hit));
    }, point),
  ).toBe(false);
  await label.focus();
  await expect(label.locator('..')).toHaveCSS('opacity', '1');
  await label.press('Enter');
  await expect(label).toHaveAttribute('aria-expanded', 'true');
  await expect(
    page.getByRole('region', { name: '连接详情', exact: true }),
  ).toBeVisible();
  // This WebKit environment uses Alt+Tab to include ordinary buttons.
  await label.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  const close = page
    .getByRole('region', { name: '连接详情', exact: true })
    .getByRole('button', { name: '关闭详情', exact: true });
  await expect(close).toBeFocused();
  await close.press('Escape');
  await expect(label).toHaveAttribute('aria-expanded', 'false');
  await expect(label).toBeFocused();
  await label.press('Enter');
  await close.press('Enter');
  await expect(label).toHaveAttribute('aria-expanded', 'false');
  await expect(label).toBeFocused();
});

test('a failed map read restores explicit retry focus and preserves a newer control', async ({
  page,
}) => {
  const state = await fixture(page);
  let failed = true,
    gate: Promise<void> | undefined;
  await page.route('**/api/tasks', async (route) => {
    await gate;
    return failed
      ? route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } })
      : route.fallback();
  });
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  const retry = map.locator('[data-map-retry]');
  await expect(retry).toBeVisible();
  failed = false;
  await retry.click();
  await expect(map.locator('[data-map-refresh]')).toBeFocused();
  failed = true;
  await map.locator('[data-map-refresh]').click();
  await expect(retry).toBeFocused();
  let release!: () => void;
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  failed = false;
  await retry.click();
  await expect(map.locator('.workflow-map-loading')).toBeVisible();
  const newer = page.locator('#nav-all');
  await newer.focus();
  release();
  await expect(map.locator('.react-flow')).toBeVisible();
  await expect(newer).toBeFocused();
  expect(state.errors).toEqual([]);
});

test('empty map states hide inapplicable tools and release detached canvas observers across scope and refresh', async ({
  page,
}, info) => {
  await page.addInitScript(() => {
    const targets = new Map<ResizeObserver, Set<Element>>();
    const Native = window.ResizeObserver;
    window.ResizeObserver = class extends Native {
      observe(target: Element, options?: ResizeObserverOptions) {
        const set = targets.get(this) ?? new Set<Element>();
        set.add(target);
        targets.set(this, set);
        super.observe(target, options);
      }
      unobserve(target: Element) {
        targets.get(this)?.delete(target);
        super.unobserve(target);
      }
      disconnect() {
        targets.delete(this);
        super.disconnect();
      }
    };
    (
      window as Window & { detachedMapObservers?: () => number }
    ).detachedMapObservers = () =>
      [...targets.values()].reduce(
        (n, set) => n + [...set].filter((e) => !e.isConnected).length,
        0,
      );
  });
  const state = await fixture(page);
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await expect(map.locator('.react-flow')).toBeVisible();
  const scope = map.getByRole('combobox', { name: '关系图范围', exact: true });
  await scope.selectOption('example');
  await expect(map.locator('.workflow-map-empty')).toBeVisible();
  await expect(map.locator('[data-map-relations]')).toBeHidden();
  await expect(map.locator('.workflow-map-legend')).toBeHidden();
  await expect(scope).toBeVisible();
  const detached = () =>
    page.evaluate(() =>
      (
        window as Window & { detachedMapObservers: () => number }
      ).detachedMapObservers(),
    );
  await expect.poll(detached).toBe(0);
  await auditAcrossThemes(page, info, 'workflow-filtered-empty');
  await scope.selectOption('all');
  await expect(map.locator('.react-flow')).toBeVisible();
  await expect(map.locator('[data-map-relations]')).toBeVisible();
  await expect(map.locator('.workflow-map-legend')).toBeVisible();
  const original = structuredClone(state.tasks);
  await page.route('**/api/topics', (route) =>
    state.tasks.length
      ? route.fallback()
      : route.fulfill({ json: { items: [] } }),
  );
  await page.route('**/api/tables', (route) =>
    state.tasks.length
      ? route.fallback()
      : route.fulfill({ json: { items: [] } }),
  );
  state.tasks.splice(0);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tasks', async (route) => {
    await gate;
    return route.fallback();
  });
  await map.locator('[data-map-refresh]').click();
  await expect(map.locator('.workflow-map-loading')).toBeVisible();
  await expect.poll(detached).toBe(0);
  release();
  await expect(map.locator('.workflow-map-empty')).toBeVisible();
  await expect(map.locator('[data-map-scope]')).toBeHidden();
  await expect(map.locator('[data-map-relations]')).toBeHidden();
  await expect(map.locator('[data-map-refresh]')).toBeFocused();
  await expect.poll(detached).toBe(0);
  state.tasks.push(...original);
  await map.locator('[data-map-refresh]').click();
  await expect(map.locator('.react-flow')).toBeVisible();
  await expect(map.locator('[data-map-scope]')).toBeVisible();
  await expect(map.locator('[data-map-relations]')).toBeVisible();
  await expect(map.locator('[data-map-refresh]')).toBeFocused();
  expect(state.errors).toEqual([]);
});

test('an older definition response cannot replace the refreshed output details', async ({
  page,
}) => {
  const state = await fixture(page);
  let calls = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tasks/' + a, async (route) => {
    const initial = ++calls === 1;
    if (initial) await gate;
    return route.fulfill({
      json: {
        task: {
          definition: {
            nodes: [],
            datasets: [
              {
                name: 'archive',
                title: initial ? '过期的结果声明' : '当前的结果声明',
              },
            ],
          },
        },
      },
    });
  });
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await expect(map.locator('.react-flow')).toBeVisible();
  await expect.poll(() => calls).toBe(1);
  state.tasks[0].revision++;
  await map.locator('[data-map-refresh]').click();
  await expect(map.locator('.react-flow')).toBeVisible();
  await expect.poll(() => calls).toBe(2);
  await map.locator('[data-node-label="原始内容整理"]').click();
  await expect(map.getByText('当前的结果声明', { exact: true })).toBeVisible();
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/tasks/' + a,
  );
  release();
  await (await response).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(map.getByText('当前的结果声明', { exact: true })).toBeVisible();
  await expect(map.getByText('过期的结果声明', { exact: true })).toHaveCount(0);
  expect(state.errors).toEqual([]);
});

test('workflow detail addresses restore identity on reload and browser Back restores the map', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto('/#tasks');
  const map = page.locator('[data-workspace-map]');
  await map.locator('[data-node-label="原始内容整理"]').click();
  await map.getByRole('button', { name: '进入工作流', exact: true }).click();
  await expect(page).toHaveURL(new RegExp('#tasks/' + a + '$'));
  await expect(page.locator('[data-task-title]')).toHaveText('原始内容整理');
  await page.reload();
  await expect(page.locator('[data-task-title]')).toHaveText('原始内容整理');
  await page.goBack();
  await expect(page).toHaveURL(/#tasks$/);
  await expect(map).toBeVisible();
  await map.locator('[data-node-label="原始内容整理"]').click();
  await map.getByRole('button', { name: '进入工作流', exact: true }).click();
  await expect(page).toHaveURL(new RegExp('#tasks/' + a + '$'));
  await expect(page.locator('[data-task-title]')).toHaveText('原始内容整理');
  expect(state.errors).toEqual([]);
});

test('an older workflow read cannot unlock a newer historical run that is still loading', async ({
  page,
}) => {
  const state = await fixture(page);
  let releaseIndex!: () => void, releaseRun!: () => void;
  const indexGate = new Promise<void>((resolve) => {
    releaseIndex = resolve;
  });
  const runGate = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });
  let runPending = false;
  const historicalId = '99999999-9999-4999-8999-999999999999';
  await page.route('**/api/tasks', async (route) => {
    await indexGate;
    return route.fallback();
  });
  await page.route('**/api/task-runs/' + historicalId, async (route) => {
    runPending = true;
    await runGate;
    return route.fulfill({
      json: {
        run: {
          id: historicalId,
          taskId: b,
          revision: 1,
          status: 'succeeded',
          trigger: 'manual',
          startedAt: '2026-11-29T08:00:00Z',
          definition: {
            name: '专题发布',
            enabled: true,
            intervalSeconds: 600,
            timeoutSeconds: 600,
            input: null,
            nodes: [
              {
                id: 'publish',
                name: '发布内容',
                dependsOn: [],
                code: 'export default async function(){return null}',
                tools: [],
                mcp: [],
                timeoutSeconds: 60,
              },
            ],
          },
          steps: [
            {
              nodeId: 'publish',
              status: 'succeeded',
              events: [],
              input: null,
              output: { done: true },
            },
          ],
        },
        results: [],
      },
    });
  });
  await page.goto('/#tasks/' + a);
  await expect(page.locator('[data-task-title]')).toHaveText('原始内容整理');
  await page.goto('/#tasks/' + b + '?run=' + historicalId);
  await expect(page.locator('[data-task-title]')).toHaveText('专题发布');
  await expect(page.locator('#chat-input')).toBeDisabled();
  const indexResponse = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/tasks',
  );
  releaseIndex();
  await (await indexResponse).finished();
  await expect.poll(() => runPending).toBe(true);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(page.locator('#chat-input')).toBeDisabled();
  expect(
    new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('run'),
  ).toBe(historicalId);
  releaseRun();
  await expect(page.locator('[data-run-heading]')).toBeVisible();
  await expect(page.locator('#chat-input')).toBeEnabled();
  await expect(page.locator('[data-task-title]')).toHaveText('专题发布');
  expect(state.errors).toEqual([]);
});

test('an initial workflow read exposes only recovery until an explicit retry succeeds', async ({
  page,
}, info) => {
  const state = await fixture(page);
  let failed = true;
  let reads = 0;
  await page.route('**/api/tasks/' + a, (route) => {
    reads++;
    return failed
      ? route.fulfill({ status: 404, json: { error: 'TASK_NOT_FOUND' } })
      : route.fallback();
  });
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  await page.goto('/#tasks/' + a);
  const card = page.locator('[data-task-flow] .task-card');
  await expect(card.locator('[data-task-title]')).toHaveText('工作流暂不可用');
  await expect(card.locator('.task-primary-actions')).toBeHidden();
  await expect(card.locator('.task-view-tabs')).toBeHidden();
  await expect(card.locator('[data-task-page-panel=flow]')).toBeHidden();
  await expect(card.locator('[data-task-error]')).not.toContainText('已有编辑');
  await expect(page.locator('.task-workflow-model')).toBeHidden();
  await expect(page.locator('.task-assistant')).toBeHidden();
  expect(reads).toBe(1);
  const before = reads;
  failed = false;
  await card.getByRole('button', { name: '刷新', exact: true }).click();
  await expect.poll(() => reads, { timeout: 1000 }).toBeGreaterThan(before);
  await expect(card.locator('[data-task-title]')).toHaveText('原始内容整理');
  await expect(card.locator('.task-primary-actions')).toBeVisible();
  await expect(card.locator('[data-task-error]')).toBeEmpty();
  await expect(page.locator('.task-workflow-model')).toBeVisible();
  await expect(page.locator('.task-assistant')).toBeVisible();
  await expect(
    card.getByRole('button', { name: '刷新', exact: true }),
  ).toBeFocused();
  await page.clock.resume();
  await auditAcrossThemes(page, info, 'workflow-recovered-detail');
  expect(state.errors).toEqual([]);
});

test('an unavailable direct workflow link offers honest recovery and never follows an external parent', async ({
  page,
}, info) => {
  const state = await fixture(page);
  let failed = true;
  await page.route('**/api/tasks/' + a, (route) =>
    failed
      ? route.fulfill({ status: 404, json: { error: 'TASK_NOT_FOUND' } })
      : route.fallback(),
  );
  await page.goto(
    '/#tasks/' +
      a +
      '?from=' +
      encodeURIComponent('https://example.invalid/#topic/' + topicId),
  );
  const card = page.locator('[data-task-flow] .task-card');
  await expect(card.locator('[data-task-error]')).toContainText(
    '暂时无法读取这个工作流',
  );
  await expect(card.locator('[data-task-title]')).toHaveText('工作流暂不可用');
  await expect(page.locator('#return-topic')).toBeHidden();
  expect(new URL(page.url()).hostname).toBe('127.0.0.1');
  await auditAcrossThemes(page, info, 'workflow-direct-unavailable');
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({
      path: info.outputPath(`unavailable-${width}.png`),
      fullPage: true,
    });
  }
  failed = false;
  await card.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(card.locator('[data-task-title]')).toHaveText('原始内容整理');
  await expect(card.locator('.react-flow')).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('pending workflow recovery is visible and cannot steal focus after leaving its action', async ({
  page,
}, info) => {
  const state = await fixture(page);
  let release!: () => void;
  let pending = true;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lastRun = '99999999-9999-4999-8999-999999999999';
  const definition = {
    name: '原始内容整理',
    description: '保留出处',
    enabled: false,
    intervalSeconds: 600,
    timeoutSeconds: 600,
    input: null,
    nodes: [
      {
        id: 'read',
        name: '读取输入',
        description: '',
        dependsOn: [],
        code: 'export default async function(){return null}',
        tools: [],
        mcp: [],
        timeoutSeconds: 60,
      },
    ],
  };
  const run = {
    id: lastRun,
    taskId: a,
    revision: 1,
    status: 'failed',
    trigger: 'manual',
    startedAt: '2026-11-29T08:00:00Z',
    definition,
    steps: [],
  };
  await page.route('**/api/tasks/' + a, (route) =>
    route.fulfill({
      json: {
        task: { id: a, revision: 1, definition },
        runs: [run],
      },
    }),
  );
  await page.route('**/api/task-runs/' + lastRun, async (route) => {
    if (pending) await gate;
    return route.fulfill({ json: { run, results: [] } });
  });
  await page.goto('/#tasks/' + a);
  const card = page.locator('[data-task-flow] .task-card');
  await expect(card.locator('[data-task-title]')).toHaveText('加载任务…');
  await expect(card.locator('[data-task-content]')).toBeHidden();
  await expect(page.locator('.task-workflow-model')).toBeHidden();
  await expect(page.locator('.task-assistant')).toBeHidden();
  await card.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(
    card.getByRole('button', { name: '刷新中…', exact: true }),
  ).toBeDisabled();
  const other = page.locator('.task-resource-menu summary');
  await other.focus();
  await auditAcrossThemes(page, info, 'workflow-pending-recovery');
  await other.focus();
  pending = false;
  release();
  await expect(card.locator('[data-task-title]')).toHaveText('原始内容整理');
  await expect(
    card.getByRole('button', { name: '刷新', exact: true }),
  ).toBeEnabled();
  await expect(other).toBeFocused();
  expect(state.errors).toEqual([]);
});

for (const touch of [false, true])
  test.describe(`${touch ? 'touch' : 'pointer'} map selector affordance`, () => {
    test.use({ hasTouch: touch });
    for (const width of [320, 1600])
      for (const theme of ['light', 'dark'] as const)
        test(`${theme} scope remains a recognizable native selector at${width}`, async ({
          page,
        }, info) => {
          await page.emulateMedia({ colorScheme: theme });
          await page.setViewportSize({ width, height: 800 });
          const f = await fixture(page);
          await openMap(page);
          const scope = page.locator('[data-workspace-map] [data-map-scope]');
          const metrics = await scope.evaluate((el) => {
            const s = getComputedStyle(el),
              r = el.getBoundingClientRect();
            return {
              appearance: s.appearance,
              image: s.backgroundImage,
              padding: Number.parseFloat(s.paddingRight),
              width: r.width,
              height: r.height,
            };
          });
          expect
            .soft(metrics.appearance !== 'none' || metrics.image !== 'none')
            .toBe(true);
          if (metrics.appearance === 'none')
            expect.soft(metrics.padding).toBeGreaterThanOrEqual(23);
          expect.soft(metrics.height).toBeGreaterThanOrEqual(touch ? 44 : 24);
          await scope.focus();
          await expect(scope).toBeFocused();
          await scope.press('Tab');
          await expect(
            page.locator('[data-workspace-map] [data-map-relations]'),
          ).toBeFocused();
          await scope.selectOption('example');
          await expect(scope).toHaveValue('example');
          await scope.selectOption(topicId);
          await expect(scope).toHaveValue(topicId);
          await expect(
            page.locator('[data-workspace-map] .kind-workflow'),
          ).toHaveCount(2);
          if (touch)
            for (const control of await page
              .locator('.workflow-map-tools :is(select,button):visible')
              .all()) {
              const r = await control.boundingBox();
              expect(
                Math.round(r!.height * 1000) / 1000,
              ).toBeGreaterThanOrEqual(44);
              expect(
                await control.evaluate((el) => {
                  const r = el.getBoundingClientRect();
                  return el.contains(
                    document.elementFromPoint(
                      r.x + r.width / 2,
                      r.y + r.height / 2,
                    ),
                  );
                }),
              ).toBe(true);
            }
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
          expect(
            f.requests.filter((request) => !request.startsWith('GET ')),
          ).toEqual([]);
          await page.screenshot({
            path: info.outputPath('map-scope-selector.png'),
          });
        });
  });

for (const width of [320, 390, 520, 521, 650, 1600])
  for (const language of ['zh', 'en'])
    test(`scope and action labels remain readable in ${language} at${width}`, async ({
      page,
    }, info) => {
      await fixture(page);
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.route('**/api/settings', (route) =>
        route.fulfill({ json: { language } }),
      );
      await page.setViewportSize({ width, height: 650 });
      await page.goto('/#tasks');
      await expect(
        page.locator('[data-workspace-map] .kind-workflow'),
      ).toHaveCount(3);
      const scope = page.locator('[data-map-scope]');
      await expect(scope).toHaveValue('all');
      const metrics = await scope.evaluate((el) => {
        const s = getComputedStyle(el),
          canvas = document.createElement('canvas'),
          ctx = canvas.getContext('2d')!;
        ctx.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
        return {
          text: ctx.measureText(
            (el as HTMLSelectElement).selectedOptions[0].text,
          ).width,
          available:
            el.clientWidth -
            parseFloat(s.paddingLeft) -
            parseFloat(s.paddingRight),
        };
      });
      await page.screenshot({ path: info.outputPath('phone-scope-label.png') });
      expect(metrics.available).toBeGreaterThanOrEqual(metrics.text - 1);
      for (const button of await page
        .locator('.workflow-map-tools button:visible')
        .all())
        expect(
          await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
    });

test.describe('touch graph captions', () => {
  test.use({ hasTouch: true });
  for (const theme of ['light', 'dark'] as const)
    test(`${theme} group captions allow panning and shared controls retain touch bounds`, async ({
      page,
    }) => {
      await fixture(page);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: 320, height: 650 });
      await page.goto('/#tasks');
      await expect(
        page.locator('[data-workspace-map] .kind-workflow'),
      ).toHaveCount(3);
      await expect(
        page.getByRole('group', { name: '独立链路', exact: true }),
      ).toHaveCount(0);
      const frameButtons = page.locator('.flow-chain-frame button');
      await expect(frameButtons).toHaveCount(0);
      await expect(page.locator('.flow-chain-caption')).toHaveText([
        '原始内容整理',
        '独立的其他工作流',
      ]);
      const caption = page.locator('.flow-chain-caption').first();
      const canvas = page.locator('[data-workspace-map] .flow-viewport');
      await canvas.focus();
      // Reach the caption through the public pan controls, independently of
      // the initial camera position, then exercise dragging across its text.
      for (let step = 0; step < 20; step++) {
        const bounds = (await caption.boundingBox())!;
        const frame = (await canvas.boundingBox())!;
        const nav = (await page
          .locator('[data-workspace-map] [data-flow-toolbar]')
          .boundingBox())!;
        const tools = (await page
          .locator('.flow-canvas-controls')
          .boundingBox())!;
        const x = bounds.x + bounds.width / 2,
          y = bounds.y + bounds.height / 2;
        const direction =
          x < frame.x + 24
            ? 'ArrowLeft'
            : x > frame.x + frame.width - 24
              ? 'ArrowRight'
              : y < Math.max(frame.y, nav.y + nav.height) + 20
                ? 'ArrowUp'
                : y > Math.min(650, tools.y) - 20
                  ? 'ArrowDown'
                  : '';
        if (!direction) break;
        await canvas.press(direction);
      }
      await expect(caption).toBeInViewport();
      const titleBounds = (await caption.boundingBox())!;
      const pan = page.locator('[data-workspace-map] .react-flow__viewport');
      const beforePan = await pan.getAttribute('style');
      await page.mouse.move(
        titleBounds.x + titleBounds.width / 2,
        titleBounds.y + titleBounds.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(
        titleBounds.x + titleBounds.width / 2 + 45,
        titleBounds.y + titleBounds.height / 2 + 20,
        { steps: 5 },
      );
      await page.mouse.up();
      await expect(pan).not.toHaveAttribute('style', beforePan!);
      for (let step = 0; step < 4; step++)
        await page.locator('[data-workspace-map] [data-canvas-out]').click();
      for (const button of await page
        .locator('[data-workspace-map] .flow-canvas-controls button')
        .all())
        expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await expect(frameButtons).toHaveCount(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    });
});
