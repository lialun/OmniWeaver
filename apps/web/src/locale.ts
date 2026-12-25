import en, { type WebLocalePack } from './locales/en';
import zhCN from './locales/zh-CN';

export type { WebLocalePack };

export const LOCALE_STORAGE_KEY = 'omniweaver.locale';

/**
 * Open Web Shell locale pack registry.
 * Adding a new language = add `apps/web/src/locales/<tag>.ts` and append it here.
 */
export const REGISTERED_WEB_LOCALES: readonly WebLocalePack[] = [en, zhCN];

export type LocaleState = {
  locale: string;
  base: string;
  dir: 'ltr' | 'rtl';
};

type LocaleListener = (state: LocaleState) => void;

const listeners = new Set<LocaleListener>();
let initialized = false;
let currentLocale = 'zh-CN';

export function normalizeLocale(raw: unknown, fallback = 'zh-CN'): string {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim().replace(/_/g, '-');
  if (!s) return fallback;
  if (s.toLowerCase() === 'zh') return 'zh-CN';
  return s;
}

export function baseLanguageOf(locale: string): string {
  return normalizeLocale(locale, 'en').split('-')[0]!.toLowerCase();
}

export function dirOfLocale(locale: string): 'ltr' | 'rtl' {
  const b = baseLanguageOf(locale);
  const found = REGISTERED_WEB_LOCALES.find(
    (p) => p.code.toLowerCase() === locale.toLowerCase() || p.base === b,
  );
  if (found) return found.dir;
  return b === 'ar' || b === 'he' || b === 'fa' || b === 'ur' ? 'rtl' : 'ltr';
}

function getLookupOrder(keys: string[], locale: string, defaultLocale?: string): string[] {
  const byLower = new Map<string, string>();
  for (const k of keys) byLower.set(k.replace(/_/g, '-').toLowerCase(), k);
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (lk: string) => {
    const actual = byLower.get(lk);
    if (actual && !seen.has(actual)) {
      seen.add(actual);
      out.push(actual);
    }
  };
  const pushFamily = (tag: string) => {
    const n = tag.trim().replace(/_/g, '-').toLowerCase();
    if (!n) return;
    const b = n.split('-')[0]!;
    push(n);
    if (b !== n) push(b);
    for (const [lk, orig] of byLower.entries()) {
      if ((lk === b || lk.startsWith(`${b}-`)) && !seen.has(orig)) {
        seen.add(orig);
        out.push(orig);
      }
    }
  };
  pushFamily(locale);
  if (defaultLocale) pushFamily(defaultLocale);
  pushFamily('en');
  pushFamily('zh-CN');
  for (const k of keys) {
    if (!seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

function interpolate(tpl: string, params?: Record<string, string | number | boolean>): string {
  if (!params) return tpl;
  return tpl.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (_m, k: string) => {
    const v = params[k];
    return v === undefined || v === null ? '' : String(v);
  });
}

function applyToDocument(locale: string): void {
  const root = document.documentElement;
  root.lang = locale;
  root.dir = dirOfLocale(locale);
}

function notifyListeners(): void {
  const state = getLocaleState();
  for (const fn of listeners) {
    try {
      fn(state);
    } catch {
      // ignore listener errors
    }
  }
}

export function initLocale(): LocaleState {
  if (!initialized) {
    initialized = true;
    try {
      const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
      if (saved) currentLocale = normalizeLocale(saved, 'zh-CN');
      else currentLocale = normalizeLocale(navigator.language || 'zh-CN', 'zh-CN');
    } catch {
      currentLocale = 'zh-CN';
    }
    applyToDocument(currentLocale);
    window.addEventListener('storage', (ev) => {
      if (ev.key !== LOCALE_STORAGE_KEY || !ev.newValue) return;
      const next = normalizeLocale(ev.newValue, currentLocale);
      if (next !== currentLocale) {
        currentLocale = next;
        applyToDocument(currentLocale);
        notifyListeners();
      }
    });
  }
  return getLocaleState();
}

export function getLocaleState(): LocaleState {
  if (!initialized) return initLocale();
  return {
    locale: currentLocale,
    base: baseLanguageOf(currentLocale),
    dir: dirOfLocale(currentLocale),
  };
}

export function setLocale(rawLocale: string): LocaleState {
  if (!initialized) initLocale();
  const next = normalizeLocale(rawLocale, 'en');
  currentLocale = next;
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
  } catch {
    // ignore storage errors
  }
  applyToDocument(next);
  notifyListeners();
  return getLocaleState();
}

export function subscribeLocale(listener: LocaleListener): () => void {
  if (!initialized) initLocale();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function t(key: string, params?: Record<string, string | number | boolean>): string {
  const { locale } = getLocaleState();
  const codes = REGISTERED_WEB_LOCALES.map((p) => p.code);
  const order = getLookupOrder(codes, locale, 'en');
  for (const code of order) {
    const pack = REGISTERED_WEB_LOCALES.find((p) => p.code === code);
    const msg = pack?.messages[key];
    if (typeof msg === 'string' && msg.length > 0) {
      return interpolate(msg, params);
    }
  }
  return interpolate(key, params);
}

export function getBridgeStrings(): Record<string, string> {
  return {
    activePrefix: t('common.activePrefix'),
    saveFailed: t('common.saveFailed'),
    actionFailed: t('common.actionFailed'),
    configItem: t('common.configItem'),
    action: t('common.action'),
  };
}
