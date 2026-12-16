import { expect, test, type Page } from '@playwright/test';

const conversationId = '11111111-1111-4111-8111-111111111111';
const taskId = '22222222-2222-4222-8222-222222222222';
const runId = '33333333-3333-4333-8333-333333333333';
const itemId = '44444444-4444-4444-8444-444444444444';
const sourceId = '55555555-5555-4555-8555-555555555555';
const candidateId = '66666666-6666-4666-8666-666666666666';
const now = '2026-12-02T01:00:00Z';
const channel = 'https://publisher.example/research';
const candidate = {
  id: candidateId,
  name: '独立技术研究',
  url: channel,
  status: 'integrated',
  reason: '研究内容有方法与测试条件；部分文章可能不适合专题。',
  sourceId,
  evidence: [
    { url: channel, observation: '最近发布与持续更新栏目' },
    {
      url: channel + '/comparison',
      observation: '同一硬件环境下的真实方法和测试结果。',
    },
    { url: channel + '/comparison', observation: '未出现在原网页的模型描述。' },
  ],
  items: [
    { id: itemId, title: '活动报名与合作伙伴介绍', url: channel + '/event' },
  ],
  assessment: {
    verdict: 'qualified',
    samples: [
      { title: '活动报名与合作伙伴介绍', url: channel + '/event' },
      { title: '有测试条件的技术比较', url: channel + '/comparison' },
    ],
  },
};
async function fixture(page: Page, running = false, capped = false) {
  const requests: Record<string, unknown>[] = [];
  let messages: unknown[] = [
    {
      id: 'assistant-record',
      role: 'assistant',
      content: {
        uiMessage: {
          id: 'reply',
          role: 'assistant',
          parts: [
            { type: 'text', text: '请检查本轮来源与内容。' },
            {
              type: 'dynamic-tool',
              toolName: 'platform_tool_call',
              state: 'output-available',
              toolCallId: 'research-run',
              input: { name: 'research_tasks_run', input: { taskId } },
              output: JSON.stringify({
                id: runId,
                taskId,
                status: 'succeeded',
              }),
            },
          ],
          metadata: { status: 'completed' },
        },
      },
    },
  ];
  if (capped)
    messages = [
      {
        id: 'assistant-record',
        role: 'assistant',
        content: {
          uiMessage: {
            id: 'reply',
            role: 'assistant',
            metadata: { status: 'completed' },
            parts: [
              { type: 'text', text: '已读取来源记录。' },
              {
                type: 'dynamic-tool',
                toolName: 'platform_tool_call',
                state: 'output-available',
                toolCallId: 'large-read',
                input: { name: 'research_tasks_get', input: { taskId } },
                output: JSON.stringify({
                  truncated: true,
                  preview: 'Large bounded research evidence',
                }),
              },
            ],
          },
        },
      },
    ];
  const run = {
    id: runId,
    taskId,
    status: running ? 'running' : 'partial',
    startedAt: now,
    summary: '找到一个已关联来源和一个需要访问条件的候选。',
    errorCode: 'RESEARCH_INCOMPLETE',
    details: {
      guidance: '优先原创技术内容（本轮版本）',
      findings: [
        candidate,
        {
          id: 'blocked',
          name: '实践社区',
          url: 'https://community.example/posts',
          status: 'needs_user',
          reason: '需要登录，尚未取得正文。',
          evidence: [],
        },
      ],
      pages: [
        {
          url: channel + '/comparison',
          title: '技术比较',
          text: '产品菜单 · 联系销售\n同一硬件环境下的真实方法和测试结果。',
        },
      ],
      searches: [
        {
          query: '技术研究渠道',
          links: [channel, 'https://uninspected.example/news'],
        },
      ],
      steps: [],
    },
  };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if(path==='/api/applications')return route.fulfill({json:{revision:1,items:[
      {id:'research',state:'enabled',views:['research.list'],requires:[]},
      {id:'collection',state:'enabled',views:['source.list'],requires:[]}
    ],chatResults:{research_tasks_run:'discoveryRun',research_tasks_get:'discoveryTask'}}});
    if (path === '/api/research/runs/' + runId + '/cancel') {
      run.status = 'partial';
      run.errorCode = 'RESEARCH_CANCELLED';
      return route.fulfill({ json: { cancellationRequested: true } });
    }
    if (path === '/api/settings')
      return route.fulfill({ json: { language: 'zh' } });
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      return route.fulfill({ json: { sources: [], serverTime: now } });
    if (path === '/api/agent/conversations')
      return route.fulfill({
        json: {
          items: [
            {
              id: conversationId,
              purpose: 'topic',
              kind: 'internal_chat',
              title: '我的专题建设',
              status: 'completed',
              createdAt: now,
              updatedAt: now,
              messageCount: messages.length,
            },
          ],
        },
      });
    if (path === '/api/agent/conversations/' + conversationId)
      return route.fulfill({
        json: {
          id: conversationId,
          purpose: 'topic',
          kind: 'internal_chat',
          status: 'completed',
          messageCount: messages.length,
          messages,
        },
      });
    if (path === '/api/research/tasks/' + taskId)
      return route.fulfill({
        json: {
          task: {
            id: taskId,
            name: '开源技术来源发现',
            objective: '持续发现原创技术研究与实践',
            guidance: '排除活动宣传（待下轮使用）',
          },
          candidates: [candidate],
          runs: [run],
          moreCandidates: false,
        },
      });
    if (path === '/api/items/' + itemId)
      return route.fulfill({
        json: {
          id: itemId,
          sourceId,
          externalId: 'event',
          title: '活动报名与合作伙伴介绍',
          content: '活动日程与报名信息，没有技术证据。',
          createdAt: now,
          updatedAt: now,
          contentKind: 'document',
        },
      });
    if (path === '/api/items')
      return route.fulfill({
        json: {
          items: [
            {
              id: itemId,
              title: '活动报名与合作伙伴介绍',
              url: channel + '/event',
            },
          ],
        },
      });
    if (path === '/api/agent/chat/stream') {
      const body = route.request().postDataJSON();
      requests.push(body);
      messages.push({
        id: 'feedback',
        role: 'user',
        content: {
          uiMessage: {
            id: 'user-feedback',
            role: 'user',
            parts: [
              { type: 'text', text: body.message },
              ...(body.researchContext
                ? [
                    {
                      type: 'data-research-context',
                      data: body.researchContext,
                    },
                  ]
                : []),
            ],
            metadata: { purpose: body.purpose },
          },
        },
      });
      const chunks = [
        { type: 'start', messageId: 'followup' },
        { type: 'text-start', id: 'text' },
        {
          type: 'text-delta',
          id: 'text',
          delta: '建议排除活动宣传，保留有测试条件的技术文章；规则尚未应用。',
        },
        { type: 'text-end', id: 'text' },
        {
          type: 'finish',
          finishReason: 'stop',
          messageMetadata: { status: 'completed' },
        },
      ];
      return route.fulfill({
        headers: {
          'content-type': 'text/event-stream',
          'x-conversation-id': conversationId,
          'x-vercel-ai-ui-message-stream': 'v1',
        },
        body:
          chunks.map((c) => 'data: ' + JSON.stringify(c) + '\n\n').join('') +
          'data: [DONE]\n\n',
      });
    }
    return route.fulfill({ json: { items: [] } });
  });
  await page.goto('/#chat');
  await page.getByRole('button', { name: '会话历史', exact: true }).click();
  await page.locator('[data-conversation="' + conversationId + '"]').click();
  return requests;
}

test('source inspection is attached to the real reply and feedback retains its article and scope across reload', async ({
  page,
}) => {
  const requests = await fixture(page);
  const card = page.locator('.research-chat-host');
  await expect(card).toBeVisible();
  await expect(page.locator('[data-message="reply"]')).toContainText(
    '独立技术研究',
  );
  await expect(card).toContainText(
    '本轮记录 2 个候选，核实频道 1 个，关联采集源 1 个',
  );
  const source = card
    .locator('.research-chat-source')
    .filter({ hasText: '独立技术研究' });
  await source.getByText('活动报名与合作伙伴介绍', { exact: true }).click();
  await source.getByRole('button', { name: '阅读已入库正文' }).click();
  await expect(page.locator('#article-dialog')).toContainText('没有技术证据');
  await page.keyboard.press('Escape');
  await source
    .locator('.research-chat-sample')
    .filter({ hasText: '活动报名与合作伙伴介绍' })
    .getByRole('button', { name: '对这条内容提意见' })
    .click();
  await expect(page.locator('#research-context')).toContainText(
    '活动报名与合作伙伴介绍 / 独立技术研究',
  );
  await expect(page.locator('#chat-form textarea')).toHaveCount(1);
  await expect(page.locator('#chat-form [type="submit"]')).toHaveCount(1);
  expect(
    await page
      .locator('#chat-input')
      .evaluate(
        (input) =>
          input.getBoundingClientRect().width /
          input.closest('form')!.getBoundingClientRect().width,
      ),
  ).toBeGreaterThan(0.6);
  await page.locator('[data-research-scope]').selectOption('similar');
  await page
    .locator('#chat-input')
    .fill('以后不要活动宣传，但保留这个来源的技术评测。');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-messages')).toContainText('规则尚未应用');
  expect(requests[0].message).toBe(
    '以后不要活动宣传，但保留这个来源的技术评测。',
  );
  expect(requests[0].purpose).toBe('topic');
  expect(requests[0].researchContext).toMatchObject({
    taskId,
    runId,
    candidateUrl: channel,
    itemId,
    articleUrl: channel + '/event',
    scope: 'similar',
  });
  await page.reload();
  await expect(page.locator('#chat-messages')).toContainText(
    '意见针对 · 活动报名与合作伙伴介绍 / 独立技术研究 · 今后同类内容',
  );
});

test('mobile review distinguishes observed content, inaccessible candidates and unverified search links', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  const card = page.locator('.research-chat-host');
  await card
    .locator('.research-chat-source')
    .filter({ hasText: '实践社区' })
    .locator('summary')
    .first()
    .click();
  await expect(card).toContainText('尚无经过检查的内容样本');
  await card.getByText('检索线索 1 条 · 尚未逐一核实', { exact: true }).click();
  await expect(
    card.getByRole('link', {
      name: 'https://uninspected.example/news',
      exact: true,
    }),
  ).toBeVisible();
  await card
    .locator('.research-chat-source')
    .filter({ hasText: '实践社区' })
    .getByRole('button', { name: '对这个来源提意见' })
    .click();
  await expect(page.locator('#research-context')).toContainText('实践社区');
  await expect(page.locator('#chat-input')).toBeFocused();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBeTruthy();
});

test('stopping discovery retains the source evidence and the conversation feedback entry', async ({
  page,
}) => {
  await fixture(page, true);
  const card = page.locator('.research-chat-host');
  await card.getByRole('button', { name: '停止本轮调查', exact: true }).click();
  await expect(card).toContainText('本轮已停止');
  await expect(card).toContainText('独立技术研究');
  await card.getByRole('button', { name: '调整整体方向', exact: true }).click();
  await expect(page.locator('#research-context')).toContainText(
    '开源技术来源发现',
  );
  await expect(page.locator('#chat-input')).toBeFocused();
});

test('large discovery evidence still opens a real inspection card from its successful typed read', async ({
  page,
}) => {
  await fixture(page, false, true);
  const card = page.locator('.research-chat-host');
  await expect(card).toContainText('独立技术研究');
  await card.getByRole('button', { name: '调整整体方向', exact: true }).click();
  await expect(page.locator('#research-context')).toContainText(
    '开源技术来源发现',
  );
});

test('article inspection exposes grounded excerpts before navigation-heavy raw records', async ({
  page,
}) => {
  await fixture(page);
  const sample = page
    .locator('.research-chat-sample')
    .filter({ hasText: '有测试条件的技术比较' });
  await sample.getByText('有测试条件的技术比较', { exact: true }).click();
  await expect(
    sample.getByText('同一硬件环境下的真实方法和测试结果。', { exact: true }),
  ).toBeVisible();
  await expect(
    sample.getByText('未出现在原网页的模型描述。', { exact: true }),
  ).toHaveCount(0);
  const raw = sample.locator('details details');
  await expect(raw.locator('p')).toBeHidden();
  await raw.locator('summary').click();
  await expect(raw.locator('p')).toBeVisible();
  await expect(raw).toContainText('产品菜单 · 联系销售');
});

test('model preflight rejection resubmits feedback in its existing conversation with the original selected evidence', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const saved = await fixture(page);
  const requests: Record<string, unknown>[] = [];
  let fail = true;
  await page.route('**/api/settings/llm', (route) =>
    route.fulfill({ json: { llm: { profiles: [], routing: { rules: [] } } } }),
  );
  await page.route('**/api/agent/chat/stream', (route) => {
    requests.push(route.request().postDataJSON());
    return fail
      ? route.fulfill({
          status: 400,
          json: {
            error: 'LLM_PROFILE_NOT_FOUND',
            message: '模型配置已删除，请检查设置',
          },
        })
      : route.fallback();
  });
  const source = page
    .locator('.research-chat-source')
    .filter({ hasText: '独立技术研究' });
  await source.getByText('活动报名与合作伙伴介绍', { exact: true }).click();
  await source
    .locator('.research-chat-sample')
    .filter({ hasText: '活动报名与合作伙伴介绍' })
    .getByRole('button', { name: '对这条内容提意见' })
    .click();
  await page.locator('[data-research-scope]').selectOption('similar');
  await page
    .locator('#chat-input')
    .fill('保留技术评测，今后不采用这类活动宣传');
  await page.locator('#chat-send').click();
  const setup = page.getByRole('button', { name: '配置 AI 模型', exact: true });
  await expect(setup).toBeVisible();
  expect(saved).toHaveLength(0);
  await page.locator('#chat-input').fill('稍后讨论下一轮调查方向');
  await setup.click();
  await expect(page.locator('#settings-llm')).toBeVisible();
  await page.goBack();
  await expect(setup).toBeVisible();
  fail = false;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('#chat-messages')).toContainText('规则尚未应用');
  expect(requests).toHaveLength(2);
  expect(requests[1].conversationId).toBe(conversationId);
  expect(requests[1].retry).toBe(true);
  expect(requests[1].turnId).toBe(requests[0].turnId);
  expect(requests[1].message).toBe(requests[0].message);
  expect(requests[1].researchContext).toEqual(requests[0].researchContext);
  expect(requests[1].researchContext).toMatchObject({
    taskId,
    runId,
    itemId,
    scope: 'similar',
  });
  await expect(page.locator('#chat-input')).toHaveValue(
    '稍后讨论下一轮调查方向',
  );
  await expect(page.locator('.chat-message.user')).toHaveCount(1);
});
