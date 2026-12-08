export type Theme = "light" | "dark";
export type ThemeMode = Theme | "system";

export interface ThemeOptions {
  storageKey?: string;
  legacyStorageKeys?: string[];
  darkClass?: string;
  root?: HTMLElement;
  defaultMode?: ThemeMode;
}

export const DEFAULT_THEME_STORAGE_KEY = "tl-theme";
export const DEFAULT_DARK_CLASS = "dark";

export interface ThemeController {
  getTheme(): Theme;
  setTheme(theme: Theme): void;
  toggleTheme(): void;
  init(): Theme;
  destroy(): void;
  subscribe(listener: (theme: Theme) => void): () => void;
}

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

function systemPrefersDark(): boolean {
  if (!hasWindow() || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function storageKeys(options: ThemeOptions): string[] {
  return [
    options.storageKey ?? DEFAULT_THEME_STORAGE_KEY,
    ...(options.legacyStorageKeys ?? []),
  ];
}

function readStored(options: ThemeOptions): Theme | null {
  if (typeof localStorage === "undefined") return null;
  try {
    for (const key of storageKeys(options)) {
      const value = localStorage.getItem(key);
      if (value === "light" || value === "dark") return value;
    }
  } catch {
    // Storage can be blocked; fall back to the system preference.
  }
  return null;
}

function writeStored(options: ThemeOptions, theme: Theme): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      options.storageKey ?? DEFAULT_THEME_STORAGE_KEY,
      theme,
    );
  } catch {
    // Keep the choice for this session when storage is unavailable.
  }
}

/** Resolves a theme with the app-wide priority:
 *  explicit storage -> legacy storage -> system -> default mode. */
export function resolveTheme(
  stored: string | null,
  systemDark: boolean,
  defaultMode: ThemeMode = "system",
): Theme {
  if (stored === "light" || stored === "dark") return stored;
  if (defaultMode === "light" || defaultMode === "dark") return defaultMode;
  return systemDark ? "dark" : "light";
}

/** Applies the theme by toggling the configured class on the root element. */
export function applyTheme(theme: Theme, options: ThemeOptions = {}): void {
  const root =
    options.root ??
    (typeof document !== "undefined" ? document.documentElement : null);
  if (!root) return;
  root.classList.toggle(
    options.darkClass ?? DEFAULT_DARK_CLASS,
    theme === "dark",
  );
}

/** Creates an isolated theme controller. The Vue adapter wraps a singleton. */
export function createThemeController(
  options: ThemeOptions = {},
): ThemeController {
  let current: Theme = resolveTheme(
    readStored(options),
    systemPrefersDark(),
    options.defaultMode,
  );
  const listeners = new Set<(theme: Theme) => void>();
  let media: MediaQueryList | null = null;
  let onSystemChange: ((event: MediaQueryListEvent) => void) | null = null;

  const notify = (): void => {
    for (const listener of listeners) listener(current);
  };

  const init = (): Theme => {
    current = resolveTheme(
      readStored(options),
      systemPrefersDark(),
      options.defaultMode,
    );
    applyTheme(current, options);

    if (
      media === null &&
      hasWindow() &&
      typeof window.matchMedia === "function"
    ) {
      media = window.matchMedia("(prefers-color-scheme: dark)");
      onSystemChange = (event) => {
        // A stored choice always wins over later OS changes.
        if (readStored(options) !== null) return;
        current = event.matches ? "dark" : "light";
        applyTheme(current, options);
        notify();
      };
      media.addEventListener?.("change", onSystemChange);
    }

    notify();
    return current;
  };

  const setTheme = (theme: Theme): void => {
    current = theme;
    applyTheme(current, options);
    writeStored(options, theme);
    notify();
  };

  const toggleTheme = (): void => {
    setTheme(current === "dark" ? "light" : "dark");
  };

  const destroy = (): void => {
    if (media !== null && onSystemChange !== null) {
      media.removeEventListener?.("change", onSystemChange);
    }
    media = null;
    onSystemChange = null;
    listeners.clear();
  };

  return {
    getTheme: () => current,
    setTheme,
    toggleTheme,
    init,
    destroy,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
