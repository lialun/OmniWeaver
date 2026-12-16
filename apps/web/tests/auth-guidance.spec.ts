import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';

const at = '2026-12-04T00:00:00Z';
const methods = [
  { id: 'personal-access', label: '个人访问令牌', description: '从官方控制台创建令牌；下一步提供入口和权限说明。' },
  { id: 'phone-confirmation', label: '手机扫码确认', description: '使用手机应用扫描本页二维码并确认。' },
  { id: 'device-approval', label: '设备授权', description: '复制用户代码，在官方授权页确认。' },
].map(method => ({ ...method, available: true, verification: 'optional', requiredCapabilities: [] }));

async function fixture(page: Page, copyable = true) {
  const state = { starts: [] as string[], cancels: [] as string[], saves: [] as string[], failCancel: false, completed: false, cancelCompleted: false, cancelGate: undefined as Promise<void> | undefined };
  let current: ReturnType<typeof session>;
  function session(method: string, index: number) {
    return {
      sessionId: 'guidance-' + index, connectionId: 'archive-account', driverKey: 'archive', method,
      status: 'waiting_user', createdAt: at, pollAfterMs: 200,
      interaction: {
        id: 'step-' + index, title: methods.find(m => m.id === method)!.label,
        blocks: method === 'personal-access' ? [
          { type: 'text', text: '1. 打开官方控制台并登录。\n2. 选择采集所需的最小权限，创建令牌。\n3. 复制完整值，回到这里填写。' },
          { type: 'link', purpose: 'help', href: 'https://accounts.example.test/tokens', label: '在官方控制台创建令牌' },
        ] : method === 'device-approval' ? [
          { type: 'text', text: '复制用户代码，再前往官方授权页面确认。' },
          { type: 'code', label: '用户代码', text: 'ABCD-1234', copyable },
          { type: 'link', purpose: 'authorize', href: 'https://accounts.example.test/device', label: '前往官方授权页面' },
        ] : [
          { type: 'text', text: '请用手机应用扫描本页二维码并在手机确认。' },
          { type: 'image', image: { assetId: 'a'.repeat(64), mimeType: 'image/png' }, alt: '档案站登录二维码' },
        ],
        fields: method === 'personal-access' ? [{ name: 'access', label: '访问令牌', help: '只粘贴令牌值，不包含 Bearer 或引号。', control: 'password', sensitive: true, required: true }] : [],
        actions: method === 'personal-access' ? [{ id: 'save', label: '保存并检查', submitFields: ['access'] }] : [],
      },
    };
  }
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    let json: unknown = { items: [] };
    if ((path === '/api/overview' || path === '/api/sources/catalog')) json = { sources: [], serverTime: at };
    if (path === '/api/settings') json = { language: 'zh' };
    if (path === '/api/auth/sites') json = { items: [{
      key: 'archive', name: '档案站', methods, defaultMethod: methods[0].id, canLogin: true,
      accounts: [{ id: 'archive-account', driverKey: 'archive', label: '我的档案账号', configured: true, verification: 'verified', identity: 'identified', methods, sourceIds: [], sourceNames: [], credentials: [], createdAt: at }],
    }] };
    if (path === '/api/auth/connections/archive-account/login') {
      const method = request.postDataJSON().method;
      state.starts.push(method); current = session(method, state.starts.length); json = current;
    }
    if (path.startsWith('/api/auth/sessions/')) {
      if (request.method() === 'DELETE') {
        state.cancels.push(path);
        await state.cancelGate;
        if (state.failCancel) return route.fulfill({ status: 503, json: { message: '上一步暂时无法取消，请重试。' } });
        json = { ...current, status: state.cancelCompleted ? 'succeeded' : 'cancelled', result: { connectionId: 'archive-account' } };
      } else if (request.method() === 'POST') {
        state.saves.push(path); json = current;
      } else json = state.completed ? { ...current, status: 'succeeded', result: { connectionId: 'archive-account' } } : current;
    }
    if (path.startsWith('/api/assets/')) return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="black"/></svg>' });
    await route.fulfill({ json });
  });
  await page.goto('/#settings/auth');
  await page.locator('[data-auth-login="archive-account"]').click();
  await page.locator('#login-method-dialog').getByRole('button', { name: '继续', exact: true }).click();
  await expect(page.locator('#login-dialog')).toBeVisible();
  await expect(page.getByLabel('访问令牌', { exact: true })).toBeVisible();
  return state;
}

for (const width of [390, 1280]) {
  test(`driver guidance is readable before credential input and method changes preserve an undecided draft at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const state = await fixture(page);
    const login = page.locator('#login-dialog');
    await expect(login.locator('#login-title')).toBeFocused();
    await expect(login.getByText('个人访问令牌', { exact: true })).toHaveCount(1);
    await expect(login.getByRole('link', { name: '在官方控制台创建令牌' })).toHaveAttribute('href', 'https://accounts.example.test/tokens');
    const input = login.getByLabel('访问令牌', { exact: true });
    await expect(input).toHaveAttribute('type', 'password');
    await expect(input).toHaveAttribute('aria-describedby', 'login-help-0');
    await expect(login.locator('#login-help-0')).toContainText('不包含 Bearer');
    await expect(login.locator('.login-recovery')).not.toHaveAttribute('open');
    await page.screenshot({ path: info.outputPath(`credential-guidance-${width}.png`) });
    if (width === 390) await auditAcrossThemes(page, info, 'credential-guidance');
    await input.fill('fixture-unsent-value');
    await login.getByRole('button', { name: '更换登录方式' }).click();
    const picker = page.locator('#login-method-dialog');
    await expect(picker.getByLabel('个人访问令牌', { exact: false })).toBeChecked();
    await page.screenshot({ path: info.outputPath(`method-choice-${width}.png`) });
    await picker.getByRole('button', { name: '取消', exact: true }).click();
    await expect(input).toHaveValue('fixture-unsent-value');
    expect(state.cancels).toHaveLength(0);
    await login.getByRole('button', { name: '更换登录方式' }).click();
    await picker.getByRole('button', { name: '继续', exact: true }).click();
    expect(state.starts).toHaveLength(1);
    await expect(input).toHaveValue('fixture-unsent-value');
    expect(state.saves).toEqual([]);
  });
}

test('switching methods waits for cancellation, exposes generic device blocks and copies only the public code', async ({ page }) => {
  const state = await fixture(page);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { document.documentElement.dataset.testCopied = text; } } }));
  let release!: () => void;
  state.cancelGate = new Promise<void>(resolve => release = resolve);
  await page.getByRole('button', { name: '更换登录方式' }).click();
  await page.locator('#login-method-dialog').getByLabel('设备授权', { exact: false }).check();
  await page.locator('#login-method-dialog').getByRole('button', { name: '继续', exact: true }).click();
  await expect.poll(() => state.cancels.length).toBe(1);
  expect(state.starts).toHaveLength(1);
  release();
  await expect(page.locator('#login-dialog #login-title')).toHaveText('设备授权');
  await expect(page.locator('#login-dialog [data-login-field]')).toHaveCount(0);
  await page.getByRole('button', { name: '复制代码 · 用户代码', exact: true }).click();
  expect(await page.locator('html').getAttribute('data-test-copied')).toBe('ABCD-1234');
  await expect(page.locator('[data-login-copy-note]')).toHaveText('已复制');
  await expect(page.getByRole('link', { name: '前往官方授权页面' })).toBeVisible();
  expect(state.starts).toEqual(['personal-access', 'device-approval']);
  expect(state.saves).toEqual([]);
});

test('failed cancellation keeps the current credential form and does not start another method', async ({ page }) => {
  const state = await fixture(page);
  state.failCancel = true;
  await page.getByLabel('访问令牌', { exact: true }).fill('fixture-retained-value');
  await page.getByRole('button', { name: '更换登录方式' }).click();
  await page.locator('#login-method-dialog').getByLabel('手机扫码确认', { exact: false }).check();
  await page.locator('#login-method-dialog').getByRole('button', { name: '继续', exact: true }).click();
  await expect(page.locator('#login-error')).toContainText('上一步暂时无法取消');
  await expect(page.getByLabel('访问令牌', { exact: true })).toHaveValue('fixture-retained-value');
  expect(state.starts).toEqual(['personal-access']);
});

test('QR and device flows fit a narrow short screen and failed copying leaves the public code selected', async ({ page }, info) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
  await fixture(page);
  await page.getByRole('button', { name: '更换登录方式' }).click();
  await page.locator('#login-method-dialog').getByLabel('手机扫码确认', { exact: false }).check();
  await page.locator('#login-method-dialog').getByRole('button', { name: '继续', exact: true }).click();
  const dialog = page.locator('#login-dialog');
  await expect(dialog.getByRole('img', { name: '档案站登录二维码' })).toBeVisible();
  await expect(dialog.locator('[data-login-field]')).toHaveCount(0);
  await expect(dialog.locator('[data-login-copy]')).toHaveCount(0);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: info.outputPath('qr-dark-320.png') });
  await page.getByRole('button', { name: '更换登录方式' }).click();
  await page.locator('#login-method-dialog').getByLabel('设备授权', { exact: false }).check();
  await page.locator('#login-method-dialog').getByRole('button', { name: '继续', exact: true }).click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw Error('unavailable'); } } });
    document.execCommand = () => false;
  });
  await dialog.getByRole('button', { name: '复制代码 · 用户代码' }).click();
  await expect(dialog.locator('[data-login-copy-note]')).toContainText('手动复制');
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('ABCD-1234');
  await dialog.locator('#close-login').click();
  await expect(dialog).not.toBeVisible();
});

test('noncopyable code has no copy action and background completion dismisses an open method picker', async ({ page }) => {
  const state = await fixture(page, false);
  await page.getByRole('button', { name: '更换登录方式' }).click();
  await page.locator('#login-method-dialog').getByLabel('设备授权', { exact: false }).check();
  await page.locator('#login-method-dialog').getByRole('button', { name: '继续', exact: true }).click();
  await expect(page.locator('#login-dialog code')).toHaveText('ABCD-1234');
  await expect(page.locator('#login-dialog [data-login-copy]')).toHaveCount(0);
  await page.getByRole('button', { name: '更换登录方式' }).click();
  state.completed = true;
  await expect(page.locator('#login-dialog')).not.toBeVisible();
  await expect(page.locator('#login-method-dialog')).not.toBeVisible();
  expect(state.starts).toEqual(['personal-access', 'device-approval']);
});

test('completion during cancellation wins over starting a different login method', async ({ page }) => {
  const state = await fixture(page);
  state.cancelCompleted = true;
  await page.getByRole('button', { name: '更换登录方式' }).click();
  await page.locator('#login-method-dialog').getByLabel('设备授权', { exact: false }).check();
  await page.locator('#login-method-dialog').getByRole('button', { name: '继续', exact: true }).click();
  await expect(page.locator('#login-dialog')).not.toBeVisible();
  await expect(page.locator('#login-method-dialog')).not.toBeVisible();
  expect(state.starts).toEqual(['personal-access']);
  expect(state.cancels).toHaveLength(1);
});
