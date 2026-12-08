<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import { api } from "../api/client";
import { apiErrorMessage } from "../api/error-message";
import { useAuthStore } from "../stores/auth";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";

const { t, te } = useI18n();
const router = useRouter();
const auth = useAuthStore();

const currentPassword = ref("");
const newPassword = ref("");
const confirmPassword = ref("");
const pending = ref(false);
const error = ref<string | null>(null);
const confirmError = ref<string | null>(null);

function validate(): boolean {
  confirmError.value = null;
  error.value = null;

  if (newPassword.value.length < 8) {
    error.value = t("page.account.passwordTooShort");
    return false;
  }
  if (newPassword.value !== confirmPassword.value) {
    confirmError.value = t("page.account.mismatch");
    return false;
  }
  return true;
}

async function onSubmit(): Promise<void> {
  if (pending.value || auth.isDemoAccount) return;
  if (!validate()) return;

  pending.value = true;
  try {
    await api<{ ok: true }>("/api/actions/account.changePassword", {
      method: "POST",
      body: JSON.stringify({
        current_password: currentPassword.value,
        new_password: newPassword.value,
      }),
    });
    // The change bumped the session version, so this cookie is already dead.
    // Clear local auth state and send the user back to login.
    await auth.logout();
    await router.replace("/login");
  } catch (cause) {
    error.value = apiErrorMessage(cause, t, te);
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <section class="account-page">
    <UiCard
      :title="t('page.account.title')"
      :description="t('page.account.description')"
    >
      <form class="account-form" @submit.prevent="onSubmit">
        <UiInput
          v-model="currentPassword"
          type="password"
          :label="t('page.account.currentPassword')"
          :placeholder="t('page.account.currentPasswordPlaceholder')"
          autocomplete="current-password"
          :disabled="pending"
          required
        />
        <UiInput
          v-model="newPassword"
          type="password"
          :label="t('page.account.newPassword')"
          :placeholder="t('page.account.newPasswordPlaceholder')"
          autocomplete="new-password"
          :hint="t('page.account.newPasswordHint')"
          :disabled="pending"
          minlength="8"
          required
        />
        <UiInput
          v-model="confirmPassword"
          type="password"
          :label="t('page.account.confirmPassword')"
          :placeholder="t('page.account.confirmPasswordPlaceholder')"
          autocomplete="new-password"
          :error="confirmError ?? undefined"
          :disabled="pending"
          minlength="8"
          required
        />

        <p v-if="error" class="account-error" role="alert">{{ error }}</p>
        <p v-if="auth.isDemoAccount" class="account-hint">
          {{ t("common.demoGuarded") }}
        </p>

        <div class="account-actions">
          <UiButton
            type="submit"
            variant="primary"
            :loading="pending"
            :disabled="auth.isDemoAccount"
          >
            {{
              pending
                ? t("page.account.submitting")
                : t("page.account.submit")
            }}
          </UiButton>
        </div>
      </form>
    </UiCard>
  </section>
</template>

<style scoped>
.account-page {
  max-width: 480px;
  margin: 0 auto;
}

.account-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.account-actions {
  display: flex;
  justify-content: flex-end;
}

.account-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}

.account-hint {
  margin: 0;
  color: var(--fg-subtle);
  font-size: 12px;
}
</style>
