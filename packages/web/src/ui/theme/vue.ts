import { computed, readonly, ref } from "vue";

import {
  createThemeController,
  type Theme,
  type ThemeController,
  type ThemeOptions,
} from "./core";

// Keep the app-facing entry point compatible with the original local
// composable, which exported resolveTheme/applyTheme alongside useTheme.
export * from "./core";

let options: ThemeOptions = {};
let controller: ThemeController | null = null;
let unsubscribe: (() => void) | null = null;
let initialized = false;
const currentTheme = ref<Theme>("light");

function ensureController(): ThemeController {
  if (controller !== null) return controller;
  controller = createThemeController(options);
  unsubscribe = controller.subscribe((theme) => {
    currentTheme.value = theme;
  });
  return controller;
}

/** Overrides storage keys / default mode. Call before `initTheme()`. */
export function configureTheme(next: ThemeOptions): void {
  options = { ...options, ...next };
  if (controller !== null) {
    unsubscribe?.();
    controller.destroy();
    controller = null;
    unsubscribe = null;
    initialized = false;
  }
}

/** Initializes the singleton controller and returns the resolved theme. */
export function initTheme(): Theme {
  const theme = ensureController().init();
  currentTheme.value = theme;
  initialized = true;
  return theme;
}

export function setTheme(theme: Theme): void {
  ensureController().setTheme(theme);
  currentTheme.value = theme;
}

export function toggleTheme(): void {
  const active = ensureController();
  active.toggleTheme();
  currentTheme.value = active.getTheme();
}

export function useTheme() {
  if (!initialized) initTheme();
  return {
    theme: readonly(currentTheme),
    isDark: computed(() => currentTheme.value === "dark"),
    setTheme,
    toggleTheme,
  };
}

/** Test-only reset: tears down the singleton without touching the DOM. */
export function resetThemeForTests(): void {
  unsubscribe?.();
  controller?.destroy();
  controller = null;
  unsubscribe = null;
  initialized = false;
  currentTheme.value = "light";
  options = {};
}
