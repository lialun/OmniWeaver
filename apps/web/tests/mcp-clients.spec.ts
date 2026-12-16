import { test, expect } from '@playwright/test';
import { assertAccessible } from './accessibility-check';

for (const language of ['zh', 'en']) {
  test(
    language +
      ' owner can pair and revoke an external client without an internal model',
    async ({ page }, info) => {
      const id = '11111111-1111-4111-8111-111111111111';
      const credential = 'synthetic-only-client-token';
      let created = false,
        revoked = false,
        codes = 0;
      const calls: string[] = [];
      await page.addInitScript((lang) => {
        localStorage.setItem('ui_language', lang);
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (value: string) => {
              (window as Window & { testCopy?: string }).testCopy = value;
            },
          },
        });
      }, language);
      await page.setViewportSize({
        width: language === 'zh' ? 320 : 1320,
        height: 900,
      });
      await page.route('**/api/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        const reply = (json: unknown) => route.fulfill({ json });
        if (path === '/api/settings') return reply({ language });
        if (path === '/api/settings/llm')
          return reply({
            llm: { enabled: false, profiles: [], activeProfileId: null },
          });
        if (path.startsWith('/api/mcp/')) {
          calls.push(path);
          expect(request.headers()['x-omniweaver-ui']).toBe('1');
          if (path.endsWith('/pair-codes')) {
            codes++;
            return reply({ code: '12345678' });
          }
          if (path.endsWith('/pair')) {
            expect(request.postDataJSON()).toEqual({
              code: '12345678',
              clientName: 'Laptop',
            });
            created = true;
            return reply({ clientId: id, token: credential });
          }
          if (path.endsWith('/' + id) && request.method() === 'DELETE') {
            revoked = true;
            return reply({ revoked: true });
          }
          return reply({
            items: created
              ? [
                  {
                    id,
                    name: 'Laptop',
                    lastUsedAt: null,
                    revokedAt: revoked ? new Date().toISOString() : null,
                  },
                ]
              : [],
          });
        }
        return reply({
          items: [],
          sources: [],
          serverTime: new Date().toISOString(),
        });
      });
      await page.goto('/#settings/llm');
      const root = page.locator('#mcp-clients');
      await expect(root).toBeVisible();
      expect(calls).toEqual([]);
      await root.locator('summary').click();
      await root.locator('input#mcp-client-label').fill('Laptop');
      await assertAccessible(page, info, 'external-client-' + language);
      page.once('dialog', (d) => d.dismiss());
      await root.locator('button[type="submit"]').click();
      expect(codes).toBe(0);
      page.once('dialog', (d) => d.accept());
      await root.locator('button[type="submit"]').click();
      await expect(root.locator('dialog')).toBeVisible();
      await expect(root.locator('dialog input')).toHaveValue(credential);
      await root.locator('[data-copy]').click();
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as Window & { testCopy?: string }).testCopy,
          ),
        )
        .toBe(credential);
      await root.locator('[data-done]').click();
      await expect(root.locator('dialog input')).toHaveValue('');
      expect(
        await page.evaluate(() =>
          JSON.stringify([localStorage, sessionStorage]),
        ),
      ).not.toContain(credential);
      await expect(root.locator('[data-list]')).toContainText('Laptop');
      page.once('dialog', (d) => d.accept());
      await root.locator('[data-list] button').click();
      await expect(root.locator('[data-list] button')).toHaveCount(0);
      expect(revoked).toBe(true);
      expect(codes).toBe(1);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    },
  );
}
