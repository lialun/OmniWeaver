import { test, expect, type Page } from '@playwright/test';
import { openNavigation } from './navigation';
import { auditAcrossThemes } from './accessibility-check';
import { expectZoomControl, zoomTest } from './browser-zoom';

const id = 'f1111111-1111-4111-8111-111111111111';
const otherId = 'f2222222-2222-4222-8222-222222222222';
type RecordRow = {
  id: string;
  sequence: number;
  role: string;
  content: unknown;
};
const at = '2026-12-03T08:00:00Z';
const rowId = (index: number) =>
  `f3333333-3333-4333-8333-${String(index).padStart(12, '0')}`;
const text = (index: number) =>
  `Saved message ${String(index).padStart(3, '0')}: complete retained reading content, with enough context to identify this exact historical record.`;
function rows(count = 600) {
  return Array.from({ length: count }, (_, index) => ({
    id: rowId(index),
    sequence: index + 1,
    role: index % 2 ? 'assistant' : 'user',
    content: {
      uiMessage: {
        id: rowId(index),
        role: index % 2 ? 'assistant' : 'user',
        parts: [
          { type: 'text', text: text(index) },
          ...(index === 551
            ? [
                {
                  type: 'tool-sources_list',
                  toolCallId: 'saved-evidence',
                  state: 'output-available',
                  input: {},
                  output: { items: [{ name: 'Retained evidence' }] },
                },
              ]
            : []),
        ],
        metadata:
          index % 2
            ? {
                status: 'completed',
                usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              }
            : undefined,
      },
    },
  }));
}
async function fixture(
  page: Page,
  records: RecordRow[] = rows(),
  kind = 'internal_chat',
) {
  const state = {
    records,
    reads: [] as { offset: number; limit: number }[],
    writes: [] as string[],
    failEarlier: false,
    truncateEarlier: false,
    running: false,
    gate: undefined as Promise<void> | undefined,
  };
  await page.addInitScript(
    (value) => localStorage.setItem('omniweaver.chatConversation', value),
    id,
  );
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url()),
      path = url.pathname;
    if (route.request().method() !== 'GET') state.writes.push(path);
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      return route.fulfill({ json: { sources: [], serverTime: at } });
    const summary = {
      id,
      kind,
      title: 'Complete saved conversation',
      status: state.running ? 'running' : 'completed',
      sourceId: null,
      executionStarted: true,
      messageCount: state.records.length,
      createdAt: at,
      updatedAt: at,
    };
    if (path === '/api/agent/conversations')
      return route.fulfill({
        json: {
          items: [
            summary,
            {
              ...summary,
              id: otherId,
              title: 'Other conversation',
              messageCount: 2,
            },
          ],
        },
      });
    if (path === `/api/agent/conversations/${otherId}`)
      return route.fulfill({
        json: {
          ...summary,
          id: otherId,
          title: 'Other conversation',
          messageCount: 2,
          messages: rows(2),
        },
      });
    if (path === `/api/agent/conversations/${id}`) {
      const offset = Number(url.searchParams.get('offset') ?? 0),
        limit = Number(url.searchParams.get('limit') ?? 100);
      state.reads.push({ offset, limit });
      if (offset === 200) {
        if (state.gate) await state.gate;
        if (state.failEarlier)
          return route.fulfill({
            status: 503,
            json: { error: 'HISTORY_UNAVAILABLE' },
          });
      }
      return route.fulfill({
        json: {
          ...summary,
          status: 'completed',
          messageCount: state.records.length,
          messages: state.records.slice(
            offset,
            offset + (offset === 200 && state.truncateEarlier ? 1 : limit),
          ),
        },
      });
    }
    return route.fulfill({ json: { items: [] } });
  });
  return state;
}
const message = (page: Page, index: number) =>
  page.locator(`[data-message="${rowId(index)}"]`);

for (const language of ['zh', 'en'])
  test(`${language} same-named chats expose distinguishing saved context without extra reads`, async ({ page }) => {
    await page.addInitScript(lang => localStorage.setItem('ui_language', lang), language);
    await page.setViewportSize({ width: 1440, height: 900 });
    await fixture(page, rows(2));
    const base = { kind: 'internal_chat', title: '同一业务主题', status: 'completed', sourceId: null, createdAt: at, updatedAt: at };
    let listReads = 0;
    await page.route('**/api/agent/conversations?**', route => {
      listReads++;
      return route.fulfill({ json: { items: [
        { ...base, id, messageCount: 2 },
        { ...base, id: otherId, messageCount: 8 },
        { ...base, id: 'f4444444-4444-4444-8444-444444444444', title: '独立主题', messageCount: 3 },
      ] } });
    });
    await page.goto('/#chat');
    const first = page.locator(`[data-conversation="${id}"]`);
    const second = page.locator(`[data-conversation="${otherId}"]`);
    await expect(first).toContainText(language === 'zh' ? '2 条记录' : '2 records');
    await expect(second).toContainText(language === 'zh' ? '8 条记录' : '8 records');
    await expect(page.locator('[data-conversation="f4444444-4444-4444-8444-444444444444"]')).not.toContainText(language === 'zh' ? '条记录' : 'records');
    await expect(first.locator('time')).toHaveAttribute('title', /2026/);
    expect(await first.getAttribute('title')).toContain(language === 'zh' ? '2 条记录' : '2 records');
    expect(listReads).toBeLessThanOrEqual(2);
  });
for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    for (const width of [320, 1440])
      test(`${language} ${theme} complete chat history is reachable at${width}`, async ({
        page,
      }, info) => {
        test.setTimeout(60000);
        await page.addInitScript(
          (lang) => localStorage.setItem('ui_language', lang),
          language,
        );
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 800 });
        const f = await fixture(page);
        await page.goto('/#chat');
        await expect(message(page, 599)).toBeVisible();
        await expect(message(page, 0)).toHaveCount(0);
        await page.locator('#chat-input').fill('Keep this newer unsent draft');
        const earlier = page.locator('[data-chat-earlier]');
        await expect(earlier).toBeAttached();
        await expect(page.locator('#chat-cost')).toContainText(
          language === 'zh' ? '已加载消息' : 'Loaded messages',
        );
        await message(page, 551).locator('.chat-activity > summary').click();
        const evidenceKey = await message(page, 551)
          .locator('.chat-activity')
          .getAttribute('data-key');
        await earlier.press('Enter');
        await expect(message(page, 200)).toBeAttached();
        await expect(page.locator('#chat-messages [data-message]')).toHaveCount(
          400,
        );
        await expect(
          message(page, 551).locator('.chat-activity'),
        ).toHaveAttribute('open', '');
        expect(
          await message(page, 551)
            .locator('.chat-activity')
            .getAttribute('data-key'),
        ).toBe(evidenceKey);
        await expect(earlier).toBeFocused();
        await expectZoomControl(earlier);
        await earlier.press('Enter');
        await expect(message(page, 0)).toBeAttached();
        await expect(page.locator('#chat-messages [data-message]')).toHaveCount(
          600,
        );
        await expect(earlier).toBeHidden();
        await expect(page.locator('#chat-messages')).toContainText(
          language === 'zh' ? '已到达会话开头' : 'Start of conversation',
        );
        await expect(message(page, 0).locator('.chat-text p')).toBeFocused();
        await expect(page.locator('#chat-input')).toHaveValue(
          'Keep this newer unsent draft',
        );
        await expect(page.locator('#chat-cost')).toContainText(
          language === 'zh' ? '本会话' : 'This conversation',
        );
        expect(f.reads.some((r) => r.offset === 200 && r.limit <= 200)).toBe(
          true,
        );
        expect(f.reads.some((r) => r.offset === 0 && r.limit === 200)).toBe(
          true,
        );
        expect(f.writes).toHaveLength(0);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await page.screenshot({
          path: info.outputPath('complete-history-start.png'),
        });
        if (language === 'zh' && theme === 'light' && width === 320)
          await auditAcrossThemes(page, info, 'complete-history-start');
      });

for (const theme of ['light', 'dark'] as const)
  for (const width of [320, 1440]) {
    test(`${theme} earlier completion preserves newer reading and composer focus at${width}`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 800 });
      const f = await fixture(page);
      await page.goto('/#chat');
      await expect(message(page, 599)).toBeVisible();
      let release!: () => void;
      f.gate = new Promise<void>((r) => (release = r));
      const earlier = page.locator('[data-chat-earlier]');
      await earlier.click();
      await expect(earlier).toBeDisabled();
      await message(page, 520).locator('.chat-text p').scrollIntoViewIfNeeded();
      await page.locator('#chat-input').fill('Keep this newer focused draft');
      const before = await message(page, 520).boundingBox();
      release();
      await expect(message(page, 200)).toBeAttached();
      await expect(page.locator('#chat-messages [data-message]')).toHaveCount(
        400,
      );
      const after = await message(page, 520).boundingBox();
      expect(Math.abs(after!.y - before!.y)).toBeLessThan(2);
      await expect(page.locator('#chat-input')).toBeFocused();
      await expect(page.locator('#chat-input')).toHaveValue(
        'Keep this newer focused draft',
      );
      expect(f.writes).toHaveLength(0);
    });
    test(`${theme} earlier read failure retries locally and retains content at${width}`, async ({
      page,
    }, info) => {
      test.setTimeout(40000);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 800 });
      const f = await fixture(page);
      await page.goto('/#chat');
      await expect(message(page, 599)).toBeVisible();
      await page.locator('#chat-input').fill('Retained failure draft');
      f.failEarlier = true;
      const earlier = page.locator('[data-chat-earlier]');
      await earlier.press('Enter');
      await expect(page.locator('.chat-history-note')).toContainText(
        '暂时无法读取',
      );
      await expect(earlier).toBeFocused();
      await expectZoomControl(earlier);
      await expect(page.locator('#chat-messages [data-message]')).toHaveCount(
        200,
      );
      await expect(page.locator('#chat-input')).toHaveValue(
        'Retained failure draft',
      );
      await page.screenshot({
        path: info.outputPath('earlier-read-failure.png'),
      });
      if (theme === 'light' && width === 320)
        await auditAcrossThemes(page, info, 'earlier-read-failure');
      f.failEarlier = false;
      await earlier.press('Enter');
      await expect(message(page, 200)).toBeAttached();
      await expect(page.locator('.chat-history-note')).not.toContainText(
        '暂时无法读取',
      );
      expect(f.writes).toHaveLength(0);
    });
  }
for (const width of [320, 1440]) {
  test(`a late earlier read stays with its conversation at${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const f = await fixture(page);
    await page.goto('/#chat');
    await expect(message(page, 599)).toBeVisible();
    await page.locator('#chat-input').fill('Original conversation draft');
    let release!: () => void;
    f.gate = new Promise<void>((r) => (release = r));
    await page.locator('[data-chat-earlier]').click();
    await expect(page.locator('[data-chat-earlier]')).toBeDisabled();
    const open = page.locator('#chat-history-toggle');
    if (!(await page.locator(`[data-conversation="${otherId}"]`).isVisible())) await open.click();
    await page.locator(`[data-conversation="${otherId}"]`).click();
    await expect(page.locator('#chat-heading-title')).toHaveText(
      'Other conversation',
    );
    await page.locator('#chat-input').fill('Other newer draft');
    release();
    await expect.poll(() => f.reads.some((r) => r.offset === 200)).toBe(true);
    await expect(page.locator('#chat-heading-title')).toHaveText(
      'Other conversation',
    );
    await expect(page.locator('#chat-input')).toHaveValue('Other newer draft');
    await expect(page.locator('#chat-messages [data-message]')).toHaveCount(2);
    await expect(page.locator('[data-chat-earlier]')).toHaveCount(0);
    if (!(await page.locator(`[data-conversation="${id}"]`).isVisible())) await open.click();
    await page.locator(`[data-conversation="${id}"]`).click();
    await expect(message(page, 200)).toBeAttached();
    await expect(page.locator('#chat-input')).toHaveValue(
      'Original conversation draft',
    );
    expect(await page.locator('#chat-messages').getAttribute('aria-live')).toBe(
      'polite',
    );
    expect(f.writes).toHaveLength(0);
  });
  test(`polling fills new history without dropping loaded earlier records at${width}`, async ({
    page,
  }) => {
    await page.clock.install();
    await page.setViewportSize({ width, height: 800 });
    const initial = rows();
    if (width === 320)
      initial[401].content.uiMessage.metadata!.status = 'running';
    const f = await fixture(page, initial);
    await page.goto('/#chat');
    await expect(message(page, 599)).toBeVisible();
    await page.locator('[data-chat-earlier]').click();
    await expect(message(page, 200)).toBeAttached();
    if (width === 320)
      await expect(message(page, 401).locator('.chat-cursor')).toBeAttached();
    await message(page, 520).locator('.chat-text p').scrollIntoViewIfNeeded();
    await page.locator('#chat-input').fill('Polling draft');
    const before = await message(page, 520).boundingBox();
    f.records.push(...rows(1010).slice(600));
    if (width === 320) f.records[401] = rows()[401];
    await page.clock.runFor(12000);
    await expect(message(page, 1009)).toBeAttached();
    await expect(message(page, 200)).toBeAttached();
    await expect(message(page, 600)).toBeAttached();
    if (width === 320)
      await expect(
        message(page, 401).locator('.chat-activity.running'),
      ).toHaveCount(0);
    await expect(page.locator('#chat-messages [data-message]')).toHaveCount(
      810,
    );
    const after = await message(page, 520).boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThan(2);
    await expect(page.locator('#chat-input')).toHaveValue('Polling draft');
    expect(f.reads.every((r) => r.limit <= 200)).toBe(true);
    expect(f.writes).toHaveLength(0);
  });
  test(`short conversations omit ineffective earlier controls at${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await fixture(page, rows(4));
    await page.goto('/#chat');
    await expect(message(page, 3)).toBeVisible();
    await expect(page.locator('[data-chat-earlier]')).toHaveCount(0);
    await expect(page.locator('.chat-history-earlier')).toHaveCount(0);
  });
}
for (const language of ['zh', 'en'])
  for (const width of [320, 1440])
    test(`${language} repair history keeps its evidence identity across earlier pages at${width}`, async ({
      page,
    }, info) => {
      test.setTimeout(40000);
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.setViewportSize({ width, height: 800 });
      const records: RecordRow[] = Array.from({ length: 403 }, (_, i) => ({
        id: rowId(i),
        sequence: i + 1,
        role: i === 0 ? 'user' : i === 1 ? 'system' : 'assistant',
        content:
          i === 0
            ? { text: 'Original repair request' }
            : i === 1
              ? {
                  repairPrompt: {
                    system: 'Original system prompt',
                    user: 'Original user prompt',
                    tools: ['sources_list'],
                  },
                }
              : i === 402
                ? {
                    outcome: 'needs_user',
                    diagnosis: 'Final repair diagnostic',
                  }
                : { text: `Saved repair activity ${i}: retained evidence` },
      }));
      const f = await fixture(page, records, 'auto_repair');
      await page.goto('/#chat');
      await expect(page.locator('#chat-messages')).toContainText(
        'Final repair diagnostic',
      );
      const assistant = page.locator('.chat-message.assistant');
      const key = await assistant.getAttribute('data-message');
      await assistant.locator('.chat-activity > summary').click();
      await expect(assistant.locator('.chat-activity')).toHaveAttribute(
        'open',
        '',
      );
      await page.locator('[data-chat-earlier]').press('Enter');
      await expect(page.locator('#chat-messages')).toContainText(
        'Saved repair activity 3:',
      );
      await expect(assistant).toHaveAttribute('data-message', key!);
      await expect(assistant.locator('.chat-activity')).toHaveAttribute(
        'open',
        '',
      );
      await page.locator('[data-chat-earlier]').press('Enter');
      await expect(page.locator('#chat-messages')).toContainText(
        'Original repair request',
      );
      await expect(assistant).toHaveAttribute('data-message', key!);
      await expect(assistant.locator('.chat-activity')).toHaveAttribute(
        'open',
        '',
      );
      await expect(page.locator('#chat-prompt')).toBeVisible();
      await expect(page.locator('#chat-prompt')).toContainText('Prompt');
      expect(f.writes).toHaveLength(0);
      await page.screenshot({
        path: info.outputPath('complete-repair-history.png'),
      });
    });
for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest(
      `${language} ${theme} earlier history stays keyboard accessible at native zoom`,
      async ({ page, zoom }) => {
        await page.addInitScript(
          (lang) => localStorage.setItem('ui_language', lang),
          language,
        );
        await page.emulateMedia({ colorScheme: theme });
        await fixture(page);
        await page.goto('/#chat');
        await expect(message(page, 599)).toBeVisible();
        const earlier = page.locator('[data-chat-earlier]');
        await earlier.focus();
        for (const factor of [2, 4]) {
          await zoom(factor);
          await expectZoomControl(earlier);
          await earlier.press('Enter');
        }
        await expect(message(page, 0)).toBeAttached();
        await expect(earlier).toBeHidden();
        await expect(message(page, 0).locator('.chat-text p')).toBeFocused();
      },
    );

for (const width of [320, 1440])
  test(`workflow assistants reuse complete history without losing drafts at${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const f = await fixture(page);
    const taskId = 'f7777777-7777-4777-8777-777777777777';
    await page.addInitScript(
      ({ taskId, id }) =>
        localStorage.setItem(
          'omniweaver.taskConversations',
          JSON.stringify({ [taskId]: id }),
        ),
      { taskId, id },
    );
    const definition = {
      name: 'History inspection workflow',
      description: 'Inspect saved content',
      enabled: false,
      intervalSeconds: 86400,
      timeoutSeconds: 600,
      input: null,
      nodes: [
        {
          id: 'read',
          name: 'Read saved content',
          description: 'Read previously saved content',
          dependsOn: [],
          code: 'export default async function(){return [];}',
          tools: [],
          mcp: [],
          timeoutSeconds: 300,
        },
      ],
    };
    await page.route('**/api/tasks**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() !== 'GET') f.writes.push(path);
      if (path === '/api/tasks')
        return route.fulfill({
          json: {
            items: [
              {
                id: taskId,
                revision: 1,
                name: definition.name,
                enabled: false,
                nodeCount: 1,
              },
            ],
          },
        });
      if (path === `/api/tasks/${taskId}`)
        return route.fulfill({
          json: {
            task: { id: taskId, revision: 1, definition, nextRunAt: at },
            runs: [],
          },
        });
      return route.fulfill({ json: { items: [] } });
    });
    await page.goto('/#tasks/' + taskId);
    await expect(page.locator('[data-task-flow] .task-card')).toBeVisible();
    await page.getByRole('button', { name: '展开助手', exact: true }).click();
    await expect(message(page, 599)).toBeAttached();
    await page.locator('#chat-input').fill('Keep the workflow assistant draft');
    await page.locator('[data-chat-earlier]').press('Enter');
    await expect(message(page, 200)).toBeAttached();
    await expectZoomControl(page.locator('[data-chat-earlier]'));
    await expect(page.locator('#chat-input')).toHaveValue(
      'Keep the workflow assistant draft',
    );
    await page
      .locator('.task-assistant')
      .getByRole('button', { name: '收起', exact: true })
      .click();
    await page.getByRole('button', { name: '展开助手', exact: true }).click();
    await expect(message(page, 200)).toBeAttached();
    await expect(page.locator('#chat-input')).toHaveValue(
      'Keep the workflow assistant draft',
    );
    expect(f.writes).toHaveLength(0);
  });

for (const width of [320, 1440])
  test(`an incomplete earlier page never skips missing records at${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const f = await fixture(page);
    await page.goto('/#chat');
    await expect(message(page, 599)).toBeVisible();
    await page.locator('#chat-input').fill('Incomplete page draft');
    f.truncateEarlier = true;
    const earlier = page.locator('[data-chat-earlier]');
    await earlier.press('Enter');
    await expect(page.locator('.chat-history-note')).toContainText(
      '暂时无法读取',
    );
    await expect(page.locator('#chat-messages [data-message]')).toHaveCount(
      200,
    );
    await expect(message(page, 200)).toHaveCount(0);
    await expect(page.locator('#chat-input')).toHaveValue(
      'Incomplete page draft',
    );
    f.truncateEarlier = false;
    await earlier.press('Enter');
    await expect(message(page, 200)).toBeAttached();
    await expect(message(page, 399)).toBeAttached();
    await expect(page.locator('#chat-messages [data-message]')).toHaveCount(
      400,
    );
    expect(f.writes).toHaveLength(0);
  });

test('a stalled earlier read has a bounded recovery without losing the transcript', async ({
  page,
}) => {
  test.setTimeout(40000);
  await page.setViewportSize({ width: 1440, height: 800 });
  const f = await fixture(page);
  await page.goto('/#chat');
  await expect(message(page, 599)).toBeVisible();
  await page.locator('#chat-input').fill('Keep the stalled-read draft');
  let release!: () => void;
  f.gate = new Promise<void>((r) => (release = r));
  const failed = page.waitForEvent(
    'requestfailed',
    (request) => new URL(request.url()).searchParams.get('offset') === '200',
  );
  const earlier = page.locator('[data-chat-earlier]');
  await earlier.press('Enter');
  await expect(earlier).toBeDisabled();
  try {
    await expect(page.locator('.chat-history-note')).toContainText(
      '暂时无法读取',
      { timeout: 20000 },
    );
    await failed;
    await expect(earlier).toBeEnabled();
    await expect(page.locator('#chat-messages [data-message]')).toHaveCount(
      200,
    );
    await expect(page.locator('#chat-input')).toHaveValue(
      'Keep the stalled-read draft',
    );
  } finally {
    release();
    f.gate = undefined;
  }
  await earlier.press('Enter');
  await expect(message(page, 200)).toBeAttached();
  await expect(page.locator('#chat-messages [data-message]')).toHaveCount(400);
  expect(f.writes).toHaveLength(0);
});
