<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
import { useTheme } from "../ui/theme/vue";
import ThemeToggle from "../ui/theme/ThemeToggle.vue";
import { ApiError } from "../api/client";
import { useAuthStore } from "../stores/auth";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";
import { sanitizeRedirect } from "../utils/redirect";

const { t, te } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const { isDark } = useTheme();
const themeLabel = computed(() =>
  isDark.value ? t("theme.toLight") : t("theme.toDark"),
);

const email = ref("");
const password = ref("");
const pending = ref(false);
const error = ref<string | null>(null);

/** Only same-origin absolute paths are safe post-login targets. */
const redirect = computed(() => {
  const value = route.query.redirect;
  const raw = Array.isArray(value) ? value[0] : value;
  return sanitizeRedirect(raw);
});

function messageFor(cause: unknown): string {
  if (cause instanceof ApiError && te(`error.${cause.code}`)) {
    return t(`error.${cause.code}`);
  }
  return t("error.unknown");
}

async function onSubmit(): Promise<void> {
  if (pending.value) return;
  error.value = null;
  pending.value = true;
  try {
    await auth.login(email.value.trim(), password.value);
    await router.push(redirect.value);
  } catch (cause) {
    error.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <main class="auth-page">
    <ThemeToggle class="auth-theme-toggle" :label="themeLabel" />
    <div class="auth-panel">
      <RouterLink class="auth-brand" to="/">{{ t("layout.brand") }}</RouterLink>
      <UiCard
        :title="t('page.login.title')"
        :description="t('page.login.description')"
      >
        <form class="auth-form" @submit.prevent="onSubmit">
          <UiInput
            v-model="email"
            type="email"
            :label="t('page.login.email')"
            :placeholder="t('page.login.emailPlaceholder')"
            autocomplete="email"
            :disabled="pending"
            required
          />
          <UiInput
            v-model="password"
            type="password"
            :label="t('page.login.password')"
            :placeholder="t('page.login.passwordPlaceholder')"
            autocomplete="current-password"
            :disabled="pending"
            required
          />
          <p v-if="error" class="auth-error" role="alert">{{ error }}</p>
          <UiButton type="submit" variant="primary" block :loading="pending">
            {{
              pending ? t("page.login.submitting") : t("page.login.submit")
            }}
          </UiButton>
        </form>
      </UiCard>
    </div>
  </main>
</template>

<style scoped>
.auth-page {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  padding: var(--space-8) var(--space-4);
}

.auth-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  width: min(420px, 100%);
}

.auth-brand {
  align-self: center;
  color: var(--fg);
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.auth-brand:hover {
  color: var(--fg);
  text-decoration: none;
}

.auth-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.auth-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}
</style>
