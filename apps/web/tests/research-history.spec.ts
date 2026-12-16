import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
import { openNavigation } from './navigation';

const taskId = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const oldId = '33333333-3333-4333-8333-333333333333';
const latestId = '44444444-4444-4444-8444-444444444444';
const newerId = '55555555-5555-4555-8555-555555555555';
const topicId = '66666666-6666-4666-8666-666666666666';
const at = '2026-12-03T00:00:00Z';
const task = (id: string, name: string) => ({
  id,
  name,
  objective: name,
  guidance: '当前指导',
  mode: 'find',
  enabled: false,
  intervalSeconds: 86400,
  nextRunAt: at,
  summary: '',
  nextActions: [],
});
const tasks = [task(taskId, '长期发现目标'), task(otherId, '另一发现目标')];
function run(id: string, label: string, owner = taskId) {
  return {
    id,
    taskId: owner,
    status: 'partial',
    startedAt: id === oldId ? '2026-12-01T00:00:00Z' : at,
    finishedAt: at,
    trigger: 'manual',
    summary: label,
    sourceIds: [],
    toolCalls: 1,
    tokens: 10,
    usageEstimated: false,
    errorCode: null,
    details: {
      mode: 'find',
      steps: [],
      guidance: '当时指导 · ' + label,
      plan: { question: label, searches: [], queries: [] },
      findings: [],
    },
  };
}
async function fixture(page: Page) {
  const records = [run(latestId, '最新搜索计划'), run(oldId, '历史搜索计划')];
  const otherRuns = [run(newerId, '另一目标的搜索计划', otherId)];
  const archive = new Map(
    [...records, ...otherRuns].map((record) => [record.id, record]),
  );
  const candidates = [
    {
      id: 'candidate',
      name: '任务级候选',
      url: 'https://candidate.example/articles',
      discoveredFrom: 'https://candidate.example',
      reason: '已核对的候选频道',
      status: 'qualified',
      sourceId: null,
      sourceRunId: null,
      errorCode: null,
      evidence: [],
    },
  ];
  const feedback: Array<{ taskId?: string; runId?: string }> = [];
  const requests: string[] = [],
    errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/api/**', (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    requests.push(req.method() + ' ' + path);
    const json = (value: unknown) => route.fulfill({ json: value });
    if (path === '/api/settings') return json({ language: 'zh' });
    if ((path === '/api/overview' || path === '/api/sources/catalog')) return json({ sources: [], serverTime: at });
    if (path === '/api/research/tasks') return json({ items: tasks });
    const selected = tasks.find((t) => path === '/api/research/tasks/' + t.id);
    if (selected)
      return json({
        task: selected,
        candidates: selected.id === taskId ? candidates : [],
        runs: selected.id === taskId ? records : otherRuns,
        moreRuns: false,
        moreCandidates: false,
      });
    const record = [...archive.values()].find(
      (r) => path === '/api/research/runs/' + r.id,
    );
    if (record) return json(record);
    if (path === '/api/research/guidance') {
      feedback.push(req.postDataJSON());
      return json({
        reply: '已记录这次反馈',
        draft: {
          name: tasks[0].name,
          objective: tasks[0].objective,
          guidance: '待确认指导',
        },
      });
    }
    const topic = {
      id: topicId,
      name: '专题目标',
      revision: 1,
      objective: '持续研究',
      taskIds: [],
      researchTaskIds: [taskId],
      researchTasks: [tasks[0]],
      viewCount: 1,
      views: [
        {
          id: 'feed',
          title: '内容',
          tableId: 'published',
          layout: 'list',
          fields: [{ key: 'title', label: '标题' }],
          where: {},
        },
      ],
    };
    if (path === '/api/topics') return json({ items: [topic] });
    if (path === '/api/topics/' + topicId) return json({ topic });
    return json({ items: [] });
  });
  return { records, otherRuns, archive, feedback, requests, errors };
}
for (const width of [390, 1280, 1920])
  for (const theme of ['light', 'dark'] as const)
    test(`${theme} discovery switching gives its results room at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      const state = await fixture(page);
      await page.goto('/#research/' + taskId);
      await expect(page.locator('[data-research-name]')).toHaveText(
        tasks[0].name,
      );
      const browser = page.locator('[data-research-browser]');
      const summary = browser.locator(':scope > summary');
      if (width > 1050) await summary.click();
      await expect(browser).not.toHaveAttribute('open');
      const available = (await page
        .locator('[data-research-workbench]')
        .boundingBox())!;
      const detail = (await page
        .locator('[data-research-detail]')
        .boundingBox())!;
      expect(detail.width).toBeGreaterThanOrEqual(available.width - 2);
      await expect(page.getByLabel('定时挖掘')).toBeHidden();
      await summary.click();
      await page.getByRole('searchbox', { name: '搜索发现任务' }).fill('另一');
      await browser.locator('[data-research-topic]').click();
      const heading = page.locator('[data-research-name]');
      await expect(heading).toHaveText(tasks[1].name);
      if (width <= 1050) {
        await expect(browser).not.toHaveAttribute('open');
        await expect(heading).toBeFocused();
        expect((await heading.boundingBox())!.y).toBeGreaterThanOrEqual(56);
      } else await summary.click();
      await page.screenshot({
        path: info.outputPath(`discovery-results-${width}-${theme}.png`),
      });
      await summary.click();
      await expect(
        page.getByRole('searchbox', { name: '搜索发现任务' }),
      ).toHaveValue('另一');
      await summary.click();
      await page.locator('[data-research-settings] > summary').click();
      await expect(page.getByLabel('定时挖掘')).toBeVisible();
      await expect(
        page.getByRole('combobox', { name: '发现模型', exact: true }),
      ).toBeVisible();
      expect(
        state.requests.filter((request) => !request.startsWith('GET ')),
      ).toEqual([]);
      expect(state.errors).toEqual([]);
    });

test('a late discovery selection keeps newer focus after the compact picker closes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await page.goto('/#research/' + taskId);
  await expect(page.locator('[data-research-name]')).toHaveText(tasks[0].name);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/research/tasks/' + otherId, async (route) => {
    await gate;
    await route.fulfill({
      json: {
        task: tasks[1],
        candidates: [],
        runs: [],
        moreRuns: false,
        moreCandidates: false,
      },
    });
  });
  await page.locator('[data-research-browser] > summary').click();
  await page.locator(`[data-research-topic="${otherId}"]`).click();
  const newer = page.getByRole('button', { name: '直接找来源', exact: true });
  await newer.focus();
  release();
  await expect(page.locator('[data-research-name]')).toHaveText(tasks[1].name);
  await expect(newer).toBeFocused();
});

for (const width of [390, 1440])
  test(`an explicit discovery run keeps its evidence, address and topic return at ${width}px`, async ({
    page,
  }, info) => {
    const state = await fixture(page);
    await page.setViewportSize({ width, height: 900 });
    const parent =
      '#topic/' +
      topicId +
      '?' +
      new URLSearchParams({
        view: 'feed',
        q: '原始材料 & 证据',
        panel: 'overview',
      });
    await page.goto(
      '/#research/' + taskId + '?from=' + encodeURIComponent(parent),
    );
    await expect(
      page.getByRole('heading', { name: '最新搜索计划', exact: true }),
    ).toBeVisible();
    await page.locator('#research-run-select').selectOption(oldId);
    expect(
      new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('run'),
    ).toBe(oldId);
    await expect(
      page.getByRole('heading', { name: '历史搜索计划', exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(page.locator('#research-run-select')).toHaveValue(oldId);
    await expect(
      page.getByRole('heading', { name: '历史搜索计划', exact: true }),
    ).toBeVisible();
    state.records.unshift(run(newerId, '新到一轮的搜索计划'));
    await page.locator('[data-research-action=refresh]').click();
    await expect(page.locator('#research-run-select')).toHaveValue(oldId);
    await expect(
      page.getByRole('heading', { name: '历史搜索计划', exact: true }),
    ).toBeVisible();
    await page.locator('[data-research-tab=candidates]').click();
    await page.reload();
    await expect(
      page.locator('[data-research-tab=candidates]'),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(
      new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('run'),
    ).toBe(oldId);
    await page
      .locator('#research-candidates')
      .getByRole('button', { name: '有帮助，多找这类', exact: true })
      .click();
    await expect.poll(() => state.feedback.length).toBe(1);
    expect(state.feedback[0].taskId).toBe(taskId);
    expect(state.feedback[0].runId).toBeUndefined();
    await page.locator('[data-guide-close]').click();
    await openNavigation(page);
    await page.locator('#nav-settings').click();
    await expect(page.locator('#settings-page')).toBeVisible();
    await page.goBack();
    await expect(page.locator('#research-page')).toBeVisible();
    await page.locator('[data-research-tab=runs]').click();
    await expect(
      page.getByRole('heading', { name: '历史搜索计划', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: '复盘并调整', exact: true }).click();
    await page.locator('#research-guide-message').fill('请复盘这次旧记录');
    await page.locator('[data-guide-send]').click();
    await expect.poll(() => state.feedback.length).toBe(2);
    expect(state.feedback[1]).toMatchObject({ taskId, runId: oldId });
    await page.locator('[data-guide-close]').click();
    if (width === 1440)
      await auditAcrossThemes(page, info, 'discovery-history-selected');
    await page.locator('#research-run-select').selectOption('');
    await expect(
      page.getByRole('heading', { name: '新到一轮的搜索计划', exact: true }),
    ).toBeVisible();
    expect(
      new URLSearchParams(new URL(page.url()).hash.split('?')[1]).has('run'),
    ).toBe(false);
    await page.goBack();
    await expect(page.locator('#research-run-select')).toHaveValue(oldId);
    await page.locator('#return-topic').click();
    const management = page.locator('#topic-management');
    await expect(management).toBeVisible();
    await expect(
      management.getByRole('heading', { name: '专题目标', exact: true }),
    ).toBeVisible();
    expect(new URL(page.url()).hash).toBe(parent);
    expect(state.errors).toEqual([]);
  });

test('a bookmarked run outside the first history page loads independently without changing the task latest run', async ({
  page,
}) => {
  const state = await fixture(page);
  state.records.splice(1, 1);
  await page.goto('/#research/' + taskId + '?run=' + oldId);
  await expect(page.locator('#research-run-select')).toHaveValue(oldId);
  await expect(
    page.getByRole('heading', { name: '历史搜索计划', exact: true }),
  ).toBeVisible();
  expect(state.requests).toContain('GET /api/research/runs/' + oldId);
  await page.reload();
  await expect(
    page.getByRole('heading', { name: '历史搜索计划', exact: true }),
  ).toBeVisible();
  await page.locator('#research-run-select').selectOption('');
  await expect(
    page.getByRole('heading', { name: '最新搜索计划', exact: true }),
  ).toBeVisible();
  expect(
    new URLSearchParams(new URL(page.url()).hash.split('?')[1]).has('run'),
  ).toBe(false);
  await page.locator('#research-run-select').selectOption(oldId);
  await expect(
    page.getByRole('heading', { name: '历史搜索计划', exact: true }),
  ).toBeVisible();
  expect(state.errors).toEqual([]);
});

for (const failure of ['missing', 'owner', 'identity'] as const)
  test(`a ${failure} historical run stays unavailable until explicit recovery and never borrows latest evidence`, async ({
    page,
  }, info) => {
    const state = await fixture(page);
    state.records.splice(1, 1);
    let failing = true;
    await page.route('**/api/research/runs/' + oldId, (route) =>
      failing
        ? failure === 'missing'
          ? route.fulfill({
              status: 404,
              json: { error: 'RESEARCH_RUN_NOT_FOUND' },
            })
          : route.fulfill({
              json: run(
                failure === 'identity' ? newerId : oldId,
                '不应展示的证据',
                failure === 'owner' ? otherId : taskId,
              ),
            })
        : route.fallback(),
    );
    await page.goto('/#research/' + taskId + '?run=' + oldId);
    await expect(page.locator('[data-research-name]')).toHaveText(
      '长期发现目标',
    );
    const notice = page.locator('[data-research-run-status]');
    await expect(notice).toContainText('运行记录暂不可用');
    await expect(
      page.getByRole('heading', { name: '最新搜索计划', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('heading', { name: '从第一轮调查开始', exact: true }),
    ).toHaveCount(0);
    await expect(page.locator('#research-runs')).not.toContainText(
      '不应展示的证据',
    );
    await expect(
      page.getByRole('button', { name: '复盘并调整', exact: true }),
    ).toHaveCount(0);
    expect(
      new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('run'),
    ).toBe(oldId);
    if (failure === 'missing')
      await auditAcrossThemes(page, info, 'discovery-history-unavailable');
    failing = false;
    await notice.getByRole('button', { name: '重试', exact: true }).click();
    await expect(
      page.getByRole('heading', { name: '历史搜索计划', exact: true }),
    ).toBeVisible();
    await expect(notice).toBeHidden();
    await expect(page.locator('#research-run-select')).toBeFocused();
    expect(state.errors).toEqual([]);
  });

test('pending historical evidence keeps task controls available and choosing another record ignores the old completion', async ({
  page,
}, info) => {
  const state = await fixture(page);
  state.records.splice(1, 1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/research/runs/' + oldId, async (route) => {
    await gate;
    return route.fallback();
  });
  await page.goto('/#research/' + taskId + '?run=' + oldId);
  await expect(page.locator('[data-research-name]')).toHaveText('长期发现目标');
  await expect(page.locator('[data-research-run-status]')).toContainText(
    '正在读取这次运行',
  );
  await expect(page.locator('[data-research-action=run]')).toBeEnabled();
  await expect(
    page.getByRole('heading', { name: '最新搜索计划', exact: true }),
  ).toHaveCount(0);
  await auditAcrossThemes(page, info, 'discovery-history-loading');
  await page.locator('#research-run-select').selectOption(latestId);
  await expect(
    page.getByRole('heading', { name: '最新搜索计划', exact: true }),
  ).toBeVisible();
  const filter = page.locator('[data-research-filter]');
  await filter.focus();
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/research/runs/' + oldId,
  );
  release();
  await (await response).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(filter).toBeFocused();
  await expect(
    page.getByRole('heading', { name: '最新搜索计划', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: '历史搜索计划', exact: true }),
  ).toHaveCount(0);
  expect(
    new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('run'),
  ).toBe(latestId);
  expect(state.errors).toEqual([]);
});

test('historical evidence from an older A-to-B-to-A visit cannot replace the current record', async ({
  page,
}) => {
  const state = await fixture(page);
  state.records.splice(1, 1);
  let reads = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/research/runs/' + oldId, async (route) => {
    const serial = ++reads;
    if (serial === 1) await gate;
    return route.fulfill({
      json: run(
        oldId,
        serial === 1 ? '过期访问的历史计划' : '当前访问的历史计划',
      ),
    });
  });
  const href = '/#research/' + taskId + '?run=' + oldId;
  await page.goto(href);
  await expect.poll(() => reads).toBe(1);
  await page.goto('/#research/' + otherId);
  await expect(page.locator('[data-research-name]')).toHaveText('另一发现目标');
  await page.goto(href);
  await expect(
    page.getByRole('heading', { name: '当前访问的历史计划', exact: true }),
  ).toBeVisible();
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/research/runs/' + oldId,
  );
  release();
  await (await response).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(
    page.getByRole('heading', { name: '当前访问的历史计划', exact: true }),
  ).toBeVisible();
  await expect(page.locator('#research-runs')).not.toContainText(
    '过期访问的历史计划',
  );
  expect(state.errors).toEqual([]);
});

test('a loaded historical record retains its mounted evidence and disclosures after an update failure', async ({
  page,
}, info) => {
  const state = await fixture(page);
  state.records.splice(1, 1);
  let failed = false,
    holdFailure = false,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/research/runs/' + oldId, async (route) => {
    if (holdFailure) await gate;
    return failed
      ? route.fulfill({ status: 503, json: { error: 'RESEARCH_UNAVAILABLE' } })
      : route.fallback();
  });
  await page.goto('/#research/' + taskId + '?run=' + oldId);
  await expect(
    page.getByRole('heading', { name: '历史搜索计划', exact: true }),
  ).toBeVisible();
  const plan = page.locator('[data-research-run] details').first();
  await plan.locator('summary').click();
  const original = await plan.elementHandle();
  failed = true;
  await page.locator('[data-research-action=refresh]').click();
  const notice = page.locator('[data-research-run-status]');
  await expect(notice).toContainText('仍显示已读取的这次运行');
  await expect(
    page.getByRole('heading', { name: '历史搜索计划', exact: true }),
  ).toBeVisible();
  await expect(plan).toHaveAttribute('open', '');
  expect(
    await plan.evaluate((node, previous) => node === previous, original!),
  ).toBe(true);
  await auditAcrossThemes(page, info, 'discovery-history-update-error');
  const diagnostics = notice.locator('summary');
  await diagnostics.click();
  const priorSummary = await diagnostics.elementHandle();
  holdFailure = true;
  await page.locator('[data-research-action=refresh]').click();
  await diagnostics.focus();
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/research/runs/' + oldId,
  );
  release();
  await (await response).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(diagnostics).toBeFocused();
  expect(
    await diagnostics.evaluate(
      (node, previous) => node === previous,
      priorSummary!,
    ),
  ).toBe(true);
  await expect(notice.locator('details')).toHaveAttribute('open', '');
  failed = false;
  await notice.getByRole('button', { name: '重试', exact: true }).click();
  await expect(notice).toBeHidden();
  await expect(plan).toHaveAttribute('open', '');
  expect(state.errors).toEqual([]);
});

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const) {
    test(`${language} fixed-run recovery keeps controls and diagnostics reachable across320–3840 in ${theme}`, async ({
      page,
    }, info) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.emulateMedia({ colorScheme: theme });
      const state = await fixture(page);
      state.records.splice(1, 1);
      await page.route('**/api/settings', (route) =>
        route.fulfill({ json: { language } }),
      );
      await page.route('**/api/research/runs/' + oldId, (route) =>
        route.fulfill({
          status: 503,
          json: { error: 'RESEARCH_HISTORY_' + 'UNAVAILABLE_'.repeat(12) },
        }),
      );
      await page.goto('/#research/' + taskId + '?run=' + oldId);
      const status = page.locator('[data-research-run-status]');
      await expect(status.getByRole('button')).toBeVisible();
      await status.locator('summary').click();
      for (const width of [320, 390, 650, 651, 768, 1440, 1920, 3840]) {
        await page.setViewportSize({ width, height: 640 });
        const select = page.locator('#research-run-select');
        await select.focus();
        await select.scrollIntoViewIfNeeded();
        const bounds = (await select.boundingBox())!;
        expect(bounds.x).toBeGreaterThanOrEqual(8);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width - 8);
        await page.keyboard.press('Tab');
        const retry = status.getByRole('button');
        await expect(retry).toBeFocused();
        const hit = await retry.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const top = document.elementFromPoint(
            r.x + r.width / 2,
            r.y + r.height / 2,
          );
          return top === el || el.contains(top);
        });
        expect(hit).toBe(true);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        expect(
          await status
            .locator('details p')
            .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        ).toBe(true);
        if (width === 320 || width === 1440)
          await page.screenshot({
            path: info.outputPath(`history-${language}-${theme}-${width}.png`),
            fullPage: true,
          });
      }
      expect(state.errors).toEqual([]);
    });
  }
