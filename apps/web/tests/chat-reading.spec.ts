import { test, expect, type Page } from '@playwright/test';
import { zoomTest, expectZoomControl } from './browser-zoom';
import { auditAcrossThemes } from './accessibility-check';

const id = 'b9222222-2222-4222-8222-222222222222';
const taskId = 'b9333333-3333-4333-8333-333333333333';
const at = '2026-12-03T09:00:00Z';
async function fixture(page: Page, embedded = false) {
  const writes: string[] = [];
  await page.addInitScript(
    ({ id, taskId, embedded }) => {
      localStorage.setItem('omniweaver.chatConversation', id);
      if (embedded)
        localStorage.setItem(
          'omniweaver.taskConversations',
          JSON.stringify({ [taskId]: id }),
        );
    },
    { id, taskId, embedded },
  );
  const definition = {
    name: 'Reading review workflow',
    description: 'Inspect saved results',
    enabled: false,
    intervalSeconds: 86400,
    timeoutSeconds: 600,
    input: null,
    nodes: [
      {
        id: 'read',
        name: 'Read saved records',
        description: 'Inspect saved records',
        dependsOn: [],
        code: 'export default async function(){return [];}',
        tools: [],
        mcp: [],
        timeoutSeconds: 300,
      },
    ],
  };
  const prose = Array.from(
    { length: 45 },
    (_, i) =>
      `Reading paragraph ${String(i).padStart(2, '0')}. ` +
      'This paragraph contains enough detail to identify the saved explanation, keep its context visible, and compare the reading position as the available width changes. '.repeat(
        3,
      ),
  ).join('\n\n');
  const messages = [
    {
      role: 'user',
      content: {
        uiMessage: {
          id: 'reading-user',
          role: 'user',
          parts: [{ type: 'text', text: 'Explain the saved result' }],
        },
      },
    },
    {
      role: 'assistant',
      content: {
        uiMessage: {
          id: 'reading-answer',
          role: 'assistant',
          parts: [{ type: 'text', text: prose }],
          metadata: { status: 'completed' },
        },
      },
    },
  ];
  const summary = {
    id,
    kind: 'internal_chat',
    title: 'Saved explanation for keyboard reading',
    status: 'completed',
    messageCount: 2,
    createdAt: at,
    updatedAt: at,
  };
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'GET') writes.push(path);
    return route.fulfill({
      json:
        (path === '/api/overview' || path === '/api/sources/catalog')
          ? { sources: [], serverTime: at }
          : path === '/api/agent/conversations'
            ? { items: [summary] }
            : path === `/api/agent/conversations/${id}`
              ? { ...summary, messages }
              : path === '/api/tasks'
                ? {
                    items: [
                      {
                        id: taskId,
                        revision: 1,
                        name: definition.name,
                        enabled: false,
                        nodeCount: 1,
                      },
                    ],
                  }
                : path === `/api/tasks/${taskId}`
                  ? {
                      task: {
                        id: taskId,
                        revision: 1,
                        definition,
                        nextRunAt: at,
                      },
                      runs: [],
                    }
                  : { items: [] },
    });
  });
  await page.goto(embedded ? '/#tasks/' + taskId : '/#chat');
  if (embedded) await page.locator('[data-task-assistant-toggle]').click();
  await expect(page.locator('#chat-messages')).toContainText(
    'Reading paragraph 00',
  );
  return { writes };
}
for (const width of [1024, 1600])
  test(`desktop history can yield space without losing the paragraph or draft at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture(page);
    await page.locator('#chat-input').fill('Continue this unsent explanation');
    const paragraph = page.locator('.chat-markdown p').filter({ hasText: 'Reading paragraph 20.' });
    await paragraph.evaluate(el => {
      const list = document.querySelector('#chat-messages')!;
      list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top + 30;
    });
    const progress = () => paragraph.evaluate(el => {
      const box = document.querySelector('#chat-messages')!.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return (box.top - rect.top) / rect.height;
    });
    await expect.poll(progress).toBeGreaterThan(0);
    const before = await progress();
    const originalWidth = (await page.locator('#chat-shell-slot').boundingBox())!.width;
    const toggle = page.locator('#chat-history-toggle');
    await toggle.click();
    await expect(page.locator('#chat-history-panel')).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect((await page.locator('#chat-shell-slot').boundingBox())!.width).toBeGreaterThan(originalWidth + 200);
    await expect.poll(async () => Math.abs(await progress() - before)).toBeLessThan(0.02);
    await page.screenshot({ path: info.outputPath(`focused-chat-${width}.png`) });
    await toggle.click();
    await expect(page.locator('#chat-history-panel')).toBeVisible();
    await expect.poll(async () => Math.abs(await progress() - before)).toBeLessThan(0.02);
    await toggle.click();
    await page.setViewportSize({ width: 390, height: 844 });
    await toggle.click();
    await page.locator('#chat-history-search').focus();
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator('#chat-history-panel')).toBeHidden();
    await expect(toggle).toBeFocused();
    await expect(page.locator('#chat-input')).toHaveValue('Continue this unsent explanation');
    expect(f.writes).toEqual([]);
  });

for (const embedded of [false, true])
  for (const width of [320, 1600]) {
    test(`${embedded ? 'embedded' : 'ordinary'} transcript has a keyboard reading entry at ${width}`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 900 });
      const f = await fixture(page, embedded);
      await page
        .locator('#chat-input')
        .fill('Retain this unsent reading draft');
      const heading = page.locator(
        embedded ? '[data-task-assistant-toggle]' : '#chat-heading-title',
      );
      await heading.focus();
      await heading.press('Tab');
      const transcript = page.locator('#chat-messages');
      await expect(transcript).toBeFocused();
      await expect(transcript).toHaveAccessibleName(
        /对话内容|Conversation content/,
      );
      const before = await transcript.evaluate((el) => el.scrollTop);
      await transcript.press(before > 100 ? 'PageUp' : 'PageDown');
      await expect
        .poll(() =>
          transcript.evaluate(
            (el, origin) => Math.abs(el.scrollTop - origin),
            before,
          ),
        )
        .toBeGreaterThan(20);
      await expect(page.locator('#chat-input')).toHaveValue(
        'Retain this unsent reading draft',
      );
      expect(f.writes).toHaveLength(0);
      if (!embedded && width === 320)
        await auditAcrossThemes(page, info, 'keyboard-transcript');
      await page.screenshot({
        path: info.outputPath('keyboard-transcript.png'),
      });
    });
    test(`${embedded ? 'embedded' : 'ordinary'} unfocused paragraph stays readable through reflow from ${width}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const f = await fixture(page, embedded);
      await page.locator('#chat-input').fill('Keep this independent draft');
      const paragraph = page
        .locator('.chat-markdown p')
        .filter({ hasText: 'Reading paragraph 20.' });
      await paragraph.scrollIntoViewIfNeeded();
      await paragraph.click();
      await expect(page.locator('#chat-input')).not.toBeFocused();
      // A wheel event makes the current reading intent explicit without focusing a control.
      await paragraph.hover();
      const beforeWheel = await page
        .locator('#chat-messages')
        .evaluate((el) => el.scrollTop);
      await page.mouse.wheel(0, 40);
      await expect
        .poll(() =>
          page.locator('#chat-messages').evaluate((el) => el.scrollTop),
        )
        .toBeGreaterThan(beforeWheel);
      const index = await page
        .locator('.chat-markdown p')
        .evaluateAll((nodes) =>
          nodes.findIndex((el) => {
            const r = el.getBoundingClientRect(),
              box = document
                .querySelector('#chat-messages')!
                .getBoundingClientRect();
            return (
              r.bottom > Math.max(box.top, 56) + 12 &&
              r.top < Math.min(box.bottom, innerHeight) - 12
            );
          }),
        );
      expect(index).toBeGreaterThan(-1);
      const reading = page.locator('.chat-markdown p').nth(index);
      for (const size of [
        { width: width === 320 ? 1600 : 320, height: 700 },
        { width, height: 900 },
      ]) {
        await page.setViewportSize(size);
        await expect
          .poll(() =>
            reading.evaluate((el) => {
              const r = el.getBoundingClientRect(),
                box = document
                  .querySelector('#chat-messages')!
                  .getBoundingClientRect();
              const top = Math.max(
                  box.top,
                  document
                    .querySelector('.platform-mobile-navigation')
                    ?.getBoundingClientRect().bottom ?? 0,
                  0,
                ),
                bottom = Math.min(box.bottom, innerHeight);
              return r.bottom > top + 12 && r.top < bottom - 12;
            }),
          )
          .toBe(true);
        await expect(page.locator('#chat-input')).toHaveValue(
          'Keep this independent draft',
        );
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
      }
      expect(f.writes).toHaveLength(0);
    });
  }
for (const embedded of [false, true])
  for (const language of ['zh', 'en'])
    for (const theme of ['light', 'dark'] as const)
      zoomTest.describe(
        `${embedded ? 'embedded' : 'ordinary'} ${language} ${theme} native transcript reading`,
        () => {
          zoomTest.use({ colorScheme: theme });
          zoomTest(
            'keyboard reading remains reachable through native200and400percent',
            async ({ page, zoom }) => {
              await page.addInitScript(
                (lang) => localStorage.setItem('ui_language', lang),
                language,
              );
              const f = await fixture(page, embedded);
              for (const factor of [2, 4]) {
                await zoom(factor);
                const entry = page.locator(
                  embedded
                    ? '[data-task-assistant-toggle]'
                    : '#chat-heading-title',
                );
                await entry.focus();
                await entry.press('Tab');
                const transcript = page.locator('#chat-messages');
                await expect(transcript).toBeFocused();
                await expectZoomControl(transcript);
                const before = await transcript.evaluate((el) => el.scrollTop);
                await transcript.press(before > 100 ? 'PageUp' : 'PageDown');
                await expect
                  .poll(() =>
                    transcript.evaluate(
                      (el, origin) => Math.abs(el.scrollTop - origin),
                      before,
                    ),
                  )
                  .toBeGreaterThan(10);
                const input = page.locator('#chat-input');
                await input.fill('Native zoom reading draft');
                await expectZoomControl(input);
              }
              expect(f.writes).toHaveLength(0);
            },
          );
        },
      );

for (const embedded of [false, true])
  test(`${embedded ? 'embedded' : 'ordinary'} composer uses one frame and one action row at320`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await fixture(page, embedded);
    const input = page.locator('#chat-input');
    await input.fill('Keep this draft while reading');
    const geometry = await page.locator('#chat-form').evaluate((form) => {
      const input = form.querySelector('textarea')!,
        action = form.querySelector('#chat-send')!,
        r = input.getBoundingClientRect(),
        a = action.getBoundingClientRect();
      return {
        height: form.getBoundingClientRect().height,
        innerBorder: getComputedStyle(input).borderTopWidth,
        sharedRow: a.top < r.bottom && a.bottom > r.top,
      };
    });
    await info.attach('composer-geometry', {
      body: JSON.stringify(geometry),
      contentType: 'application/json',
    });
    expect(geometry.innerBorder).toBe('0px');
    expect(geometry.sharedRow).toBe(true);
    await expect(input).toHaveValue('Keep this draft while reading');
  });

test.describe('touch composer recovery', () => {
  test.use({ hasTouch: true });
  for (const embedded of [false, true])
    for (const theme of ['light', 'dark'] as const)
      test(`${embedded ? 'embedded' : 'ordinary'} ${theme} exposes only the pending touch action`, async ({
        page,
      }, info) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: 320, height: 500 });
        await fixture(page, embedded);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let posts = 0;
        await page.route('**/api/agent/chat/stream', async (route) => {
          posts++;
          await gate;
          await route.abort('failed');
        });
        const input = page.locator('#chat-input');
        await input.fill('A request whose result is still pending');
        await page.locator('#chat-send').click();
        await expect.poll(() => posts).toBe(1);
        await input.fill('Retain this newer draft');
        const stop = page.locator('#chat-stop');
        await expect(stop).toBeVisible();
        await expect(page.locator('#chat-send')).toBeHidden();
        const size = await stop.boundingBox();
        expect(size!.width).toBeGreaterThanOrEqual(44);
        expect(size!.height).toBeGreaterThanOrEqual(44);
        await stop.focus();
        await expectZoomControl(stop);
        await page.screenshot({
          path: info.outputPath('touch-pending-composer.png'),
        });
        await stop.click();
        await expect(stop).toBeHidden();
        release();
        await expect(input).toHaveValue('Retain this newer draft');
        expect(posts).toBe(1);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
      });
});

for (const width of [320, 1600])
  test(`a first assistant reveal opens the latest result and a reopen retains reading at${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page, true);
    const last = page
      .locator('.chat-markdown p')
      .filter({ hasText: 'Reading paragraph 44.' });
    await expect.poll(()=>page.locator('#chat-messages').evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThan(3);
    await expect(last).toBeInViewport();
    const reading = page
      .locator('.chat-markdown p')
      .filter({ hasText: 'Reading paragraph 20.' });
    await reading.scrollIntoViewIfNeeded();
    await reading.click();
    const transcript = page.locator('#chat-messages');
    const before = await transcript.evaluate((el) => el.scrollTop);
    await reading.hover();
    await page.mouse.wheel(0, -40);
    await expect
      .poll(() => transcript.evaluate((el) => el.scrollTop))
      .toBeLessThan(before - 10);
    const remembered = await transcript.evaluate((el) => el.scrollTop);
    await page.locator('[data-task-assistant-toggle]').click();
    await expect(transcript).toBeHidden();
    await page.locator('[data-task-assistant-toggle]').click();
    await expect(transcript).toBeVisible();
    await expect
      .poll(() =>
        transcript.evaluate(
          (el, offset) => Math.abs(el.scrollTop - offset),
          remembered,
        ),
      )
      .toBeLessThan(3);
  });

test('closing history on reflow honors a newer composer focus and keeps its draft', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 }); await fixture(page);
  await page.locator('#chat-input').fill('Keep this newer focused draft');
  await page.locator('#chat-history-toggle').click();
  await page.setViewportSize({ width: 390, height: 844 }); await page.locator('#chat-history-toggle').click();
  await page.locator('#chat-history-search').focus();
  await page.setViewportSize({ width: 1024, height: 900 }); await page.locator('#chat-input').focus();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator('#chat-input')).toBeFocused(); await expect(page.locator('#chat-input')).toHaveValue('Keep this newer focused draft');
});
