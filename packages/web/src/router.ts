import { defineComponent, h } from "vue";
import { createRouter, createWebHistory } from "vue-router";
import type {
  RouteLocationNormalized,
  RouteLocationRaw,
  RouteRecordRaw,
} from "vue-router";
import { useI18n } from "vue-i18n";
import AppLayout from "./layouts/AppLayout.vue";
import ForbiddenPage from "./pages/ForbiddenPage.vue";
import LoginPage from "./pages/LoginPage.vue";
import SetupPage from "./pages/SetupPage.vue";
import { useAuthStore } from "./stores/auth";

/** Paths that never require a session. */
const PUBLIC_PATHS = new Set(["/", "/login", "/setup", "/403"]);

const HomeView = defineComponent({
  name: "HomeView",
  setup() {
    const { t } = useI18n();
    return () =>
      h(
        "section",
        { style: { maxWidth: "720px", margin: "0 auto" } },
        [
          h("h1", { style: { margin: "0 0 8px" } }, t("page.home.title")),
          h("p", { style: { margin: "0 0 4px" } }, t("page.home.description")),
          h(
            "p",
            { style: { margin: "0", color: "var(--fg-muted)" } },
            t("page.home.placeholder"),
          ),
        ],
      );
  },
});

/**
 * Extend this list in later tasks: setup/login pages and the authenticated
 * app shell add their own route records here.
 */
export const routes: RouteRecordRaw[] = [
  {
    path: "/",
    component: AppLayout,
    children: [
      {
        path: "",
        name: "home",
        component: HomeView,
      },
    ],
  },
  {
    path: "/setup",
    name: "setup",
    component: SetupPage,
  },
  {
    path: "/login",
    name: "login",
    component: LoginPage,
  },
  {
    path: "/403",
    name: "forbidden",
    component: ForbiddenPage,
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
