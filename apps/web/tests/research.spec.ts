import { openNavigation } from './navigation';
import { expect, test } from '@playwright/test';

test('discovery configures a read-only search provider and shows escaped native search evidence as leads', async ({
  page,
}) => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const connectionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const at = '2026-11-28T08:00:00.000Z';
  const task = {
    id,
    name: '官方来源调查',
    objective: '寻找官方原始频道',
    guidance: '',
    enabled: false,
    mode: 'find',
    intervalSeconds: 604800,
    nextRunAt: at,
    summary: '',
    nextActions: [],
    contextTables: [],
  };
  let binding: unknown = null;
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const reply = (json: unknown) => route.fulfill({ json });
    if (p === '/api/overview') return reply({ sources: [], serverTime: at });
    if (p === '/api/settings') return reply({ language: 'zh' });
    if (p === '/api/research/search-provider') {
      if (route.request().method() === 'PUT')
        binding = route.request().postDataJSON().binding;
      return reply({ provider: binding });
    }
    if (p === '/api/task-mcp')
      return reply({ items: [{ id: connectionId, name: '公共文档搜索' }] });
    if (p === `/api/task-mcp/${connectionId}/tools`)
      return reply({
        items: [
          {
            name: 'lookup',
            title: '检索公开文档',
            annotations: { readOnlyHint: true },
          },
          {
            name: 'send',
            title: '发送消息',
            annotations: { readOnlyHint: false },
          },
        ],
      });
    if (p === '/api/research/tasks') return reply({ items: [task] });
    if (p === `/api/research/tasks/${id}`)
      return reply({
        task,
        candidates: [],
        runs: [
          {
            id,
            status: 'partial',
            trigger: 'manual',
            startedAt: at,
            finishedAt: at,
            sourceIds: [],
            toolCalls: 1,
            tokens: 100,
            usageEstimated: false,
            errorCode: null,
            summary: '原站仍待核实',
            details: {
              mode: 'find',
              steps: [],
              pages: [],
              plan: {
                question: '寻找原始频道',
                searches: [],
                queries: [{ query: '官方发布栏目', purpose: '定位原站' }],
              },
              searches: [
                {
                  query: '官方发布栏目',
                  purpose: '定位原站',
                  at,
                  links: ['https://publisher.example/reports'],
                  content: [
                    {
                      type: 'text',
                      text: '<img src=x onerror=alert(1)> 原始检索摘要',
                    },
                  ],
                  truncated: false,
                },
              ],
            },
          },
        ],
        moreRuns: false,
        moreCandidates: false,
      });
    return reply({ items: [] });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '来源发现', exact: true }).click();
  await page.locator('[data-search-configuration] summary').click();
  await page
    .getByRole('combobox', { name: '搜索连接', exact: true })
    .selectOption(connectionId);
  await expect(
    page
      .getByRole('combobox', { name: '检索工具', exact: true })
      .locator('option'),
  ).toHaveCount(1);
  await expect(page.getByText('发送消息', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '保存搜索服务', exact: true }).click();
  await expect
    .poll(() => binding)
    .toEqual({ connectionId, toolName: 'lookup' });
  await page.locator('[data-research-result="evidence"]').click();
  await expect(page.getByText(/检索线索，尚未核实/)).toBeVisible();
  await page.getByText('查看搜索返回的证据', { exact: true }).click();
  await expect(
    page.getByText('<img src=x onerror=alert(1)> 原始检索摘要', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.locator('.research-evidence img')).toHaveCount(0);
});

test('topic discovery shows evidence and older runs, and guides the next run', async ({
  page,
}) => {
  const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sourceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const runId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const collectionRunId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const itemId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const at = '2026-11-18T01:00:00.000Z';
  const finishedAt = '2026-11-18T01:00:12.000Z';
  const task = {
    id: taskId,
    revision:1,
    name: '创业机会持续发现',
    enabled: true,
    nextRunAt: at,
    intervalSeconds: 604800,
    objective: '寻找未满足需求',
    guidance: '优先机构发布的创业命题',
    summary: '正文验证已经完成',
    nextActions: ['核对新栏目的完整条目范围'],
    contextTables: [] as string[],
  };
  const history = {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    status: 'partial',
    trigger: 'scheduled',
    startedAt: at,
    finishedAt,
    errorCode: 'RESEARCH_TOKEN_LIMIT',
    summary: '已保存一个来源，另一个候选待核实。',
    sourceIds: [sourceId],
    toolCalls: 8,
    tokens: 24000,
    usageEstimated: true,
    details: {
      guidance: task.guidance,
      steps: [
        { tool: 'browser_navigate', target: 'https://example.com/essays' },
      ],
    },
  };
  const candidate = {
    id: 'candidate',
    name: 'Example · Essays',
    status: 'integrated',
    url: 'https://example.com/essays',
    discoveredFrom: '机构网站导航',
    reason: '栏目持续发布创业命题',
    evidence: [
      { url: 'https://example.com/essays', observation: '样本含完整正文' },
    ],
    sourceId,
    sourceRunId: collectionRunId,
    errorCode: null,
    assessment: {
      verdict: 'qualified',
      checkedAt: at,
      equivalentTo: 'https://example.com/zh/essays',
      review: {
        verdict: 'pass',
        checks: ['relevance', 'identity', 'currency', 'contribution'].map(
          (criterion) => ({
            criterion,
            verdict: 'pass',
            reason: '基于代表性正文核实',
            evidence: [
              {
                url: 'https://example.com/essays/one',
                quote: '原生正文支持本项结论',
              },
            ],
          }),
        ),
      },
      samples: [
        { url: 'https://example.com/essays/one', title: '原生发布样本一' },
        { url: 'https://example.com/essays/two', title: '原生发布样本二' },
      ],
    },
  };
  const article = {
    id: itemId,
    sourceId,
    title: '创业机会样本',
    url: candidate.url,
    firstSeenAt: at,
    lastSeenAt: at,
    externalId: 'article-1',
    publishedAt: '2026-09-04T00:00:00.000Z',
    extra: { datePrecision: 'day' },
    content: '这是一篇已入库的创业机会正文。',
  };
  Object.assign(history.details, {
    findings: [
      {
        ...candidate,
        codeReview: {
          verdict: 'pass',
          reason: '已核对采集窗口、历史去重及资源失败语义。',
        },
        contentReview: {
          verdict: 'pass',
          reason: '原文标题、日期和正文一致。<img src=x>',
          sampleUrl: article.url,
        },
        itemCount: 3,
        items: [article],
        previewCoverage: {
          items: 3,
          textBodies: 3,
          richBodies: 2,
          textOnlyBodies: 1,
          managedResourceRefs: 4,
        },
        verification: {
          schedule:'held',
          persistedCoverage: {
            items: 3,
            textBodies: 3,
            richBodies: 1,
            textOnlyBodies: 2,
            managedResourceRefs: 2,
          },
        },
      },
    ],
    phase: 'review',
    plan: {
      question: '哪里有持续发布的创业需求？',
      searches: [
        {
          query: '采购需求',
          url: 'https://example.com/search?q=needs',
          purpose: '找到一手需求栏目',
        },
      ],
    },
    pages: [
      {
        url: candidate.url,
        title: '需求栏目',
        text: '观察到采购方提出的真实需求',
        purpose: '验证栏目是否持续更新',
        at,
        links: [],
      },
    ],
  });
  let active: typeof history | undefined;
  const patches: unknown[] = [];
  const feedback: Array<{
    runId: string;
    previousDraft?: { guidance: string };
  }> = [];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const reply = (json: unknown, status = 200) =>
      route.fulfill({ json, status });
    const path = url.pathname;
    if(path==='/api/applications'){
      const sections=['contentReview','codeReview','coverage','samples','links','evidence','quality','reason','feedback'];
      return reply({revision:1,items:[
        {id:'collection',title:'数据采集',state:'enabled',views:['source.list'],requires:[]},
        {id:'research',title:'调研',state:'enabled',views:['research.list'],requires:['collection'],layouts:{'research.list':{available:sections,sections,defaults:sections,customized:true}}},
        {id:'topics',title:'专题',state:'enabled',views:['topic.directory'],requires:[]},
      ]});
    }
    if (path === '/api/settings') return reply({ language: 'zh' });
    if (path === '/api/settings/llm')
      return reply({
        llm: {
          profiles: [
            {
              id: '88888888-8888-4888-8888-888888888888',
              name: '研究模型',
              model: 'quality-model',
            },
          ],
        },
      });
    if (path === '/api/tables')
      return reply({
        items: [{ id: 'source_feedback', title: '来源质量与覆盖反馈' }],
      });
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      return reply({
        serverTime: at,
        sources: [
          {
            id: sourceId,
            name: 'Example · Essays',
            type: 'web',
            enabled: true,
            itemCount: 0,
            recentItemCount: 0,
            url: candidate.url,
          },
        ],
      });
    if (path === `/api/runs/${collectionRunId}`)
      return reply({
        id: collectionRunId,
        sourceId,
        status: 'succeeded',
        startedAt: at,
        finishedAt,
        itemCount: 3,
        logs: '三篇正文已入库',
      });
    if (path.startsWith('/api/sources/')) return reply([]);
    if (path === `/api/items/${itemId}`) return reply(article);
    if (path === '/api/research/guidance') {
      const input = request.postDataJSON();
      feedback.push(input);
      return reply({
        reply:
          feedback.length === 1
            ? '先看采购方的需求。'
            : '重点放在采购意向，保留创业命题。',
        draft: {
          name: task.name,
          objective: task.objective,
          guidance:
            feedback.length === 1
              ? '增加采购方直接提出的问题'
              : '优先采购意向，补充机构发布的创业命题',
        },
      });
    }
    if (path === '/api/research/tasks') {
      const latest = active ?? history;
      return reply({
        items: [
          {
            ...task,
            lastRun: { ...latest, savedSources: latest.sourceIds.length },
          },
        ],
      });
    }
    if (path === `/api/research/tasks/${taskId}`) {
      if (request.method() === 'PATCH') {
        const patch = request.postDataJSON();
        patches.push(patch);
        expect(patch.revision).toBe(task.revision);
        Object.assign(task,patch,{revision:task.revision+1});
        return reply(task);
      }
      if (Number(url.searchParams.get('runOffset')) > 0)
        return reply({
          task,
          candidates: [candidate],
          runs: [
            {
              ...history,
              id: 'old-run',
              status: 'succeeded',
              errorCode: null,
              summary: '早期运行保留了搜索路径。',
              startedAt: '2026-11-01T01:00:00.000Z',
            },
          ],
          moreRuns: false,
          moreCandidates: false,
        });
      return reply({
        task,
        candidates: [candidate],
        runs: active ? [active, history] : [history],
        moreRuns: true,
        moreCandidates: false,
      });
    }
    if (path === `/api/research/tasks/${taskId}/run`) {
      active = {
        ...history,
        id: runId,
        status: 'running',
        trigger: 'manual',
        summary: '',
        sourceIds: [],
        details: { guidance: task.guidance, steps: [] },
      };
      return reply(active, 202);
    }
    if (path === `/api/research/runs/${runId}/cancel`) {
      if (active)
        Object.assign(active, {
          status: 'partial',
          errorCode: 'RESEARCH_CANCELLED',
        });
      return reply({ runId, cancellationRequested: true });
    }
    return reply({});
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '来源发现', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '创业机会持续发现' }),
  ).toBeVisible();
  await expect(
    page.getByText('旧版因模型用量上限停止', { exact: true }),
  ).toBeVisible();
  await page.getByText('执行明细 (1)', { exact: true }).click();
  await expect(
    page
      .locator('.research-steps')
      .getByText('https://example.com/essays', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '来源线索 1', exact: true }).click();
  await expect(page.locator('.research-results')).toContainText(
    '原文核对 · 通过',
  );
  await expect(page.locator('.research-results')).toContainText(
    '代码审查 · 通过',
  );
  await expect(page.locator('.research-results')).toContainText(
    '原文标题、日期和正文一致。<img src=x>',
  );
  await expect(page.locator('.research-results img')).toHaveCount(0);
  await expect(page.locator('.research-results')).toContainText('按调研规则保持暂停');
  await expect(page.locator('.research-results .research-candidate').first()).toContainText(/原文核对[\s\S]*代码审查/);
  await expect(page.locator('.research-results')).toContainText(
    '入库内容：文字 3/3 · 富文本 1/3 · 本地资源引用 2',
  );
  await page.getByRole('button', { name: '文章 3', exact: true }).click();
  await expect(
    page.getByText('已入库 3 篇，当前展示 1 篇。', { exact: false }),
  ).toBeVisible();
  await page.getByRole('button', { name: article.title }).click();
  await expect(page.getByText(article.content, { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog').locator('.drawer-meta')).toContainText(
    '2026-09-04',
  );
  await expect(
    page.getByRole('dialog').locator('.drawer-meta'),
  ).not.toContainText('00:00');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '搜索证据 1', exact: true }).click();
  await expect(page.getByRole('heading', { name: '需求栏目' })).toBeVisible();
  await page.getByText('查看实际读到的内容', { exact: true }).click();
  await expect(page.getByText('观察到采购方提出的真实需求')).toBeVisible();
  await page
    .locator('.research-results')
    .getByRole('button', { name: '偏离方向', exact: true })
    .click();
  const note = page.getByLabel('告诉 AI 你希望怎么找');
  const draft = page.getByLabel('指导词，可直接编辑或继续和 AI 修改');
  await expect(draft).toHaveValue('增加采购方直接提出的问题');
  expect(JSON.stringify(feedback[0])).toContain('需求栏目');
  expect(patches).toEqual([]);
  await note.fill('继续改，重点是采购意向，保留原来的创业命题');
  await page.getByRole('button', { name: '发送给 AI' }).click();
  const approved = '优先采购意向，补充机构发布的创业命题';
  await expect(draft).toHaveValue(approved);
  expect(feedback[1]?.previousDraft?.guidance).toEqual(
    '增加采购方直接提出的问题',
  );
  expect(feedback[0]?.runId).toEqual(history.id);
  expect(patches).toEqual([]);
  await page.getByRole('button', { name: '确认指导', exact: true }).click();
  await expect(
    page.getByText('指导已确认。下次运行会采用这版。'),
  ).toBeVisible();
  await expect(
    page.getByText('本轮采用的指导', { exact: true }).locator('..'),
  ).toContainText('优先机构发布的创业命题');
  await page.getByRole('button', { name: '加载更早' }).click();
  await page.getByLabel('选择运行').selectOption('old-run');
  await page.getByText('本轮结论与经验', { exact: true }).click();
  await expect(page.getByText('早期运行保留了搜索路径。')).toBeVisible();
  await page.getByRole('button', { name: '候选来源', exact: true }).click();
  const candidates = page.locator('#research-candidates');
  await candidates.getByText('查看依据', { exact: true }).click();
  await expect(candidates.getByText('样本含完整正文')).toBeVisible();
  await expect(candidates.getByText('已核对频道与发布样本')).toBeVisible();
  await candidates.getByText('查看来源质量核验', { exact: true }).click();
  for (const name of ['内容相关性', '发布者身份', '更新情况', '新增信息价值'])
    await expect(
      candidates.getByText(name + ' · 有证据支持', { exact: true }),
    ).toBeVisible();
  await expect(
    candidates.getByText('同频道的另一语言入口', { exact: false }),
  ).toBeVisible();
  await expect(
    candidates.getByText('原生发布样本一', { exact: false }),
  ).toBeVisible();
  await page.locator('[data-research-settings] > summary').click();
  await page.getByLabel('定时挖掘').uncheck();
  await expect
    .poll(() => patches)
    .toEqual([{revision:1,guidance:approved},{revision:2,enabled:false}]);
  await page.getByRole('button', { name: '发现依据', exact: true }).click();
  await page.getByLabel('来源质量与覆盖反馈').check();
  await page.getByRole('button', { name: '保存发现依据', exact: true }).click();
  await expect.poll(() => task.contextTables).toEqual(['source_feedback']);
  await expect(page.getByLabel('来源质量与覆盖反馈')).toBeChecked();
  await page
    .getByRole('combobox', { name: '发现模型', exact: true })
    .selectOption('88888888-8888-4888-8888-888888888888');
  await expect
    .poll(() => patches.at(-1))
    .toEqual({revision:4,modelProfileId:'88888888-8888-4888-8888-888888888888'});
  await page.getByRole('button', { name: '立即挖掘' }).click();
  await expect(page.getByRole('button', { name: '停止本轮' })).toBeVisible();
  await expect(page.getByLabel('来源质量与覆盖反馈')).toBeDisabled();
  await expect(
    page.getByRole('combobox', { name: '发现模型', exact: true }),
  ).toBeDisabled();
  await page.getByText('执行明细 (0)', { exact: true }).click();
  await expect(
    page.getByText('本轮采用的指导', { exact: true }).locator('..'),
  ).toContainText(approved);
  await page.getByRole('button', { name: '停止本轮' }).click();
  await expect(page.getByText('本轮已停止', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '候选来源', exact: true }).click();
  await page
    .getByRole('button', { name: 'Example · Essays · 采集记录' })
    .click();
  await expect(page.getByText('三篇正文已入库', { exact: true })).toBeVisible();
});

test('mobile topic creation clarifies and approves a first run', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const at = new Date().toISOString();
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const draft = {
    name: '政策动态',
    objective: '跟踪产业政策',
    guidance: '优先政策原文和有原始出处的消息',
  };
  const task = {
    id,
    ...draft,
    enabled: false,
    intervalSeconds: 604800,
    summary: '',
    nextActions: [],
  };
  const run = {
    id: 'first-run',
    taskId: id,
    status: 'running',
    trigger: 'manual',
    startedAt: at,
    finishedAt: null,
    summary: '',
    sourceIds: [],
    toolCalls: 0,
    tokens: 0,
    details: { guidance: draft.guidance, steps: [] },
  };
  let saved = false;
  let started = false;
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const reply = (json: unknown) => route.fulfill({ json });
    if (path === '/api/settings') return reply({ language: 'zh' });
    if ((path === '/api/overview' || path === '/api/sources/catalog')) return reply({ sources: [], serverTime: at });
    if (path === '/api/research/guidance') {
      const { messages } = request.postDataJSON();
      return reply(
        messages.length === 1
          ? { reply: '更关注政策原文还是新闻解读？', draft: null }
          : { reply: '我把政策原文作为首要证据。', draft },
      );
    }
    if (path === '/api/research/tasks' && request.method() === 'POST') {
      expect(request.postDataJSON()).toEqual(draft);
      saved = true;
      return reply(task);
    }
    if (path === `/api/research/tasks/${id}/run`) {
      expect(saved).toBe(true);
      started = true;
      return reply(run);
    }
    if (path === `/api/research/tasks/${id}`)
      return reply({
        task,
        runs: started ? [run] : [],
        candidates: [],
        moreRuns: false,
        moreCandidates: false,
      });
    return reply({ items: saved ? [task] : [] });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '来源发现', exact: true }).click();
  await expect(
    page.getByText('还没有发现任务。', { exact: false }),
  ).toBeVisible();
  await page
    .locator('#research-page')
    .getByRole('button', { name: '新建发现任务', exact: true })
    .click();
  const composer = page.getByLabel('告诉 AI 你希望怎么找');
  await expect(composer).toBeFocused();
  await composer.fill('想持续获取产业政策');
  await page.getByRole('button', { name: '发送给 AI' }).click();
  await expect(page.getByText('更关注政策原文还是新闻解读？')).toBeVisible();
  const approve = page.getByRole('button', { name: '确认并开始首轮' });
  await expect(approve).toBeHidden();
  await composer.fill('优先原文，新闻需要有出处');
  await page.getByRole('button', { name: '发送给 AI' }).click();
  await expect(
    page.getByLabel('指导词，可直接编辑或继续和 AI 修改'),
  ).toHaveValue(draft.guidance);
  expect(saved).toBe(false);
  expect(started).toBe(false);
  await approve.click();
  await expect(page.getByRole('heading', { name: draft.name })).toBeVisible();
  await expect(page.getByRole('button', { name: '停止本轮' })).toBeVisible();
  await page.getByText('执行明细 (0)', { exact: true }).click();
  await expect(
    page.getByText('本轮采用的指导', { exact: true }).locator('..'),
  ).toContainText(draft.guidance);
});

test('source leads are distinct from integrated channels and reused aliases do not inflate totals', async ({
  page,
}) => {
  const taskId = '12121212-1212-4212-8212-121212121212';
  const sourceA = '34343434-3434-4434-8434-343434343434';
  const sourceB = '56565656-5656-4565-8565-565656565656';
  const at = '2026-11-28T00:00:00.000Z';
  const candidate = (
    id: string,
    status = 'pending',
    sourceId: string | null = null,
    itemsOrigin?: string,
    reviewReason?: string,
  ) => ({
    id,
    name: '持续频道 ' + id,
    url: 'https://example.org/' + id,
    discoveredFrom: '真实频道页面',
    reason: '保留实际状态',
    evidence: [],
    status,
    sourceId,
    sourceRunId: null,
    errorCode: null,
    itemsOrigin,
    contentReview: reviewReason
      ? { verdict: 'unknown', reason: reviewReason }
      : undefined,
  });
  let findings = [
    candidate('one', 'pending', null, undefined, 'NETWORK_DENIED'),
    candidate('two'),
    candidate('three'),
  ];
  const task = {
    id: taskId,
    name: '通用渠道发现',
    enabled: false,
    nextRunAt: at,
    intervalSeconds: 86400,
    objective: '持续发现原始频道',
    guidance: '先验证持续入口',
    summary: '',
    nextActions: [],
    contextTables: [],
  };
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const reply = (json: unknown) => route.fulfill({ json });
    if ((path === '/api/overview' || path === '/api/sources/catalog')) return reply({ sources: [], serverTime: at });
    if (path === '/api/settings') return reply({ language: 'zh' });
    if (path === '/api/research/tasks') return reply({ items: [task] });
    if (path === '/api/research/tasks/' + taskId)
      return reply({
        task,
        candidates: [],
        moreRuns: false,
        moreCandidates: false,
        runs: [
          {
            id: '78787878-7878-4787-8787-787878787878',
            status: 'partial',
            trigger: 'manual',
            startedAt: at,
            finishedAt: at,
            errorCode: null,
            summary: '',
            sourceIds: [],
            toolCalls: 1,
            tokens: 100,
            usageEstimated: false,
            details: {
              steps: [
                { tool: 'continuation_review', target: 'independent_frontier' },
                {
                  tool: 'source_capacity_wait',
                  target: 'private-source-identifier',
                  errorCode: 'EXECUTION_LIMIT',
                },
                {
                  tool: 'source_verification_waiting',
                  target: '持续频道',
                  errorCode: 'EXECUTION_LIMIT',
                },
              ],
              findings,
            },
          },
        ],
      });
    return reply({ items: [] });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '来源发现', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '来源线索 3', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('本轮接入结果')).toHaveText(
    '已接入 0 · 复用关联 0 · 待验证 3',
  );
  await expect(
    page.getByRole('article').filter({ hasText: '持续频道 one' }),
  ).toContainText('目标地址被平台网络策略阻止，尚未完成原文核对。');
  await page.getByText('执行明细 (3)', { exact: true }).click();
  await expect(page.getByText('独立拓展新渠道', { exact: true })).toBeVisible();
  await expect(page.getByText('等待执行资源', { exact: true })).toBeVisible();
  await expect(
    page.getByText('保留来源，等待验证', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('private-source-identifier', { exact: true }),
  ).toHaveCount(0);
  findings = [
    candidate('new', 'integrated', sourceA, 'collected'),
    candidate('new-alias', 'integrated', sourceA, 'existing'),
    candidate('reuse', 'integrated', sourceB, 'existing'),
    candidate('pending'),
    candidate('failed', 'failed'),
  ];
  await page
    .locator('#research-page')
    .getByRole('button', { name: '刷新', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: '来源线索 5', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('本轮接入结果')).toHaveText(
    '已接入 1 · 复用关联 1 · 待验证 1 · 验证失败 1',
  );
  await expect(
    page.locator('[data-research-browser] > summary'),
  ).toBeVisible();
  await expect(
    page
      .locator('#research-page')
      .getByRole('button', { name: '新建发现任务', exact: true }),
  ).toBeVisible();
});

test('one-off source discovery runs without a topic or AI drafting', async ({
  page,
}) => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const objective = '查找相关官方发布渠道';
  const at = new Date().toISOString();
  const task = {
    id,
    name: objective,
    objective,
    mode: 'find',
    enabled: false,
    intervalSeconds: 604800,
    nextRunAt: at,
    guidance: '',
    summary: '',
    nextActions: [],
  };
  const candidate = {
    id: 'lead',
    name: '发布机构 · 公告',
    status: 'pending',
    url: 'https://example.com/notices',
    discoveredFrom: '官网公告索引',
    reason: '持续发布公告',
    evidence: [
      { url: 'https://example.com/notices', observation: '核对了带日期的更新' },
    ],
  };
  let created = false;
  let started = false;
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const reply = (json: unknown) => route.fulfill({ json });
    if (path === '/api/settings') return reply({ language: 'zh' });
    if ((path === '/api/overview' || path === '/api/sources/catalog')) return reply({ sources: [], serverTime: at });
    if (request.method() === 'POST') {
      if (path === '/api/research/tasks') {
        expect(request.postDataJSON()).toEqual({
          name: objective,
          objective,
          mode: 'find',
        });
        created = true;
        return reply(task);
      }
      expect(path).toBe(`/api/research/tasks/${id}/run`);
      expect(created).toBe(true);
      started = true;
      return reply({ id: 'run' });
    }
    if (path === `/api/research/tasks/${id}`)
      return reply({
        task,
        candidates: [candidate],
        runs: started
          ? [
              {
                id: 'run',
                status: 'succeeded',
                trigger: 'manual',
                startedAt: at,
                finishedAt: at,
                summary: '已核实公告频道',
                sourceIds: [],
                toolCalls: 2,
                tokens: 100,
                details: { mode: 'find', steps: [], findings: [candidate] },
              },
            ]
          : [],
      });
    return reply({
      items: path === '/api/research/tasks' && created ? [task] : [],
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '来源发现', exact: true }).click();
  await page.getByRole('button', { name: '直接找来源' }).click();
  await page.getByLabel('想找什么来源？').fill(objective);
  await page.getByRole('button', { name: '开始调查' }).click();
  await expect(page.getByRole('heading', { name: objective })).toBeVisible();
  await expect(
    page.getByText('仅调查来源 · 已查看 1 个候选频道'),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'example.com/notices' }),
  ).toHaveAttribute('href', 'https://example.com/notices');
});
