<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
import { useTheme } from "../ui/theme/vue";
import ThemeToggle from "../ui/theme/ThemeToggle.vue";
import { useAuthStore, type UserRole } from "../stores/auth";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";

interface NavItem {
  key:
    | "home"
    | "overview"
    | "layers"
    | "experiments"
    | "metrics"
    | "playground"
    | "links"
    | "trust"
    | "members"
    | "tokens"
    | "audit";
  to: string;
  roles: readonly UserRole[] | null;
}

const NAV_ITEMS: readonly NavItem[] = [
  { key: "home", to: "/", roles: null },
  { key: "overview", to: "/overview", roles: null },
  { key: "layers", to: "/layers", roles: null },
  { key: "experiments", to: "/experiments", roles: null },
  { key: "metrics", to: "/metrics", roles: null },
  { key: "playground", to: "/playground", roles: null },
  // Link reads are admin + experimenter; writes and `link.test` are admin-only.
  {
    key: "links",
    to: "/links",
    roles: ["tenant_admin", "experimenter"],
  },
  // Trust reads are open to every member, but the sidebar mirrors the links
  // page and hides it from viewers; direct `/trust` stays read-only for them.
  {
    key: "trust",
    to: "/trust",
    roles: ["tenant_admin", "experimenter"],
  },
  { key: "members", to: "/admin/members", roles: ["tenant_admin"] },
  { key: "tokens", to: "/admin/tokens", roles: ["tenant_admin"] },
  { key: "audit", to: "/admin/audit", roles: ["tenant_admin"] },
];

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const { isDark } = useTheme();
const themeLabel = computed(() =>
  isDark.value ? t("theme.toLight") : t("theme.toDark"),
);

const loggingOut = ref(false);
const userMenu = ref<HTMLDetailsElement | null>(null);

function closeUserMenu(): void {
  if (userMenu.value !== null) userMenu.value.open = false;
}

/**
 * Role filtering is a UX affordance only; the API enforces authorization.
 */
const visibleNav = computed(() =>
  NAV_ITEMS.filter(
    (item) =>
      item.roles === null ||
      (auth.role !== null && item.roles.includes(auth.role)),
  ),
);

const roleLabel = computed(() =>
  auth.role === null ? "" : t(`layout.role.${auth.role}`),
);

/**
 * Section links stay active on their own path and on detail sub-paths
 * (detail routes are siblings, not nested records). Home is exact-only.
 */
function isSectionActive(item: NavItem): boolean {
  if (item.to === "/") return false;
  return route.path === item.to || route.path.startsWith(`${item.to}/`);
}

const userInitial = computed(() => {
  const source = auth.user?.name.trim() || auth.user?.email || "";
  return source === "" ? "?" : source.slice(0, 1).toUpperCase();
});

async function onLogout(): Promise<void> {
  if (loggingOut.value) return;
  loggingOut.value = true;
  try {
    await auth.logout();
    await router.push({ path: "/login", replace: true });
  } finally {
    loggingOut.value = false;
  }
}
</script>

<template>
  <div class="app-shell">
    <header class="app-topbar">
      <RouterLink class="app-brand" to="/">{{ t("layout.brand") }}</RouterLink>
      <div class="app-topbar__spacer" />
      <ThemeToggle :label="themeLabel" />

      <details
        v-if="auth.isAuthenticated && auth.user"
        ref="userMenu"
        class="app-user"
      >
        <summary class="app-user__summary" :aria-label="t('layout.userMenu')">
          <span class="app-user__avatar" aria-hidden="true">
            {{ userInitial }}
          </span>
          <span class="app-user__name">{{ auth.user.name }}</span>
          <span class="app-user__caret" aria-hidden="true">▾</span>
        </summary>
        <div class="app-user__menu">
          <div class="app-user__identity">
            <span class="app-user__email">{{ auth.user.email }}</span>
            <span v-if="auth.tenant" class="app-user__tenant">
              {{ auth.tenant.name }}
            </span>
          </div>
          <UiBadge v-if="auth.role" variant="accent">{{ roleLabel }}</UiBadge>
          <RouterLink
            class="app-user__account"
            to="/settings/account"
            @click="closeUserMenu"
          >
            {{ t("layout.accountSettings") }}
          </RouterLink>
          <UiButton
            variant="ghost"
            size="sm"
            block
            :loading="loggingOut"
            @click="onLogout"
          >
            {{ t("layout.logout") }}
          </UiButton>
        </div>
      </details>

      <RouterLink v-else class="app-login" to="/login">
        {{ t("layout.login") }}
      </RouterLink>
    </header>

    <p v-if="auth.isDemoAccount" class="app-demo-banner" role="status">
      {{ t("layout.demoBanner") }}
    </p>

    <div class="app-body">
      <aside class="app-sidebar">
        <nav :aria-label="t('layout.menu')">
          <ul class="app-nav">
            <li v-for="item in visibleNav" :key="item.key">
              <RouterLink
                class="app-nav__link"
                :class="{ 'app-nav__link--section-active': isSectionActive(item) }"
                :to="item.to"
              >
                {{ t(`layout.nav.${item.key}`) }}
              </RouterLink>
            </li>
          </ul>
        </nav>
      </aside>

      <main class="app-main">
        <RouterView />
      </main>
    </div>
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
}

.app-topbar {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  gap: var(--space-4);
  min-height: 56px;
  padding: 0 var(--space-6);
  border-bottom: 1px solid var(--border);
  background: var(--bg-elevated);
}

.app-brand {
  color: var(--fg);
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.app-brand:hover {
  color: var(--fg);
  text-decoration: none;
}

.app-topbar__spacer {
  flex: 1;
}

.app-login {
  font-size: 13px;
  font-weight: 500;
}

.app-demo-banner {
  margin: 0;
  padding: var(--space-2) var(--space-6);
  border-bottom: 1px solid var(--accent-soft);
  background: var(--accent-soft);
  color: var(--accent-on-tint);
  font-size: 12px;
  font-weight: 500;
  text-align: center;
}

.app-user {
  position: relative;
}

.app-user__summary {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-2);
  border: 1px solid transparent;
  border-radius: var(--radius-pill);
  color: var(--fg-muted);
  cursor: pointer;
  list-style: none;
  transition:
    background var(--transition),
    border-color var(--transition),
    color var(--transition);
}

.app-user__summary::-webkit-details-marker {
  display: none;
}

.app-user__summary:hover,
.app-user[open] .app-user__summary {
  border-color: var(--border);
  background: var(--bg-subtle);
  color: var(--fg);
}

.app-user__avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-pill);
  background: var(--accent-soft);
  color: var(--accent-on-tint);
  font-size: 12px;
  font-weight: 600;
}

.app-user__name {
  max-width: 160px;
  overflow: hidden;
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-user__caret {
  color: var(--fg-subtle);
  font-size: 10px;
}

.app-user__menu {
  position: absolute;
  top: calc(100% + var(--space-2));
  right: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 220px;
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elevated);
  box-shadow: var(--shadow);
}

.app-user__identity {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.app-user__email {
  overflow: hidden;
  color: var(--fg);
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-user__tenant {
  color: var(--fg-subtle);
  font-size: 12px;
}

.app-user__account {
  padding: var(--space-1) 0;
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
}

.app-user__account:hover {
  color: var(--fg);
  text-decoration: none;
}

.app-body {
  display: grid;
  flex: 1;
  grid-template-columns: 220px minmax(0, 1fr);
}

.app-sidebar {
  padding: var(--space-4) var(--space-3);
  border-right: 1px solid var(--border);
  background: var(--bg-elevated);
}

.app-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.app-nav__link {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
  transition:
    background var(--transition),
    color var(--transition);
}

.app-nav__link:hover {
  background: var(--bg-subtle);
  color: var(--fg);
  text-decoration: none;
}

.app-nav__link.router-link-exact-active,
.app-nav__link.app-nav__link--section-active {
  background: var(--accent-soft);
  color: var(--accent-on-tint);
}

.app-main {
  min-width: 0;
  padding: var(--space-8) var(--space-6);
}

@media (max-width: 720px) {
  .app-body {
    grid-template-columns: minmax(0, 1fr);
  }

  .app-sidebar {
    border-right: none;
    border-bottom: 1px solid var(--border);
  }

  .app-nav {
    flex-direction: row;
    flex-wrap: wrap;
  }
}
</style>
