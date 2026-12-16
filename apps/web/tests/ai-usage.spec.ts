import { auditAcrossThemes } from './accessibility-check';
import { test, expect, type Page } from '@playwright/test';
import {
  zoomTest,
  expectZoomControl,
  nativeZoomScreenshot,
} from './browser-zoom';
const stamp = '2026-11-29T04:00:00.000Z';
const metrics = (
  input: number,
  output: number,
  requests: number,
  operations: number,
  cached: number,
  extra = 0,
) => ({
  requests,
  operations,
  succeeded: requests - (extra ? 1 : 0),
  succeeded_complete_requests: requests - (extra ? 1 : 0),
  succeeded_unknown_requests: 0,
  unmetered_failed_requests: 0,
  unmetered_rate_limited_requests: 0,
  unmetered_interrupted_requests: 0,
  unmetered_running_requests: 0,
  input_tokens: input,
  output_tokens: output,
  total_tokens: input + output,
  input_known_requests: requests,
  output_known_requests: requests,
  complete_requests: requests,
  unknown_requests: 0,
  cache_read_tokens: cached,
  cache_hit_tokens: cached,
  cache_input_tokens: input,
  cache_reported_requests: requests,
  cache_known_requests: requests,
  cache_hit_requests: Math.max(0, requests - 1),
  cache_write_tokens: 100,
  cache_write_known_requests: requests,
  uncached_tokens: input - cached - 100,
  uncached_known_requests: requests,
  reasoning_tokens: 100,
  reasoning_matched_tokens: 100,
  reasoning_output_tokens: output,
  reasoning_known_requests: requests,
  extra_requests: extra,
  extra_known_requests: extra,
  extra_tokens: extra ? 1600 : 0,
  failed: extra ? 1 : 0,
  interrupted: 0,
  running: 0,
  failed_tokens: 0,
  failed_known_requests: extra ? 1 : 0,
  latency_p50_ms: 200,
  latency_p95_ms: 500,
});
const task = metrics(10000, 2000, 10, 2, 8000, 2),
  chat = metrics(1000, 500, 4, 2, 300);
const missing = {
  ...metrics(0, 0, 2, 1, 0),
  input_known_requests: 0,
  output_known_requests: 0,
  complete_requests: 0,
  unknown_requests: 2,
  cache_reported_requests: 0,
  cache_known_requests: 0,
  cache_write_known_requests: 0,
  uncached_known_requests: 0,
  reasoning_known_requests: 0,
  cache_read_tokens: 0,
  failed: 2,
  succeeded: 0,
  succeeded_complete_requests: 0,
  unmetered_failed_requests: 2,
  unmetered_rate_limited_requests: 2,
};
const totals = {
  ...task,
  requests: 16,
  operations: 5,
  input_tokens: 11000,
  output_tokens: 2500,
  total_tokens: 13500,
  input_known_requests: 14,
  output_known_requests: 14,
  complete_requests: 14,
  unknown_requests: 2,
  cache_read_tokens: 8300,
  cache_hit_tokens: 8300,
  cache_input_tokens: 11000,
  cache_reported_requests: 14,
  cache_known_requests: 14,
  cache_hit_requests: 12,
  failed: 3,
  succeeded: 13,
  succeeded_complete_requests: 13,
  unmetered_failed_requests: 2,
  unmetered_rate_limited_requests: 2,
};
async function mock(page: Page, empty = false, language = 'zh') {
  await page.addInitScript(
    (lang) => localStorage.setItem('ui_language', lang),
    language,
  );
  const queries: URL[] = [];
  const state = {
    failed: false,
    delay: false,
    emptyScope: false,
    meteringGap: false,
  };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    let json: unknown = {};
    if (
      url.pathname === '/api/overview' ||
      url.pathname === '/api/sources/catalog'
    )
      json = { sources: [], serverTime: stamp };
    if (url.pathname === '/api/settings')
      json = {
        language,
        llm: { enabled: false, profiles: [] },
      };
    if (url.pathname === '/api/ai/usage/summary') {
      queries.push(url);
      if (state.failed) {
        await route.fulfill({
          status: 503,
          json: { error: 'AI_USAGE_UNAVAILABLE' },
        });
        return;
      }
      if (state.delay) await new Promise((r) => setTimeout(r, 100));
      const module = url.searchParams.get('module'),
        group = url.searchParams.get('groupBy');
      let groups =
        empty || (state.emptyScope && module)
          ? []
          : module === 'task'
            ? group === 'task'
              ? [
                  {
                    ...metrics(8000, 1600, 6, 1, 6400, 1),
                    key: 'task-fixture',
                    label: '新闻翻译',
                  },
                  {
                    ...metrics(2000, 400, 4, 1, 1600, 1),
                    key: 'second-task',
                    label: '日报汇总与跨来源观点分析',
                  },
                ]
              : group === 'node'
                ? [{ ...task, key: 'translate', label: '正文翻译' }]
                : group === 'operation'
                  ? [
                      {
                        ...task,
                        key: 'run-fixture',
                        label: '新闻翻译',
                        latest_at: stamp,
                      },
                    ]
                  : [{ ...task, key: 'task.node', label: 'node' }]
            : module === 'repair'
              ? [{ ...missing, key: 'source-fixture', label: '修复来源' }]
              : [
                  { ...task, key: 'task' },
                  { ...chat, key: 'chat' },
                  { ...missing, key: 'repair' },
                ];
      if (state.meteringGap)
        groups = groups.map((g) =>
          g.key === 'task' ? { ...g, succeeded_unknown_requests: 1 } : g,
        );
      json = {
        from: url.searchParams.get('from'),
        to: url.searchParams.get('to'),
        timezone: 'Asia/Shanghai',
        totals: empty
          ? { requests: 0, operations: 0 }
          : module === 'task'
            ? task
            : module === 'repair'
              ? missing
              : state.meteringGap
                ? {
                    ...totals,
                    succeeded_unknown_requests: 1,
                    succeeded_complete_requests: 12,
                  }
                : totals,
        groups,
        groupCount: groups.length,
        models: ['fixture-a', 'fixture-b'],
        trend: empty
          ? []
          : [
              {
                ...(module === 'task'
                  ? task
                  : module === 'repair'
                    ? missing
                    : totals),
                key: '2026-11-29 00:00:00',
              },
            ],
        integrity: { unfinished: 0 },
      };
    }
    if (url.pathname === '/api/ai/usage/calls') {
      queries.push(url);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const call = {
        id: 'call-fixture',
        started_at: stamp,
        module: 'task',
        phase: 'node',
        operation_id: 'run-fixture',
        requested_model: 'fixture-a',
        profile_name: '日常模型',
        actual_model: 'fixture-a',
        status: 'succeeded',
        reason: 'initial',
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_tokens: 800,
        cache_write_tokens: 100,
        uncached_tokens: 100,
        reasoning_tokens: 10,
        attempt: 1,
        logical_call_id: 'logical-fixture',
        duration_ms: 200,
        context: { taskId: 'task-fixture', nodeId: 'translate' },
        diagnostics: { bodyBytes: 100 },
        usage_details: {},
        comparison: {
          previousCallId: 'previous',
          sharedMessages: 2,
          instructionsChanged: false,
          toolsChanged: true,
          settingsChanged: false,
          affinityChanged: false,
        },
      };
      json = {
        total: empty ? 0 : 25,
        offset,
        limit: 20,
        calls: empty
          ? []
          : Array.from({ length: offset ? 5 : 20 }, (_, i) => ({
              ...call,
              id: `call-${offset + i}`,
            })),
      };
    }
    await route.fulfill({ json });
  });
  return { queries, state };
}

async function openAll(page: Page) {
  await page
    .getByRole('navigation', { name: '用量类型' })
    .getByRole('button', { name: '全部类型', exact: true })
    .click();
}

for (const language of ['zh', 'en']) {
  for (const touch of [false, true]) {
    test.describe(`${language} single usage entry with ${touch ? 'touch' : 'pointer'}`, () => {
      test.use({ hasTouch: touch });
      test('ranking rows have one expansion action and preserve keyboard return', async ({
        page,
        browserName,
      }) => {
        await mock(page, false, language);
        await page.goto('/#settings/ai-usage');
        const first = page.locator('.au-name[data-usage-group="task-fixture"]');
        const second = page.locator('.au-name[data-usage-group="second-task"]');
        await expect(first).toBeVisible();
        for (const width of [320, 768, 1512, 2560]) {
          await page.setViewportSize({ width, height: 900 });
          const rows = page.locator(
            '.au-breakdown > .au-table-scroll > table > tbody > tr:not(.au-inline-row)',
          );
          await expect(rows).toHaveCount(2);
          for (const row of await rows.all())
            await expect(row.getByRole('button')).toHaveCount(1);
          await expect(
            page.locator('.au-breakdown > .au-table-scroll > table > thead th'),
          ).toHaveCount(4);
          await first.focus();
          // This WebKit environment includes ordinary buttons with Option+Tab.
          await first.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
          await expect(second).toBeFocused();
          if (touch) {
            expect(
              await page.evaluate(
                () => matchMedia('(pointer: coarse)').matches,
              ),
            ).toBe(true);
            expect((await first.boundingBox())!.height).toBeGreaterThanOrEqual(
              43.99,
            );
            await first.tap();
          } else await first.press('Enter');
          await expect(first).toHaveAttribute('aria-expanded', 'true');
          await expect(page.locator('#au-inline-0 .au-name')).toHaveCount(1);
          await expect(page.locator('#au-inline-0 .au-name')).toContainText(
            '正文翻译',
          );
          await page.locator('[data-usage-collapse="0"]').click();
          await expect(first).toBeFocused();
          await expect(first).toHaveAttribute('aria-expanded', 'false');
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBe(width);
        }
      });
    });
  }
}

test('opens named task rankings immediately and defers request details', async ({
  page,
}) => {
  const { queries } = await mock(page);
  await page.goto('/#settings/ai-usage');
  await expect(
    page.getByRole('heading', { name: '任务消耗排名' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', {
      name: '展开 · 查看节点：新闻翻译',
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.locator('.au-breakdown-table')).toContainText('80%');
  await expect(page.locator('.au-overview > div')).toHaveCount(3);
  await expect(page.locator('.au-scope-details')).not.toHaveAttribute(
    'open',
    '',
  );
  expect(queries.some((q) => q.pathname.endsWith('/calls'))).toBe(false);
});

test('all types retain consumption, cache and reliability comparisons including unknown usage', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/#settings/ai-usage');
  await openAll(page);
  await expect(page.locator('[data-usage-row]')).toHaveCount(5);
  await expect(page.locator('[data-usage-row="task"]')).toContainText('1.2万');
  await expect(page.locator('[data-usage-row="repair"] .au-number')).toHaveText(
    '—',
  );
  await page.getByRole('button', { name: '缓存', exact: true }).click();
  await expect(page.locator('[data-usage-row="task"]')).toContainText('80%');
  await expect(page.locator('[data-usage-row="chat"]')).toContainText('30%');
  await expect(page.locator('[data-usage-row="repair"] .au-number')).toHaveText(
    '—',
  );
  await page.getByRole('button', { name: '可靠性', exact: true }).click();
  await expect(page.locator('[data-usage-row="repair"]')).toContainText('100%');
});

test('a node directly lists five useful request columns without per-run expansion or diagnostics', async ({
  page,
}) => {
  const { queries } = await mock(page);
  await page.goto('/#settings/ai-usage');
  await page
    .getByRole('button', { name: '展开 · 查看节点：新闻翻译', exact: true })
    .click();
  expect(queries.some((q) => q.pathname.endsWith('/calls'))).toBe(false);
  await page
    .getByRole('button', { name: '展开 · 查看请求列表：正文翻译', exact: true })
    .click();
  await expect(page.locator('.au-request-table')).toBeVisible();
  await expect(page.locator('.au-request-table thead th')).toHaveText([
    '时间 / 场景',
    '模型',
    '输入 / 输出',
    '缓存读取 / 命中率',
    '状态 / 调用原因',
  ]);
  await expect(page.locator('#au-inline-1 .au-ranking-table')).toHaveCount(0);
  await expect(page.locator('#au-inline-1 details')).toHaveCount(0);
  await expect(page.locator('#au-inline-1 [data-usage-call]')).toHaveCount(0);
  await expect(
    page.locator('#au-inline-1 [data-usage-action="export"]'),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      queries
        .findLast((q) => q.pathname.endsWith('/calls'))
        ?.searchParams.get('nodeId'),
    )
    .toBe('translate');
  await expect
    .poll(() =>
      queries
        .findLast((q) => q.pathname.endsWith('/calls'))
        ?.searchParams.has('operationId'),
    )
    .toBe(false);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect
    .poll(() =>
      queries
        .findLast((q) => q.pathname.endsWith('/calls'))
        ?.searchParams.get('offset'),
    )
    .toBe('20');
  await page
    .getByRole('button', { name: '收起：正文翻译', exact: true })
    .click();
  await expect(page.locator('.au-request-table')).toHaveCount(0);
});

test('inline expansion, sibling switching and collapse preserve context and filters', async ({
  page,
}) => {
  const { queries } = await mock(page);
  await page.goto('/#settings/ai-usage');
  const first = page.locator(
    '[data-usage-depth="0"][data-usage-group="task-fixture"].au-drill-link',
  );
  await first.click();
  await expect(first).toHaveAttribute('aria-expanded', 'true');
  await expect(
    page.getByRole('heading', { name: '任务消耗排名' }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: '展开 · 查看请求列表：正文翻译', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: '请求明细' })).toBeVisible();
  await page.getByLabel('模型筛选', { exact: true }).selectOption('fixture-b');
  await expect(page.getByRole('heading', { name: '请求明细' })).toBeVisible();
  await page
    .getByRole('button', { name: '收起：正文翻译', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: '节点消耗排名' }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: '请求明细' })).toHaveCount(0);
  await page
    .getByRole('button', {
      name: '展开 · 查看节点：日报汇总与跨来源观点分析',
      exact: true,
    })
    .click();
  await expect(
    page.locator('[data-usage-group="task-fixture"].au-drill-link'),
  ).toHaveAttribute('aria-expanded', 'false');
  await page
    .getByRole('button', {
      name: '收起：日报汇总与跨来源观点分析',
      exact: true,
    })
    .click();
  await expect(page.locator('.au-inline-panel')).toHaveCount(0);
  const from = queries[0].searchParams.get('from'),
    to = queries[0].searchParams.get('to');
  expect(
    queries.every(
      (q) =>
        q.searchParams.get('from') === from && q.searchParams.get('to') === to,
    ),
  ).toBe(true);
});

test('collapsing a loading branch prevents late responses from reopening it', async ({
  page,
}) => {
  const { state } = await mock(page);
  await page.goto('/#settings/ai-usage');
  await expect(
    page.getByRole('heading', { name: '任务消耗排名' }),
  ).toBeVisible();
  state.delay = true;
  await page
    .getByRole('button', { name: '展开 · 查看节点：新闻翻译', exact: true })
    .click();
  await page
    .getByRole('button', { name: '收起：新闻翻译', exact: true })
    .click();
  await expect(page.locator('.au-inline-panel')).toHaveCount(0);
  await expect(
    page.getByRole('button', {
      name: '展开 · 查看节点：新闻翻译',
      exact: true,
    }),
  ).toBeEnabled();
  await page.getByRole('button', { name: '刷新数据', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '刷新数据', exact: true }),
  ).toBeEnabled();
  await expect(page.locator('.au-inline-panel')).toHaveCount(0);
});

test('request failures are distinct from successful metering and link to failed calls', async ({
  page,
}) => {
  const { queries } = await mock(page);
  await page.goto('/#settings/ai-usage');
  await expect(
    page.locator('.au-overview').getByText('100%', { exact: true }),
  ).toBeVisible();
  await expect(page.locator('.au-notice')).toContainText('限流');
  await expect(page.locator('.au-notice-warning')).toHaveCount(0);
  await page
    .getByRole('button', { name: '查看失败请求', exact: false })
    .click();
  await expect
    .poll(() => queries.at(-1)?.searchParams.get('module'))
    .toBe('repair');
  await expect
    .poll(() => queries.at(-1)?.searchParams.get('status'))
    .toBe('failed');
  await page.locator('.au-scope-details > summary').click();
  await expect(
    page.getByText('该类型尚未返回缓存数据，当前无法评价缓存效果。', {
      exact: true,
    }),
  ).toBeVisible();
});

test('date controls and errors remain recoverable without stale data', async ({
  page,
}) => {
  const { queries, state } = await mock(page, true);
  await page.goto('/#settings/ai-usage');
  await expect(
    page.getByText('这个时间范围还没有 AI 调用', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '近 24 小时', exact: true }).click();
  await expect
    .poll(() => queries.at(-1)?.searchParams.get('bucket'))
    .toBe('hour');
  await page.getByRole('button', { name: '自定义', exact: true }).click();
  await page.getByLabel('开始时间', { exact: true }).fill('2026-11-20T00:00');
  await page
    .getByLabel('结束时间（不含）', { exact: true })
    .fill('2026-11-21T00:00');
  await page.getByRole('button', { name: '应用范围', exact: true }).click();
  await expect
    .poll(() => queries.at(-1)?.searchParams.get('from'))
    .toContain('2026-11-');
  state.failed = true;
  await page.getByRole('button', { name: '刷新数据', exact: true }).click();
  await expect(
    page.locator('#settings-ai-usage [role="status"]'),
  ).toContainText('用量数据暂时无法读取');
  await expect(page.locator('.au-overview')).toHaveCount(0);
  state.failed = false;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('.au-overview')).toBeVisible();
});

for (const size of [
  { width: 1920, height: 1080 },
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
]) {
  test(`rankings use available width and keep actions visible at ${size.width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize(size);
    await mock(page);
    await page.goto('/#settings/ai-usage');
    const action = page.getByRole('button', {
      name: '展开 · 查看节点：新闻翻译',
      exact: true,
    });
    await expect(action).toBeVisible();
    const bounds = await action.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(size.width);
    expect(bounds!.y + bounds!.height).toBeLessThan(size.height);
    expect(
      await page
        .locator('.au-breakdown .au-table-scroll')
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    if (size.width >= 1280) {
      const card = await page.locator('#settings-ai-usage').boundingBox();
      expect(card!.x + card!.width).toBeGreaterThan(size.width - 80);
    }
    await page.screenshot({
      path: info.outputPath(`usage-${size.width}-light.png`),
      fullPage: true,
      animations: 'disabled',
    });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(action).toBeVisible();
    await page.screenshot({
      path: info.outputPath(`usage-${size.width}-dark.png`),
      fullPage: true,
      animations: 'disabled',
    });
  });
}

test('successful responses missing usage are a metering warning, independently of failed requests', async ({
  page,
}) => {
  const { state } = await mock(page);
  state.meteringGap = true;
  await page.goto('/#settings/ai-usage');
  await expect(page.locator('.au-notice-warning')).toContainText(
    '成功响应缺少计量',
  );
  await expect(page.locator('.au-notice-warning')).toContainText(
    '1 次成功响应缺少完整用量',
  );
  await expect(page.locator('.au-overview')).toContainText('92.3%');
});

for (const width of [1440, 390])
  test(`expanded branches stay in the ranking and fit ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await mock(page);
    await page.goto('/#settings/ai-usage');
    const first = page.locator(
      '[data-usage-depth="0"][data-usage-group="task-fixture"].au-drill-link',
    );
    await first.click();
    await expect(
      page.getByRole('heading', { name: '节点消耗排名' }),
    ).toBeVisible();
    await page
      .getByRole('button', {
        name: '展开 · 查看请求列表：正文翻译',
        exact: true,
      })
      .click();
    await expect(page.getByRole('heading', { name: '请求明细' })).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: info.outputPath(`inline-${width}.png`),
      fullPage: true,
      animations: 'disabled',
    });
    await page
      .getByRole('button', { name: '收起：新闻翻译', exact: true })
      .click();
    await expect(first).toBeFocused();
    await expect(
      page.getByRole('button', {
        name: '展开 · 查看节点：日报汇总与跨来源观点分析',
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.locator('.au-inline-panel')).toHaveCount(0);
  });

test('a global model selection replaces a model branch instead of retaining its hidden filter', async ({
  page,
}) => {
  const { queries } = await mock(page);
  await page.goto('/#settings/ai-usage');
  await page.getByLabel('细分维度', { exact: true }).selectOption('model');
  await page.locator('[data-usage-depth="0"].au-drill-link').first().click();
  await expect(page.locator('.au-inline-panel')).toHaveCount(1);
  await page.getByLabel('模型筛选', { exact: true }).selectOption('fixture-b');
  await expect(page.locator('.au-inline-panel')).toHaveCount(0);
  await expect
    .poll(() =>
      queries
        .findLast((q) => q.searchParams.has('module'))
        ?.searchParams.get('model'),
    )
    .toBe('fixture-b');
});

test('usage rankings and expanded request records remain accessible', async ({
  page,
}, info) => {
  await mock(page);
  await page.goto('/#settings/ai-usage');
  await expect(
    page.getByRole('button', {
      name: '展开 · 查看节点：新闻翻译',
      exact: true,
    }),
  ).toBeVisible();
  await auditAcrossThemes(page, info, 'usage-ranking');
  await page
    .getByRole('button', { name: '展开 · 查看节点：新闻翻译', exact: true })
    .click();
  await auditAcrossThemes(page, info, 'usage-expanded');
});

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(`${language} ${theme} native usage zoom`, () => {
      zoomTest.use({ colorScheme: theme });
      zoomTest(
        'ranking expansion and return remain reachable at native zoom',
        async ({ page, zoom }, info) => {
          await mock(page, false, language);
          await page.goto('/#settings/ai-usage');
          const first = page.locator(
            '.au-name[data-usage-group="task-fixture"]',
          );
          await expect(first).toBeVisible();
          await first.focus();
          for (const factor of [2, 4, 1]) {
            expect(await zoom(factor)).toBeCloseTo(factor, 6);
            await expectZoomControl(first);
            if (factor === 4) {
              await first.press('Enter');
              const node = page.locator(
                '#au-inline-0 .au-name[data-usage-group="translate"]',
              );
              await expect(node).toBeVisible();
              await node.focus();
              await expectZoomControl(node);
              await node.press('Enter');
              await expect(page.locator('.au-request-table')).toBeVisible();
              await page.locator('[data-usage-collapse="0"]').click();
              await expectZoomControl(first);
            }
            expect(
              await page.evaluate(() => document.documentElement.scrollWidth),
            ).toBe(await page.evaluate(() => innerWidth));
            await nativeZoomScreenshot(
              page,
              info.outputPath(`usage-zoom-${factor}.png`),
            );
          }
        },
      );
    });
