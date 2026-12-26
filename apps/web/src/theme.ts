export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export type ThemeState = {
  mode: ThemeMode;
  resolved: ResolvedTheme;
};

export const THEME_STORAGE_KEY = 'omniweaver.theme';

const LIGHT_THEME_COLOR = '#f8fafc';
const DARK_THEME_COLOR = '#0e131d';

type ThemeListener = (state: ThemeState) => void;

const listeners = new Set<ThemeListener>();
let initialized = false;
let currentMode: ThemeMode = 'system';
let currentResolved: ResolvedTheme = 'light';

function normalizeThemeMode(raw: unknown): ThemeMode {
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'system';
}

function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'light';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function resolveTheme(mode: ThemeMode): ResolvedTheme {
  return mode === 'system' ? getSystemTheme() : mode;
}

function applyToDocument(mode: ThemeMode, resolved: ResolvedTheme): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', resolved);
  root.setAttribute('data-theme-mode', mode);
  root.style.colorScheme = resolved;

  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = resolved === 'dark' ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
  }
}

function notifyListeners(): void {
  const snapshot: ThemeState = { mode: currentMode, resolved: currentResolved };
  for (const fn of listeners) {
    try {
      fn(snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

function readPersistedMode(): ThemeMode {
  try {
    return normalizeThemeMode(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function initTheme(): ThemeState {
  if (!initialized) {
    initialized = true;
    currentMode = readPersistedMode();
    currentResolved = resolveTheme(currentMode);
    applyToDocument(currentMode, currentResolved);

    if (typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      const onMediaChange = () => {
        if (currentMode !== 'system') return;
        const nextResolved = getSystemTheme();
        if (nextResolved !== currentResolved) {
          currentResolved = nextResolved;
          applyToDocument(currentMode, currentResolved);
          notifyListeners();
        }
      };
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', onMediaChange);
      }
    }

    window.addEventListener('storage', (ev) => {
      if (ev.key !== THEME_STORAGE_KEY) return;
      const nextMode = normalizeThemeMode(ev.newValue);
      const nextResolved = resolveTheme(nextMode);
      if (nextMode !== currentMode || nextResolved !== currentResolved) {
        currentMode = nextMode;
        currentResolved = nextResolved;
        applyToDocument(currentMode, currentResolved);
        notifyListeners();
      }
    });
  }
  return { mode: currentMode, resolved: currentResolved };
}

export function getThemeState(): ThemeState {
  if (!initialized) return initTheme();
  return { mode: currentMode, resolved: currentResolved };
}

export function setThemeMode(mode: ThemeMode): ThemeState {
  const nextMode = normalizeThemeMode(mode);
  const nextResolved = resolveTheme(nextMode);
  currentMode = nextMode;
  currentResolved = nextResolved;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, nextMode);
  } catch {
    // ignore storage errors
  }
  applyToDocument(currentMode, currentResolved);
  notifyListeners();
  return { mode: currentMode, resolved: currentResolved };
}

export function cycleThemeMode(): ThemeState {
  const { mode } = getThemeState();
  const next: ThemeMode = mode === 'light' ? 'dark' : mode === 'dark' ? 'system' : 'light';
  return setThemeMode(next);
}

export function subscribeTheme(listener: ThemeListener): () => void {
  if (!initialized) initTheme();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
