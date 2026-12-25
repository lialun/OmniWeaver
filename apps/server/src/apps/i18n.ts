export type LocaleDirection = 'ltr' | 'rtl';

export interface PlatformLocaleMeta {
  code: string;
  base: string;
  nativeName: string;
  englishName: string;
  dir: LocaleDirection;
}

export type LocalizedText = string | Record<string, string>;

export type LocaleMessages = Record<string, string>;
export type LocaleBundles = Record<string, LocaleMessages>;

/**
 * Open platform locale registry.
 * To add a new platform language (e.g. ja, ko, es, fr, de, ar), append one entry here
 * and add its matching web locale pack under apps/web/src/locales/.
 */
export const PLATFORM_LOCALES: readonly PlatformLocaleMeta[] = [
  {
    code: 'en',
    base: 'en',
    nativeName: 'English',
    englishName: 'English',
    dir: 'ltr',
  },
  {
    code: 'zh-CN',
    base: 'zh',
    nativeName: '简体中文',
    englishName: 'Chinese (Simplified)',
    dir: 'ltr',
  },
];

export const BCP47_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

export function isValidBcp47(tag: unknown): tag is string {
  return typeof tag === 'string' && BCP47_RE.test(tag.trim());
}

/**
 * Canonicalizes a BCP-47 tag (e.g. "zh_cn" -> "zh-CN", "zh" -> "zh-CN", "EN-us" -> "en-US").
 */
export function normalizeLocaleTag(raw: unknown, fallback = 'zh-CN'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().replace(/_/g, '-');
  if (!cleaned || !BCP47_RE.test(cleaned)) return fallback;
  let canonical = cleaned;
  try {
    const out = Intl.getCanonicalLocales(cleaned);
    if (out[0]) canonical = out[0];
  } catch {
    return fallback;
  }
  // Map bare 'zh' to our canonical Simplified Chinese tag while preserving explicit variants like 'zh-TW' / 'zh-HK'
  if (canonical.toLowerCase() === 'zh') return 'zh-CN';
  return canonical;
}

export function baseLanguageOf(locale: string): string {
  const norm = normalizeLocaleTag(locale, 'en');
  return norm.split('-')[0]!.toLowerCase();
}

export function localeDirectionOf(locale: string): LocaleDirection {
  const base = baseLanguageOf(locale);
  const found = PLATFORM_LOCALES.find((l) => l.code.toLowerCase() === locale.toLowerCase() || l.base === base);
  if (found) return found.dir;
  // Standard RTL base languages
  return base === 'ar' || base === 'he' || base === 'fa' || base === 'ur' ? 'rtl' : 'ltr';
}

function buildLookupOrder(
  recordKeys: string[],
  locale: string,
  defaultLocale?: string,
): string[] {
  const byLower = new Map<string, string>();
  for (const k of recordKeys) {
    byLower.set(k.replace(/_/g, '-').toLowerCase(), k);
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  const pushIfPresent = (lowerKey: string) => {
    const actual = byLower.get(lowerKey);
    if (actual && !seen.has(actual)) {
      seen.add(actual);
      ordered.push(actual);
    }
  };
  const pushFamily = (tag: string) => {
    const norm = tag.trim().replace(/_/g, '-').toLowerCase();
    if (!norm) return;
    const base = norm.split('-')[0]!;
    // 1. Exact canonical match
    pushIfPresent(norm);
    // 2. Base language match (e.g. zh-CN -> zh)
    if (base !== norm) pushIfPresent(base);
    // 3. Same-base regional sibling (e.g. zh -> zh-CN)
    for (const [lk, orig] of byLower.entries()) {
      if ((lk.startsWith(`${base}-`) || lk === base) && !seen.has(orig)) {
        seen.add(orig);
        ordered.push(orig);
      }
    }
  };

  pushFamily(locale);
  if (defaultLocale) pushFamily(defaultLocale);
  pushFamily('en');
  pushFamily('zh-CN');
  // Final guarantee: any remaining key in declaration order
  for (const k of recordKeys) {
    if (!seen.has(k)) {
      seen.add(k);
      ordered.push(k);
    }
  }
  return ordered;
}

/**
 * Deterministic 8-step non-empty fallback resolver for LocalizedText:
 * 1. Plain string
 * 2. Exact locale match
 * 3. Base language match (e.g. zh-CN -> zh)
 * 4. Same-base regional sibling (e.g. zh -> zh-CN)
 * 5. App's defaultLocale (exact -> base -> sibling)
 * 6. 'en' (exact -> base -> sibling)
 * 7. 'zh-CN' / 'zh' (exact -> base -> sibling)
 * 8. First non-empty string value -> else fallback
 */
export function resolveLocalizedText(
  val: LocalizedText | undefined | null,
  locale: string,
  options?: { defaultLocale?: string; fallback?: string },
): string {
  const fallback = options?.fallback ?? '';
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed || fallback;
  }
  const keys = Object.keys(val);
  if (!keys.length) return fallback;
  const order = buildLookupOrder(keys, locale, options?.defaultLocale);
  for (const k of order) {
    const v = val[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return fallback;
}

export function interpolate(
  template: string,
  params?: Record<string, string | number | boolean | null | undefined>,
): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (_m, name: string) => {
    const v = params[name];
    return v === undefined || v === null ? '' : String(v);
  });
}

export function createTranslator(
  bundles: LocaleBundles,
  locale: string,
  defaultLocale?: string,
): (key: string, params?: Record<string, string | number | boolean>) => string {
  const bundleKeys = Object.keys(bundles);
  const order = buildLookupOrder(bundleKeys, locale, defaultLocale);
  return (key: string, params?: Record<string, string | number | boolean>): string => {
    for (const bk of order) {
      const msg = bundles[bk]?.[key];
      if (typeof msg === 'string' && msg.length > 0) {
        return interpolate(msg, params);
      }
    }
    return interpolate(key, params);
  };
}

/**
 * Extracts and parses locale JSON bundles from an app's files map.
 * Supports both auto-discovered `locales/<bcp47>.json` and explicit `manifest.locales` mappings.
 */
export function loadAppLocaleBundles(
  files: Record<string, string>,
  manifestLocales?: Record<string, string>,
): LocaleBundles {
  const bundles: LocaleBundles = {};
  const ingestFile = (tag: string, filePath: string) => {
    const raw = files[filePath];
    if (typeof raw !== 'string') return;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const flat: LocaleMessages = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string') flat[k] = v;
        }
        bundles[tag.trim().replace(/_/g, '-')] = flat;
      }
    } catch {
      // Syntax errors are surfaced by validateCandidate during app_check / save
    }
  };

  for (const filePath of Object.keys(files)) {
    const m = /^locales\/([a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*)\.json$/.exec(filePath);
    if (m) ingestFile(m[1]!, filePath);
  }
  if (manifestLocales) {
    for (const [tag, filePath] of Object.entries(manifestLocales)) {
      ingestFile(tag, filePath);
    }
  }
  return bundles;
}

export function buildAppLocaleBootScript(defaultLocale: string, bundles: LocaleBundles): string {
  const payload = JSON.stringify({ defaultLocale, messages: bundles })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `<script>window.__OMNI_APP_LOCALES__=${payload};</script>`;
}

export function formatLocaleDisplayName(locale: string): string {
  const norm = normalizeLocaleTag(locale, 'en');
  const meta = PLATFORM_LOCALES.find((l) => l.code.toLowerCase() === norm.toLowerCase() || l.base === baseLanguageOf(norm));
  if (meta) return meta.englishName;
  try {
    const dn = new Intl.DisplayNames(['en'], { type: 'language' });
    return dn.of(norm) || norm;
  } catch {
    return norm;
  }
}
