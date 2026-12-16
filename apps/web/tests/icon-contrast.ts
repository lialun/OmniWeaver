import { expect, type Page, type TestInfo } from '@playwright/test';
import { writeFile } from 'node:fs/promises';

type IconCheck = {
  name: string;
  ratio?: number;
  foregrounds?: string[];
  background?: number[];
  unresolved?: string;
};

/** A scoped supplement for single-color icon actions that axe cannot measure. */
export async function inspectIconContrast(
  page: Page,
  info: TestInfo,
  state: string,
) {
  const checks = await page
    .locator('button, a[href]')
    .evaluateAll((elements) => {
      const luminance = (rgb: number[]) => {
        const c = rgb.slice(0, 3).map((v) => {
          const n = v / 255;
          return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
        });
        return c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
      };
      const color = (value: string) => {
        if (!/^rgba?\(/.test(value)) return undefined;
        const channels = value.match(/[\d.]+/g)?.map(Number);
        return channels?.length === 3 ? [...channels, 1] : channels;
      };
      return elements.flatMap<IconCheck>((el) => {
        if (
          !el.checkVisibility({ checkOpacity: true }) ||
          el.matches(':disabled, [aria-disabled="true"]') ||
          /[\p{L}\p{N}]/u.test((el as HTMLElement).innerText) ||
          (!el.textContent?.trim() && !el.querySelector('svg'))
        )
          return [];
        const rect = el.getBoundingClientRect();
        const x = rect.x + rect.width / 2,
          y = rect.y + rect.height / 2;
        if (
          !rect.width ||
          !rect.height ||
          x < 0 ||
          x > innerWidth ||
          y < 0 ||
          y > innerHeight ||
          !el.contains(document.elementFromPoint(x, y))
        )
          return [];
        const name =
          el.getAttribute('aria-label') ||
          el.getAttribute('title') ||
          el.textContent?.trim() ||
          (el as HTMLElement).className;
        let background: number[] | undefined;
        for (
          let owner: Element | null = el;
          owner;
          owner = owner.parentElement
        ) {
          const style = getComputedStyle(owner);
          if (style.opacity !== '1')
            return [
              {
                name,
                unresolved: 'Layer opacity needs visual review',
              },
            ];
          if (background) continue;
          if (style.backgroundImage !== 'none')
            return [
              { name, unresolved: 'Background image needs visual review' },
            ];
          const rgba = color(style.backgroundColor);
          if (!rgba || (rgba[3] !== 0 && rgba[3] !== 1))
            return [
              { name, unresolved: 'Non-solid background needs visual review' },
            ];
          if (rgba[3] === 1) {
            background = rgba;
          }
        }
        const graphics = [
          ...el.querySelectorAll(
            'svg :is(path, circle, line, rect, polyline, polygon, ellipse)',
          ),
        ];
        const foregrounds = graphics.length
          ? graphics.flatMap((graphic) => {
              const s = getComputedStyle(graphic);
              if (
                s.opacity !== '1' ||
                s.fillOpacity !== '1' ||
                s.strokeOpacity !== '1'
              )
                return ['unresolved'];
              return [s.fill, s.stroke].filter((c) => c !== 'none');
            })
          : [getComputedStyle(el).color];
        const values = [...new Set(foregrounds)].map(color);
        if (
          !background ||
          !values.length ||
          values.some((v) => !v || v[3] !== 1)
        )
          return [
            {
              name,
              unresolved: 'Non-solid or unmeasured icon needs visual review',
            },
          ];
        const bg = luminance(background);
        const ratio = Math.min(
          ...values.map((v) => {
            const fg = luminance(v!);
            return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
          }),
        );
        return [{ name, ratio, foregrounds, background }];
      });
    });
  await writeFile(
    info.outputPath(`icon-contrast-${state}.json`),
    JSON.stringify(checks, null, 2),
  );
  expect(
    checks.filter((check) => check.ratio !== undefined && check.ratio < 3),
  ).toEqual([]);
}
