import { expect, test, type Page } from '@playwright/test';

const taskId = 'a1111111-1111-4111-8111-111111111111';
const latestId = 'b2222222-2222-4222-8222-222222222222';
const olderId = 'c3333333-3333-4333-8333-333333333333';
const at = '2026-12-04T00:00:00Z';
const task = {
  id: taskId,
  name: '持续发现目标',
  objective: '查看完整的来源依据',
  guidance: '保留原始证据',
  enabled: false,
  mode: 'find',
  intervalSeconds: 86400,
  nextRunAt: at,
  summary: '',
  nextActions: [],
};
const record = (id: string, question: string) => ({
  id,
  taskId,
  status: 'interrupted',
  trigger: 'manual',
  startedAt: at,
  finishedAt: at,
  summary: question,
  errorCode: null,
  sourceIds: [],
  toolCalls: 1,
  tokens: 10,
  usageEstimated: false,
  details: {
    mode: 'find',
    steps: [],
    plan: { question, searches: [], queries: [] },
    findings: [],
    pages: [],
  },
});

async function fixture(
  page: Page,
  options: {
    holdList?: boolean;
    holdRun?: boolean;
    running?: boolean;
    failedRun?: boolean;
    outsideHistory?: boolean;
  } = {},
) {
  let releaseList!: () => void, releaseRun!: () => void;
  const listGate = new Promise<void>((resolve) => (releaseList = resolve));
  const runGate = new Promise<void>((resolve) => (releaseRun = resolve));
  const records = [
    record(latestId, '当前完整计划'),
    record(olderId, '历史完整计划'),
  ];
  if (options.running)
    Object.assign(records[0], { status: 'running', finishedAt: null });
  const requests: { path: string; query: string }[] = [];
  let failures = options.failedRun ? 1 : 0;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    requests.push({ path: url.pathname, query: url.search });
    const json = (value: unknown) => route.fulfill({ json: value });
    if (url.pathname === '/api/settings') return json({ language: 'zh' });
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return json({ sources: [], serverTime: at });
    if (url.pathname === '/api/research/search-provider')
      return json({ provider: null });
    if (url.pathname === '/api/research/tasks') {
      if (options.holdList) await listGate;
      return json({
        items: [
          {
            ...task,
            lastRun: { ...records[0], details: undefined, savedSources: 0 },
          },
        ],
      });
    }
    if (url.pathname === '/api/research/tasks/' + taskId)
      return json({
        task,
        runs: records
          .filter((run) => !options.outsideHistory || run.id === latestId)
          .map(({ details: _details, ...summary }) => summary),
        candidates: [],
        moreRuns: false,
        moreCandidates: false,
      });
    const run = records.find(
      (run) => url.pathname === '/api/research/runs/' + run.id,
    );
    if (run) {
      if (options.holdRun) await runGate;
      if (failures-- > 0)
        return route.fulfill({
          status: 503,
          json: { error: 'SERVICE_UNAVAILABLE' },
        });
      return json(run);
    }
    return json({ items: [] });
  });
  return { records, requests, errors, releaseList, releaseRun };
}
const open = (page: Page) => page.goto('/#research/' + taskId);
const ready = (page: Page) =>
  expect(
    page.getByRole('heading', { name: '当前完整计划', exact: true }),
  ).toBeVisible();
const runReads = (requests: { path: string }[]) =>
  requests.filter((request) => request.path.startsWith('/api/research/runs/'));

test('direct discovery content and the selected run load while the inventory is still pending', async ({
  page,
}) => {
  const state = await fixture(page, { holdList: true });
  try {
    await open(page);
    await expect(page.locator('[data-research-name]')).toHaveText(task.name);
    await ready(page);
    expect(runReads(state.requests).map((request) => request.path)).toEqual([
      '/api/research/runs/' + latestId,
    ]);
    expect(
      state.requests.find(
        (request) => request.path === '/api/research/tasks/' + taskId,
      )?.query,
    ).toContain('history=summary');
    state.releaseList();
    await ready(page);
    expect(state.errors).toEqual([]);
  } finally {
    state.releaseList();
  }
});

test('task controls appear before evidence arrives and never imply this is the first investigation', async ({
  page,
}) => {
  const state = await fixture(page, { holdRun: true });
  try {
    await open(page);
    await expect(page.locator('[data-research-name]')).toHaveText(task.name);
    await expect(
      page.getByText('正在读取这次运行…', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { name: '从第一轮调查开始' }),
    ).toHaveCount(0);
    await expect(page.locator('#research-run-select')).toBeEnabled();
    state.releaseRun();
    await ready(page);
    expect(state.errors).toEqual([]);
  } finally {
    state.releaseRun();
  }
});

test('history evidence is fetched only when selected, with full content still available', async ({
  page,
}) => {
  const state = await fixture(page);
  await open(page);
  await ready(page);
  expect(runReads(state.requests)).toHaveLength(1);
  await page.locator('#research-run-select').selectOption(olderId);
  await expect(
    page.getByRole('heading', { name: '历史完整计划', exact: true }),
  ).toBeVisible();
  expect(runReads(state.requests).map((request) => request.path)).toEqual([
    '/api/research/runs/' + latestId,
    '/api/research/runs/' + olderId,
  ]);
  await expect(page).toHaveURL(new RegExp('run=' + olderId));
  await page.reload();
  await expect(
    page.getByRole('heading', { name: '历史完整计划', exact: true }),
  ).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('polling a completed run does not redownload its evidence, while explicit refresh rechecks it', async ({
  page,
}) => {
  await page.clock.install();
  const state = await fixture(page);
  await open(page);
  await ready(page);
  await page.clock.fastForward(16_000);
  await expect
    .poll(
      () =>
        state.requests.filter(
          (request) => request.path === '/api/research/tasks/' + taskId,
        ).length,
    )
    .toBeGreaterThanOrEqual(2);
  expect(runReads(state.requests)).toHaveLength(1);
  await page.locator('[data-research-action=refresh]').click();
  await expect.poll(() => runReads(state.requests).length).toBe(2);
  expect(state.errors).toEqual([]);
});

test('active-run polling still refreshes current progress', async ({
  page,
}) => {
  await page.clock.install();
  const state = await fixture(page, { running: true });
  await open(page);
  await ready(page);
  state.records[0].details.plan.question = '新的执行进度';
  await page.clock.fastForward(3_000);
  await expect(
    page.getByRole('heading', { name: '新的执行进度', exact: true }),
  ).toBeVisible();
  expect(runReads(state.requests).length).toBeGreaterThanOrEqual(2);
  expect(state.errors).toEqual([]);
});

test('a failed latest-run read keeps task controls and retries that record directly', async ({
  page,
}) => {
  const state = await fixture(page, { failedRun: true });
  await open(page);
  await expect(
    page.getByRole('heading', { name: '运行记录暂不可用', exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-research-name]')).toHaveText(task.name);
  await expect(
    page.getByRole('heading', { name: '从第一轮调查开始' }),
  ).toHaveCount(0);
  await page
    .locator('[data-research-run-status]')
    .getByRole('button', { name: '重试', exact: true })
    .click();
  await ready(page);
  expect(runReads(state.requests)).toHaveLength(2);
  expect(state.errors).toEqual([]);
});

test('a completed bookmarked run outside the history page is retained between polls and explicitly refreshable', async ({
  page,
}) => {
  await page.clock.install();
  const state = await fixture(page, { outsideHistory: true });
  await page.goto('/#research/' + taskId + '?run=' + olderId);
  await expect(
    page.getByRole('heading', { name: '历史完整计划', exact: true }),
  ).toBeVisible();
  await page.clock.fastForward(16_000);
  await expect
    .poll(
      () =>
        state.requests.filter(
          (request) => request.path === '/api/research/tasks/' + taskId,
        ).length,
    )
    .toBeGreaterThanOrEqual(2);
  expect(runReads(state.requests)).toHaveLength(1);
  await page.locator('[data-research-action=refresh]').click();
  await expect.poll(() => runReads(state.requests).length).toBe(2);
  expect(state.errors).toEqual([]);
});
