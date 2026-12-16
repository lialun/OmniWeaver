import AxeBuilder from '@axe-core/playwright';
import { writeFile } from 'node:fs/promises';
import { expect, type Page, type TestInfo } from '@playwright/test';
import { inspectIconContrast } from './icon-contrast';

async function settleTheme(page: Page, theme: string) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
    .toBe(theme);
  // Leave perpetual progress indicators active while finite theme changes settle.
  await page.evaluate(async () => {
    await Promise.race([
      Promise.all(
        document
          .getAnimations()
          .filter(
            (animation) =>
              animation.playState === 'running' &&
              animation.effect?.getTiming().iterations !== Infinity,
          )
          .map((animation) => animation.finished.catch(() => undefined)),
      ),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
  });
}

export async function auditAcrossThemes(
  page: Page,
  info: TestInfo,
  state: string,
) {
  const viewport = page.viewportSize();
  const initial = await page.evaluate(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  );
  try {
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await settleTheme(page, theme);
        await assertAccessible(page, info, `${state}-${theme}-${width}`);
      }
    }
  } finally {
    await page.emulateMedia({ colorScheme: initial });
    if (viewport) await page.setViewportSize(viewport);
    await settleTheme(page, initial);
  }
}

/** Automated WCAG checks complement the separate keyboard and reading tests. */
export async function assertAccessible(
  page: Page,
  info: TestInfo,
  state: string,
) {
  // Budget diagnostic work separately; normal UI assertion timeouts stay unchanged.
  info.setTimeout(info.timeout + 2_500);
  await settleTheme(
    page,
    await page.evaluate(() => document.documentElement.dataset.theme ?? 'light'),
  );
  await inspectIconContrast(page, info, state);
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  await info.attach(`accessibility-${state}`, {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  });
  await writeFile(
    info.outputPath(`accessibility-${state}.json`),
    JSON.stringify(result, null, 2),
  );
  expect(
    result.violations.map((issue) => ({
      rule: issue.id,
      impact: issue.impact,
      nodes: issue.nodes.map((node) => ({
        target: node.target,
        reason: node.failureSummary,
      })),
    })),
  ).toEqual([]);
}
