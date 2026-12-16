import { expect, test, type Page } from '@playwright/test';

const at = '2026-12-03T00:00:00Z';
const task = (id: string, name: string) => ({
  id,
  name,
  objective: name,
  guidance: '',
  mode: 'find',
  enabled: false,
  intervalSeconds: 604800,
  nextRunAt: at,
  summary: '',
  nextActions: [],
});
const existing = [task('alpha', '已有调查甲'), task('beta', '已有调查乙')];
const created = task('created', '新的直接调查');
const run = (id: string) => ({
  id,
  status: 'succeeded',
  startedAt: at,
  finishedAt: at,
  trigger: 'manual',
  summary: '调查已完成 ' + id,
  sourceIds: [],
  toolCalls: 1,
  tokens: 1,
  details: { mode: 'find', steps: [], findings: [] },
});

async function fixture(
  page: Page,
  hooks: {
    create?: () => Promise<'fail' | void>;
    start?: () => Promise<'fail' | 'accepted-error' | void>;
  } = {},
) {
  const counts = { created: 0, started: 0, reads: 0 };
  let runStarted = false;
  let createdTask = structuredClone(created);
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const reply = (json: unknown) => route.fulfill({ json });
    if ((path === '/api/overview' || path === '/api/sources/catalog')) return reply({ sources: [], serverTime: at });
    if (path === '/api/settings') return reply({ language: 'zh' });
    if (path === '/api/research/tasks' && req.method() === 'POST') {
      if ((await hooks.create?.()) === 'fail')
        return route.fulfill({
          status: 503,
          json: { error: 'RESEARCH_UNAVAILABLE' },
        });
      counts.created++;
      const input = req.postDataJSON();
      createdTask = {
        ...created,
        name: input.name,
        objective: input.objective,
      };
      return reply(createdTask);
    }
    if (path === '/api/research/tasks/created/run' && req.method() === 'POST') {
      counts.started++;
      const outcome = await hooks.start?.();
      if (outcome === 'accepted-error') runStarted = true;
      if (outcome === 'fail' || outcome === 'accepted-error')
        return route.fulfill({
          status: 503,
          json: { error: 'START_UNAVAILABLE' },
        });
      runStarted = true;
      return reply(run('new-run'));
    }
    if (path === '/api/research/tasks') {
      counts.reads++;
      return reply({
        items: counts.created ? [...existing, createdTask] : existing,
      });
    }
    const selected = [...existing, createdTask].find(
      (t) => path === '/api/research/tasks/' + t.id,
    );
    if (selected)
      return reply({
        task: selected,
        runs:
          selected.id === 'created'
            ? runStarted
              ? [run('new-run')]
              : []
            : [run(selected.id + '-run')],
        candidates: [],
        moreRuns: false,
        moreCandidates: false,
      });
    return reply({ items: [] });
  });
  await page.goto('/#research');
  await expect(page.locator('[data-research-name]')).toHaveText('已有调查甲');
  await page.getByRole('button', { name: '直接找来源', exact: true }).click();
  await page
    .getByLabel('想找什么来源？', { exact: true })
    .fill(created.objective);
  return counts;
}

test('pending one-off creation freezes the submitted goal and does not replace another selected task', async ({
  page,
}) => {
  let releaseCreate!: () => void, releaseStart!: () => void;
  const createGate = new Promise<void>((resolve) => (releaseCreate = resolve));
  const startGate = new Promise<void>((resolve) => (releaseStart = resolve));
  const counts = await fixture(page, {
    create: () => createGate,
    start: () => startGate,
  });
  await page.getByRole('button', { name: '开始调查', exact: true }).click();
  await expect(
    page.getByLabel('想找什么来源？', { exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole('button', { name: '正在创建任务…', exact: true }),
  ).toBeDisabled();
  await page.locator('[data-research-topic=beta]').click();
  await expect(page.locator('[data-research-name]')).toHaveText('已有调查乙');
  releaseCreate();
  await expect(page.locator('[data-research-quick-status]')).toContainText(
    '正在启动调查',
  );
  await expect(page.locator('[data-research-name]')).toHaveText('已有调查乙');
  releaseStart();
  await expect(page.locator('[data-research-quick-status]')).toContainText(
    '已开始调查',
  );
  await expect(page.locator('[data-research-name]')).toHaveText('已有调查乙');
  await expect(page.locator('#research-run-select')).toHaveValue('');
  await expect(page.locator('[data-research-run]')).toContainText(
    '调查已完成 beta-run',
  );
  await expect.poll(() => counts.created).toBe(1);
});

test('creation failures retain the entered goal and expose an honest retry state', async ({
  page,
}) => {
  let failed = true;
  const counts = await fixture(page, {
    create: async () => (failed ? 'fail' : undefined),
  });
  await page.getByRole('button', { name: '开始调查', exact: true }).click();
  await expect(page.locator('[data-research-quick-status]')).toContainText(
    '输入已保留',
  );
  await expect(page.getByLabel('想找什么来源？', { exact: true })).toHaveValue(
    created.objective,
  );
  await expect(
    page.getByLabel('想找什么来源？', { exact: true }),
  ).toBeEnabled();
  failed = false;
  await page.getByRole('button', { name: '开始调查', exact: true }).click();
  await expect(page.locator('[data-research-quick-status]')).toContainText(
    '已开始调查',
  );
  expect(counts.created).toBe(1);
});

test('a failed start keeps the created task and retry does not create it again', async ({
  page,
}) => {
  let failed = true;
  const counts = await fixture(page, {
    start: async () => (failed ? 'fail' : undefined),
  });
  await page.getByRole('button', { name: '开始调查', exact: true }).click();
  const notice = page.locator('[data-research-quick-status]');
  await expect(notice).toContainText('已创建，但启动结果未确认');
  await expect(page.locator('[data-research-quick]')).toBeHidden();
  await expect(page.locator('[data-research-name]')).toHaveText(created.name);
  await notice.getByRole('button', { name: '查看任务', exact: true }).click();
  failed = false;
  await page.locator('[data-research-action=run]').click();
  await expect(notice).toContainText('已开始调查');
  await expect(notice).not.toHaveClass(/is-error/);
  await expect(page.locator('#research-run-select')).toHaveValue('');
  await expect(page.locator('[data-research-run]')).toContainText(
    '调查已完成 new-run',
  );
  expect(counts.created).toBe(1);
  expect(counts.started).toBe(2);
});

test('leaving during creation keeps accepted work from taking over the page on return', async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const counts = await fixture(page, { create: () => gate });
  await page.getByRole('button', { name: '开始调查', exact: true }).click();
  await page.locator('#nav-settings').click();
  release();
  await expect.poll(() => counts.started).toBe(1);
  await page.locator('#nav-research').click();
  await expect(page.locator('[data-research-name]')).toHaveText('已有调查甲');
  await expect(page.locator('[data-research-quick-status]')).toContainText(
    created.name,
  );
  await page
    .locator('[data-research-quick-status]')
    .getByRole('button', { name: '查看任务', exact: true })
    .click();
  await expect(page.locator('[data-research-name]')).toHaveText(created.name);
});

test('a start error is reconciled with the actual recorded run before offering another attempt', async ({
  page,
}) => {
  const counts = await fixture(page, { start: async () => 'accepted-error' });
  await page.getByRole('button', { name: '开始调查', exact: true }).click();
  const notice = page.locator('[data-research-quick-status]');
  await expect(notice).toContainText('已有调查运行');
  await expect(notice).not.toHaveClass(/is-error/);
  await notice.getByRole('button', { name: '查看任务', exact: true }).click();
  await expect(page.locator('[data-research-name]')).toBeFocused();
  await expect(page.locator('#research-run-select')).toHaveValue('');
  await expect(page.locator('[data-research-run]')).toContainText(
    '调查已完成 new-run',
  );
  expect(counts.created).toBe(1);
  expect(counts.started).toBe(1);
});

for (const theme of ['light', 'dark'] as const) {
  for (const width of [320, 390, 650, 651, 768, 1024, 1440, 1920, 3840]) {
    test(`one-off feedback and recovery fit ${width}px in ${theme}`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: theme });
      await fixture(page, { start: async () => 'fail' });
      await page
        .getByLabel('想找什么来源？', { exact: true })
        .fill('持续关注的正式发布机构和原始信息渠道'.repeat(6));
      await page.getByRole('button', { name: '开始调查', exact: true }).click();
      const notice = page.locator('[data-research-quick-status]');
      await expect(notice).toContainText('启动结果未确认');
      const bounds = (await notice.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1);
      expect(
        await notice.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
      expect(bounds.height).toBeLessThan(330);
      expect(
        (await page.locator('[data-research-name]').boundingBox())!.height,
      ).toBeLessThan(110);
      await expect(notice.locator('details')).not.toHaveAttribute('open', '');
      const open = notice.getByRole('button', {
        name: '查看任务',
        exact: true,
      });
      // Firefox can report a 44px box as 43.999984px.
      const targetHeight = (await open.boundingBox())!.height;
      expect(Math.round(targetHeight * 1000) / 1000).toBeGreaterThanOrEqual(44);
      if (width === 320 || width === 1440)
        await page.screenshot({
          path: info.outputPath(`discovery-${theme}-${width}.png`),
          fullPage: true,
        });
      await notice.getByText('错误详情', { exact: true }).click();
      await expect(notice.locator('details p')).toHaveText('START_UNAVAILABLE');
      await page.locator('.research-head .research-brief > summary').click();
      await expect(page.locator('[data-research-objective]')).toHaveText(
        '持续关注的正式发布机构和原始信息渠道'.repeat(6),
      );
    });
  }
}
