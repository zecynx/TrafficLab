<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import { apiErrorMessage } from "../api/error-message";
import { useDemoStatus } from "../composables/useDemoStatus";
import {
  DEMO_ADMIN_EMAIL,
  DEMO_EXPERIMENTER_EMAIL,
  DEMO_PASSWORD,
  useAuthStore,
} from "../stores/auth";
import ThemeToggle from "../ui/theme/ThemeToggle.vue";
import { useTheme } from "../ui/theme/vue";
import UiButton from "../ui/UiButton.vue";
import { landingCta } from "../utils/landing";

const GITHUB_URL = "https://github.com/zecynx/TrafficLab";
const GUIDE_URL = `${GITHUB_URL}#%E6%8E%A5%E5%85%A5%E6%8C%87%E5%8D%97`;
const SDK_URL = `${GITHUB_URL}/blob/main/packages/sdk/README.md`;
const BUCKETING_URL = `${GITHUB_URL}/blob/main/docs/bucketing-spec.md`;
const LICENSE_URL = "https://www.gnu.org/licenses/agpl-3.0";

const ACCESS_CARDS = [
  { key: "api", href: GUIDE_URL },
  { key: "sdk", href: SDK_URL },
  { key: "export", href: BUCKETING_URL },
] as const;

const POINT_KEYS = ["deterministic", "stats", "ecosystem"] as const;

type DemoKind = "admin" | "experimenter";

const { t, te } = useI18n();
const router = useRouter();
const auth = useAuthStore();
const { isDark } = useTheme();
const { demo } = useDemoStatus();

const setupNeeded = ref(false);
const demoPending = ref<DemoKind | null>(null);
const loginError = ref<string | null>(null);

const themeLabel = computed(() =>
  isDark.value ? t("theme.toLight") : t("theme.toDark"),
);

const cta = computed(() =>
  landingCta({
    loggedIn: auth.isAuthenticated,
    demo: demo.value,
    needsSetup: setupNeeded.value,
  }),
);

const heroLabel = computed(() => {
  switch (cta.value) {
    case "console":
      return t("page.landing.actions.console");
    case "setup":
      return t("page.landing.actions.setup");
    default:
      return t("page.landing.actions.login");
  }
});

const heroTarget = computed(() => {
  switch (cta.value) {
    case "console":
      return "/overview";
    case "setup":
      return "/setup";
    default:
      return "/login";
  }
});

const headerLabel = computed(() =>
  cta.value === "console"
    ? t("page.landing.actions.console")
    : cta.value === "setup"
      ? t("page.landing.actions.setup")
      : t("page.landing.actions.login"),
);

const headerTarget = computed(() =>
  cta.value === "console"
    ? "/overview"
    : cta.value === "setup"
      ? "/setup"
      : "/login",
);

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

async function signInDemo(kind: DemoKind): Promise<void> {
  if (demoPending.value !== null) return;
  demoPending.value = kind;
  loginError.value = null;
  try {
    const email =
      kind === "admin" ? DEMO_ADMIN_EMAIL : DEMO_EXPERIMENTER_EMAIL;
    await auth.login(email, DEMO_PASSWORD);
    await router.push("/overview");
  } catch (cause) {
    loginError.value = messageFor(cause);
  } finally {
    demoPending.value = null;
  }
}

onMounted(async () => {
  try {
    await auth.fetchMe();
  } catch {
    // An unreachable API behaves like an anonymous visitor.
  }

  if (auth.isAuthenticated) {
    await router.replace("/overview");
    return;
  }

  try {
    setupNeeded.value = await auth.needsSetup();
  } catch {
    setupNeeded.value = false;
  }
});
</script>

<template>
  <div class="landing">
    <header class="landing-topbar">
      <div class="landing-topbar__inner">
        <RouterLink class="landing-brand" to="/">
          {{ t("layout.brand") }}
        </RouterLink>
        <div class="landing-topbar__actions">
          <a
            class="landing-textlink"
            :href="GITHUB_URL"
            target="_blank"
            rel="noopener"
          >
            {{ t("page.landing.footer.github") }}
          </a>
          <RouterLink class="landing-cta landing-cta--ghost" :to="headerTarget">
            {{ headerLabel }}
          </RouterLink>
          <ThemeToggle :label="themeLabel" />
        </div>
      </div>
    </header>

    <main class="landing-main">
      <section class="landing-hero">
        <div class="landing-hero__copy">
          <p class="landing-eyebrow">{{ t("page.landing.eyebrow") }}</p>
          <h1 class="landing-title">{{ t("page.landing.title") }}</h1>
          <p class="landing-description">{{ t("page.landing.description") }}</p>

          <div class="landing-actions">
            <template v-if="cta === 'demo'">
              <UiButton
                variant="primary"
                size="lg"
                :loading="demoPending === 'admin'"
                :disabled="demoPending !== null"
                @click="signInDemo('admin')"
              >
                {{ t("page.landing.actions.demoAdmin") }}
              </UiButton>
              <UiButton
                variant="secondary"
                size="lg"
                :loading="demoPending === 'experimenter'"
                :disabled="demoPending !== null"
                @click="signInDemo('experimenter')"
              >
                {{ t("page.landing.actions.demoExperimenter") }}
              </UiButton>
            </template>
            <RouterLink
              v-else
              class="landing-cta landing-cta--primary landing-cta--lg"
              :to="heroTarget"
            >
              {{ heroLabel }}
            </RouterLink>
          </div>

          <p v-if="cta === 'demo'" class="landing-hint">
            {{ t("page.landing.actions.demoHint") }}
          </p>
          <p v-if="loginError" class="landing-error" role="alert">
            {{ loginError }}
          </p>

          <ul class="landing-points">
            <li v-for="key in POINT_KEYS" :key="key">
              {{ t(`page.landing.points.${key}`) }}
            </li>
          </ul>
        </div>

        <aside class="landing-proof">
          <span class="landing-proof__label">
            {{ t("page.landing.formulaLabel") }}
          </span>
          <code class="landing-proof__formula">
            {{ t("page.landing.formula") }}
          </code>
          <p class="landing-proof__note">
            {{ t("page.landing.formulaNote") }}
          </p>
        </aside>
      </section>

      <section class="landing-access">
        <header class="landing-section__header">
          <h2 class="landing-section__title">
            {{ t("page.landing.accessTitle") }}
          </h2>
          <p class="landing-section__description">
            {{ t("page.landing.accessDescription") }}
          </p>
        </header>

        <div class="landing-access__grid">
          <article
            v-for="card in ACCESS_CARDS"
            :key="card.key"
            class="landing-card"
          >
            <h3 class="landing-card__title">
              {{ t(`page.landing.access.${card.key}.title`) }}
            </h3>
            <p class="landing-card__description">
              {{ t(`page.landing.access.${card.key}.description`) }}
            </p>
            <a
              class="landing-card__link"
              :href="card.href"
              target="_blank"
              rel="noopener"
            >
              {{ t(`page.landing.access.${card.key}.link`) }}
            </a>
          </article>
        </div>
      </section>
    </main>

    <footer class="landing-footer">
      <div class="landing-footer__inner">
        <span>{{ t("layout.brand") }}</span>
        <nav class="landing-footer__links" :aria-label="t('page.landing.footer.label')">
          <a :href="LICENSE_URL" target="_blank" rel="noopener">
            {{ t("page.landing.footer.license") }}
          </a>
          <a :href="GITHUB_URL" target="_blank" rel="noopener">
            {{ t("page.landing.footer.github") }}
          </a>
        </nav>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.landing {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  background:
    radial-gradient(
      circle at 78% 8%,
      var(--accent-soft),
      transparent 42%
    ),
    var(--bg);
}

.landing-topbar {
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg-elevated) 82%, transparent);
  backdrop-filter: blur(8px);
}

.landing-topbar__inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  width: min(1120px, 100%);
  min-height: 60px;
  margin: 0 auto;
  padding: 0 var(--space-6);
}

.landing-brand {
  color: var(--fg);
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.landing-brand:hover {
  color: var(--fg);
  text-decoration: none;
}

.landing-topbar__actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.landing-textlink {
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
}

.landing-textlink:hover {
  color: var(--fg);
  text-decoration: none;
}

.landing-main {
  flex: 1;
  width: min(1120px, 100%);
  margin: 0 auto;
  padding: var(--space-12) var(--space-6) 64px;
}

.landing-hero {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(260px, 0.85fr);
  gap: var(--space-12);
  align-items: center;
}

.landing-eyebrow {
  margin: 0 0 var(--space-3);
  color: var(--accent-on-tint);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.landing-title {
  max-width: 16ch;
  margin: 0;
  font-size: clamp(34px, 5vw, 52px);
  font-weight: 650;
  line-height: 1.08;
  letter-spacing: -0.03em;
}

.landing-description {
  max-width: 52ch;
  margin: var(--space-4) 0 0;
  color: var(--fg-muted);
  font-size: 15px;
  line-height: 1.7;
}

.landing-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  margin-top: var(--space-6);
}

.landing-cta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 0 var(--space-4);
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 500;
  transition:
    background var(--transition),
    border-color var(--transition),
    color var(--transition);
}

.landing-cta--primary {
  border-color: var(--accent-fill);
  background: var(--accent-fill);
  color: var(--on-accent);
}

.landing-cta--primary:hover {
  border-color: var(--accent-fill-hover);
  background: var(--accent-fill-hover);
  color: var(--on-accent);
  text-decoration: none;
}

.landing-cta--ghost {
  color: var(--fg-muted);
}

.landing-cta--ghost:hover {
  background: var(--bg-subtle);
  color: var(--fg);
  text-decoration: none;
}

.landing-cta--lg {
  min-height: 42px;
  padding: 0 var(--space-6);
  font-size: 15px;
}

.landing-hint {
  margin: var(--space-3) 0 0;
  color: var(--fg-subtle);
  font-size: 12px;
}

.landing-error {
  margin: var(--space-3) 0 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}

.landing-points {
  display: grid;
  gap: var(--space-2);
  margin: var(--space-6) 0 0;
  padding: 0;
  color: var(--fg-muted);
  font-size: 13px;
  line-height: 1.5;
  list-style: none;
}

.landing-points li {
  position: relative;
  padding-left: var(--space-5);
}

.landing-points li::before {
  position: absolute;
  top: 0.55em;
  left: 0;
  width: 6px;
  height: 6px;
  border-radius: var(--radius-pill);
  background: var(--accent);
  content: "";
}

.landing-proof {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-6);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-sm);
}

.landing-proof__label {
  color: var(--fg-subtle);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.landing-proof__formula {
  display: block;
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}

.landing-proof__note {
  margin: 0;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.6;
}

.landing-access {
  margin-top: 72px;
}

.landing-section__header {
  max-width: 620px;
}

.landing-section__title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.landing-section__description {
  margin: var(--space-2) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
  line-height: 1.6;
}

.landing-access__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: var(--space-3);
  margin-top: var(--space-6);
}

.landing-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-6);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elevated);
  transition:
    border-color var(--transition),
    box-shadow var(--transition);
}

.landing-card:hover {
  border-color: var(--border-strong);
  box-shadow: var(--shadow-sm);
}

.landing-card__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.landing-card__description {
  flex: 1;
  margin: 0;
  color: var(--fg-muted);
  font-size: 13px;
  line-height: 1.6;
}

.landing-card__link {
  font-size: 13px;
  font-weight: 500;
}

.landing-footer {
  border-top: 1px solid var(--border);
}

.landing-footer__inner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  width: min(1120px, 100%);
  margin: 0 auto;
  padding: var(--space-4) var(--space-6);
  color: var(--fg-subtle);
  font-size: 12px;
}

.landing-footer__links {
  display: flex;
  gap: var(--space-4);
}

.landing-footer__links a {
  color: var(--fg-muted);
}

@media (max-width: 820px) {
  .landing-hero {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-8);
  }

  .landing-main {
    padding-top: var(--space-8);
  }

  .landing-title {
    max-width: none;
  }
}

@media (max-width: 520px) {
  .landing-topbar__inner,
  .landing-main,
  .landing-footer__inner {
    padding-right: var(--space-4);
    padding-left: var(--space-4);
  }

  .landing-textlink {
    display: none;
  }
}
</style>
