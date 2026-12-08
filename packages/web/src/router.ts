import { defineComponent, h } from "vue";
import { createRouter, createWebHistory } from "vue-router";
import type {
  RouteLocationNormalized,
  RouteLocationRaw,
  RouteRecordRaw,
} from "vue-router";
import { useI18n } from "vue-i18n";
import AppLayout from "./layouts/AppLayout.vue";
import AccountPage from "./pages/AccountPage.vue";
import ExperimentDetailPage from "./pages/ExperimentDetailPage.vue";
import ExperimentsPage from "./pages/ExperimentsPage.vue";
import ForbiddenPage from "./pages/ForbiddenPage.vue";
import LayersPage from "./pages/LayersPage.vue";
import LinksPage from "./pages/LinksPage.vue";
import LoginPage from "./pages/LoginPage.vue";
import MetricsPage from "./pages/MetricsPage.vue";
import OverviewPage from "./pages/OverviewPage.vue";
import PlaygroundPage from "./pages/PlaygroundPage.vue";
import SetupPage from "./pages/SetupPage.vue";
import TrustPage from "./pages/TrustPage.vue";
import MembersPage from "./pages/admin/MembersPage.vue";
import TokensPage from "./pages/admin/TokensPage.vue";
import AuditPage from "./pages/admin/AuditPage.vue";
import { useAuthStore, type UserRole } from "./stores/auth";

declare module "vue-router" {
  interface RouteMeta {
    /** Role required to view the route, enforced by a guard. */
    role?: UserRole;
  }
}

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
      {
        path: "overview",
        name: "overview",
        component: OverviewPage,
      },
      {
        path: "layers",
        name: "layers",
        component: LayersPage,
      },
      {
        path: "experiments",
        name: "experiments",
        component: ExperimentsPage,
      },
      {
        path: "experiments/:id",
        name: "experiment-detail",
        component: ExperimentDetailPage,
      },
      {
        path: "metrics",
        name: "metrics",
        component: MetricsPage,
      },
      {
        path: "playground",
        name: "playground",
        component: PlaygroundPage,
      },
      {
        path: "links",
        name: "links",
        component: LinksPage,
      },
      {
        path: "trust",
        name: "trust",
        component: TrustPage,
      },
      {
        path: "settings/account",
        name: "settings-account",
        component: AccountPage,
      },
      {
        path: "settings/tokens",
        name: "settings-tokens",
        component: TokensPage,
      },
      {
        // Legacy admin URL kept as a redirect so old bookmarks still land on
        // the page now available to every role.
        path: "admin/tokens",
        name: "admin-tokens",
        redirect: { path: "/settings/tokens" },
      },
      {
        path: "admin/members",
        name: "admin-members",
        component: MembersPage,
        meta: { role: "tenant_admin" },
      },
      {
        path: "admin/audit",
        name: "admin-audit",
        component: AuditPage,
        meta: { role: "tenant_admin" },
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

/**
 * Route-level role guard. The layout hides admin nav entries as a UX
 * affordance, but this is what keeps a hand-typed `/admin/*` URL from
 * rendering an admin page for a non-admin. Non-admins land on `/403`.
 */
export async function requireRoleGuard(
  to: RouteLocationNormalized,
): Promise<true | RouteLocationRaw> {
  const required = to.meta.role;
  if (required === undefined) return true;

  const auth = useAuthStore();
  if (!auth.isAuthenticated) {
    try {
      await auth.fetchMe();
    } catch {
      // Fall through: an unauthenticated visitor is handled by the redirect.
    }
  }

  if (auth.role !== required) {
    return { path: "/403", replace: true };
  }
  return true;
}

router.beforeEach(requireAuthGuard);
router.beforeEach(requireRoleGuard);

export default router;
