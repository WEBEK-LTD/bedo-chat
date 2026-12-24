/**
 * Light, dark or the device's setting (D-48). The choice is a cookie; a short script at the start of every page reads it
 * (THEME_SCRIPT in csp.mjs, app/layout.tsx), so the first paint is right. "system" removes it and the CSS follows
 * prefers-color-scheme.
 */
export type ThemeChoice = 'system' | 'light' | 'dark';
const THEME_COOKIE = 'bedo_theme';

export function currentTheme(): ThemeChoice {
  if (typeof document === 'undefined') return 'system';
  const { theme } = document.documentElement.dataset;
  return theme === 'light' || theme === 'dark' ? theme : 'system';
}

export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  const secure = window.location.protocol === 'https:' ? '; secure' : '';
  if (choice === 'system') {
    delete root.dataset.theme;
    document.cookie = `${THEME_COOKIE}=; path=/; max-age=0; samesite=lax${secure}`;
  } else {
    root.dataset.theme = choice;
    document.cookie = `${THEME_COOKIE}=${choice}; path=/; max-age=31536000; samesite=lax${secure}`;
  }
}
