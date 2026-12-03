import './theme.css';

type Theme = 'light' | 'dark';
const storageKey = 'ui_theme';
const systemTheme = matchMedia('(prefers-color-scheme: dark)');

function readPreference(): Theme | null {
  try {
    const value = localStorage.getItem(storageKey);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

let preference = readPreference();

export function activeTheme(): Theme {
  return preference ?? (systemTheme.matches ? 'dark' : 'light');
}

function applyTheme() {
  const theme = activeTheme();
  document.documentElement.dataset.theme = theme;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', theme === 'dark' ? '#101a22' : '#f8fafb');
  document.dispatchEvent(new Event('themechange'));
}

export function setTheme(theme: Theme) {
  preference = theme;
  try {
    localStorage.setItem(storageKey, theme);
  } catch {
    // The selection still applies when browser storage is unavailable.
  }
  applyTheme();
}

systemTheme.addEventListener('change', () => {
  if (!preference) applyTheme();
});
window.addEventListener('storage', (event) => {
  if (event.key === storageKey || event.key === null) {
    preference = readPreference();
    applyTheme();
  }
});
applyTheme();
