import { defineComponent, h } from "vue";
import { createRouter, createWebHistory } from "vue-router";
import type { RouteLocationNormalized, RouteLocationRaw } from "vue-router";
import { useI18n } from "vue-i18n";
import { useAuthStore } from "./stores/auth";

/** Paths that never require a session. */
const PUBLIC_PATHS = new Set(["/", "/login", "/setup"]);

const HomeView = defineComponent({
  name: "HomeView",
  setup() {
    const { t } = useI18n();
    return () =>
      h("main", { style: { maxWidth: "720px", margin: "0 auto", padding: "48px 24px" } }, [
        h("h1", { style: { margin: "0 0 8px" } }, t("page.home.title")),
        h("p", { style: { margin: "0 0 4px" } }, t("page.home.description")),
        h(
          "p",
          { style: { margin: "0", color: "var(--fg-muted)" } },
          t("page.home.placeholder"),
        ),
      ]);
  },
});

/**
 * Extend this list in later tasks: setup/login pages and the authenticated
 * app shell add their own route records here.
 */
export const routes = [
  {
    path: "/",
    name: "home",
    component: HomeView,
  },
];

/**
 * Resolve the current session once, then keep unauthenticated users out of
 * non-public routes. Setup wins over login when no account exists yet.
 */
export async function requireAuthGuard(
  to: RouteLocationNormalized,
): Promise<true | RouteLocationRaw> {
  const auth = useAuthStore();

  if (!auth.isAuthenticated) {
    try {
      await auth.fetchMe();
    } catch {
      // An unreachable API behaves like an anonymous session; public routes
      // still render and protected routes fall through to setup/login.
    }
  }

  if (PUBLIC_PATHS.has(to.path) || auth.isAuthenticated) {
    return true;
  }

  if (await auth.needsSetup().catch(() => false)) {
    return { path: "/setup", replace: true };
  }

  return {
    path: "/login",
    query: { redirect: to.fullPath },
    replace: true,
  };
}

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes,
});

router.beforeEach(requireAuthGuard);

export default router;
