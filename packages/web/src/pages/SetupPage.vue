<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import { useTheme } from "../ui/theme/vue";
import ThemeToggle from "../ui/theme/ThemeToggle.vue";
import { ApiError } from "../api/client";
import { useAuthStore } from "../stores/auth";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";

const { t, te } = useI18n();
const router = useRouter();
const auth = useAuthStore();
const { isDark } = useTheme();
const themeLabel = computed(() =>
  isDark.value ? t("theme.toLight") : t("theme.toDark"),
);

const name = ref("");
const email = ref("");
const password = ref("");
const pending = ref(false);
const error = ref<string | null>(null);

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
    await auth.register(name.value.trim(), email.value.trim(), password.value);
    await router.push("/");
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
        :title="t('page.setup.title')"
        :description="t('page.setup.description')"
      >
        <form class="auth-form" @submit.prevent="onSubmit">
          <UiInput
            v-model="name"
            :label="t('page.setup.name')"
            :placeholder="t('page.setup.namePlaceholder')"
            autocomplete="name"
            :disabled="pending"
            required
          />
          <UiInput
            v-model="email"
            type="email"
            :label="t('page.setup.email')"
            :placeholder="t('page.setup.emailPlaceholder')"
            autocomplete="email"
            :disabled="pending"
            required
          />
          <UiInput
            v-model="password"
            type="password"
            :label="t('page.setup.password')"
            :placeholder="t('page.setup.passwordPlaceholder')"
            autocomplete="new-password"
            :disabled="pending"
            required
          />
          <p v-if="error" class="auth-error" role="alert">{{ error }}</p>
          <UiButton type="submit" variant="primary" block :loading="pending">
            {{
              pending ? t("page.setup.submitting") : t("page.setup.submit")
            }}
          </UiButton>
        </form>
        <p class="auth-switch">
          {{ t("page.setup.haveAccount") }}
          <RouterLink to="/login">{{ t("page.setup.toLogin") }}</RouterLink>
        </p>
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

.auth-switch {
  margin: 0;
  padding-top: var(--space-4);
  border-top: 1px solid var(--border);
  color: var(--fg-muted);
  font-size: 13px;
  text-align: center;
}
</style>
