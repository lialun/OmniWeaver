import { expect, test } from '@playwright/test';

const discovery = (intervalSeconds: number) => ({
  operation: 'runDiscovery',
  intervalSeconds,
});
const repair = { operation: 'observeFailure' };
const scenarios = [
  {
    name: 'adding an event trigger requires a separate manual resume',
    before: null,
    after: repair,
    accept: true,
    expect: ['新增自动修复触发', '保持暂停', '手动恢复'],
  },
  {
    name: 'adding a polling job names its cadence without resuming it',
    before: null,
    after: discovery(15),
    expect: ['新增定时调研', '每 15 秒检查一次', '手动恢复'],
  },
  {
    name: 'removing a trigger shows the impact before reviewing customized code',
    before: repair,
    after: null,
    customized: true,
    expect: ['撤下自动修复触发', '停止', '本地定制'],
  },
  {
    name: 'changing the check interval preserves a pause',
    before: discovery(30),
    after: discovery(5),
    paused: true,
    expect: ['定时调研', '30 秒', '5 秒', '保持暂停'],
  },
  {
    name: 'changing the check interval does not enable a disabled app',
    before: discovery(30),
    after: discovery(10),
    disabled: true,
    expect: ['定时调研', '30 秒', '10 秒', '仍为停用'],
  },
  {
    name: 'removing an unchanged chat prompt lists it before normal upgrade',
    before: discovery(30),
    after: discovery(30),
    removal: 'unchanged',
    accept: true,
    expect: ['撤下对话说明', 'chat-research', '更新到 2.0.0'],
  },
  {
    name: 'customized withdrawn prompt requires a migration review before any write',
    before: discovery(30),
    after: discovery(10),
    removal: 'customized',
    accept: true,
    expect: [
      '撤下对话说明',
      'chat-research',
      '本地定制',
      '迁移',
      '重新预览',
      '定时调研',
    ],
  },
  {
    name: 'cancelling a migration review leaves the application and chat alone',
    before: discovery(30),
    after: discovery(30),
    removal: 'customized',
    expect: ['撤下对话说明', 'chat-research', '迁移'],
  },
  {
    name: 'unchanged trigger adds no warning',
    before: discovery(30),
    after: discovery(30),
    expect: [],
  },
];
for (const scenario of scenarios)
  test(scenario.name, async ({ page }) => {
    const id =
      (scenario.before ?? scenario.after)?.operation === 'observeFailure'
        ? 'repair'
        : 'research';
    const writes: unknown[] = [];
    await page.route('**/api/**', (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const json = (value: unknown) => route.fulfill({ json: value });
      if (path === '/api/applications/update' && req.method() === 'GET')
        return json({
          revision: 5,
          review: 'fixture',
          available: true,
          original: { version: '1.0.0', automation: scenario.before },
          incoming: { version: '2.0.0', automation: scenario.after },
          changes: [{ customized: !!scenario.customized }],
          prompts: scenario.removal
            ? [
                {
                  key: 'chat-research.md',
                  name: 'chat-research',
                  removed: true,
                  incoming: null,
                  customized: scenario.removal === 'customized',
                },
                {
                  key: 'research.md',
                  name: 'research',
                  incoming: 'unchanged body',
                  customized: false,
                },
              ]
            : [],
        });
      if (path === '/api/applications/update') writes.push(req.postDataJSON());
      if (path.startsWith('/api/applications')) {
        const current = writes.length ? scenario.after : scenario.before;
        return json({
          revision: 5 + writes.length,
          items: [
            {
              id,
              title: '测试应用',
              englishTitle: 'Fixture',
              state: scenario.disabled ? 'disabled' : 'enabled',
              requires: [],
              views: [],
              installedVersion: writes.length ? '2.0.0' : '1.0.0',
              availableVersion: '2.0.0',
              updateAvailable: !writes.length,
              automation: current && {
                ...current,
                paused: !!scenario.paused || !!writes.length,
              },
            },
          ],
        });
      }
      return json({ items: [], sources: [], language: 'zh' });
    });
    await page.goto('/#applications');
    const panel = page
      .locator('#application-manager .application-row')
      .filter({ hasText: '测试应用' });
    const message = page.waitForEvent('dialog').then(async (dialog) => {
      const message = dialog.message();
      if (scenario.accept) await dialog.accept();
      else await dialog.dismiss();
      return message;
    });
    await panel.getByRole('button', { name: '检查更新' }).click();
    const text = await message;
    for (const part of scenario.expect) expect(text).toContain(part);
    if (!scenario.expect.length) expect(text).toBe('更新到 2.0.0?');
    if (scenario.removal) {
      expect(text).not.toContain('unchanged body');
      if (scenario.removal === 'customized') {
        expect(text).not.toContain('更新到');
        expect(writes).toEqual([]);
        if (scenario.accept) {
          const message = page.locator('#chat-input');
          await expect(message).toHaveValue(/chat-research/);
          await expect(message).toHaveValue(/迁移/);
          await expect(message).toHaveValue(/不要.*清除/);
          await expect(message).toHaveValue(/重新预览/);
        } else await expect(panel).toBeVisible();
      } else {
        await expect.poll(() => writes.length).toBe(1);
        expect(writes).toEqual([
          { id, revision: 5, review: 'fixture', merged: {} },
        ]);
      }
    } else if (scenario.accept) {
      await expect(
        panel.getByRole('button', { name: '恢复自动修复触发' }),
      ).toBeVisible();
      expect(writes).toEqual([
        { id, revision: 5, review: 'fixture', merged: {} },
      ]);
    } else expect(writes).toEqual([]);
  });
