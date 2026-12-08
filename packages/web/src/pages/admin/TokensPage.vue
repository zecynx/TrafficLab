<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { api } from "../../api/client";
import { apiErrorMessage } from "../../api/error-message";
import AdminModal from "../../components/AdminModal.vue";
import SecretReveal from "../../components/SecretReveal.vue";
import { useAuthStore } from "../../stores/auth";
import UiBadge from "../../ui/UiBadge.vue";
import UiButton from "../../ui/UiButton.vue";
import UiInput from "../../ui/UiInput.vue";
import UiTable from "../../ui/UiTable.vue";
import type { UiTableColumn } from "../../ui/types";
import { formatDateTime } from "../../utils/datetime";

interface ApiTokenRow {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** Present only when a tenant admin lists all members' tokens. */
  userEmail?: string;
}

interface CreateResult {
  id: string;
  name: string;
  prefix: string;
  token: string;
}

interface SecretState {
  title: string;
  description: string;
  label: string;
  value: string;
}

type Dialog = "create" | "revoke" | null;

const { t, te } = useI18n();
const auth = useAuthStore();

const tokens = ref<ApiTokenRow[]>([]);
const loading = ref(false);
const loadError = ref<string | null>(null);
const showAll = ref(false);

const isAdmin = computed(() => auth.role === "tenant_admin");

const dialog = ref<Dialog>(null);
const selected = ref<ApiTokenRow | null>(null);
const pending = ref(false);
const formError = ref<string | null>(null);
const tokenName = ref("");
const secret = ref<SecretState | null>(null);

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

async function loadTokens(): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    tokens.value = await api<ApiTokenRow[]>("/api/actions/token.list", {
      method: "POST",
      body: JSON.stringify({ all: showAll.value }),
    });
  } catch (cause) {
    loadError.value = messageFor(cause);
  } finally {
    loading.value = false;
  }
}

const columns = computed<UiTableColumn<ApiTokenRow>[]>(() => {
  const result: UiTableColumn<ApiTokenRow>[] = [
    { key: "name", label: t("page.tokens.columns.name") },
  ];
  if (showAll.value) {
    result.push({
      key: "userEmail",
      label: t("page.tokens.columns.owner"),
    });
  }
  result.push(
    {
      key: "prefix",
      label: t("page.tokens.columns.prefix"),
    },
    {
      key: "createdAt",
      label: t("page.tokens.columns.createdAt"),
      formatter: (row) => formatDateTime(row.createdAt),
    },
    {
      key: "lastUsedAt",
      label: t("page.tokens.columns.lastUsedAt"),
      formatter: (row) =>
        row.lastUsedAt === null
          ? t("page.tokens.neverUsed")
          : formatDateTime(row.lastUsedAt),
    },
    { key: "status", label: t("page.tokens.columns.status"), width: "100px" },
    {
      key: "actions",
      label: t("common.actions"),
      align: "right",
      width: "120px",
    },
  );
  return result;
});

function openCreate(): void {
  if (auth.isDemoAccount) return;
  tokenName.value = "";
  formError.value = null;
  dialog.value = "create";
}

function openRevoke(token: ApiTokenRow): void {
  if (auth.isDemoAccount) return;
  selected.value = token;
  formError.value = null;
  dialog.value = "revoke";
}

function closeDialog(): void {
  if (pending.value) return;
  dialog.value = null;
  selected.value = null;
  formError.value = null;
}

async function submitCreate(): Promise<void> {
  if (pending.value) return;
  pending.value = true;
  formError.value = null;
  try {
    const result = await api<CreateResult>("/api/actions/token.create", {
      method: "POST",
      body: JSON.stringify({ name: tokenName.value.trim() }),
    });
    dialog.value = null;
    secret.value = {
      title: t("page.tokens.createdTitle"),
      description: t("page.tokens.createdDescription"),
      label: t("page.tokens.tokenLabel"),
      value: result.token,
    };
    await loadTokens();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function submitRevoke(): Promise<void> {
  if (pending.value || selected.value === null) return;
  pending.value = true;
  formError.value = null;
  try {
    await api<{ ok: true }>("/api/actions/token.revoke", {
      method: "POST",
      body: JSON.stringify({ id: selected.value.id }),
    });
    dialog.value = null;
    selected.value = null;
    await loadTokens();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

watch(showAll, () => {
  void loadTokens();
});

onMounted(loadTokens);
</script>

<template>
  <section class="admin-page">
    <header class="admin-header">
      <div>
        <h1 class="admin-title">{{ t("page.tokens.title") }}</h1>
        <p class="admin-description">{{ t("page.tokens.description") }}</p>
      </div>
      <UiButton
        variant="primary"
        :disabled="auth.isDemoAccount"
        :title="auth.isDemoAccount ? t('common.demoGuarded') : undefined"
        @click="openCreate"
      >
        {{ t("page.tokens.create") }}
      </UiButton>
    </header>

    <p v-if="loadError" class="admin-error" role="alert">{{ loadError }}</p>

    <label v-if="isAdmin" class="tokens-toggle">
      <input v-model="showAll" type="checkbox" />
      <span>{{ t("page.tokens.viewAll") }}</span>
    </label>

    <UiTable
      :columns="columns"
      :rows="tokens"
      row-key="id"
      :loading="loading"
      :empty-text="t('page.tokens.empty')"
    >
      <template #cell-prefix="{ row }">
        <span class="admin-mono">{{ row.prefix }}…</span>
      </template>
      <template #cell-status="{ row }">
        <UiBadge :variant="row.revokedAt === null ? 'success' : 'danger'">
          {{
            row.revokedAt === null
              ? t("page.tokens.statusActive")
              : t("page.tokens.statusRevoked")
          }}
        </UiBadge>
      </template>
      <template #cell-actions="{ row }">
        <div class="admin-row-actions">
          <UiButton
            size="sm"
            variant="danger"
            :disabled="row.revokedAt !== null || auth.isDemoAccount"
            :title="auth.isDemoAccount ? t('common.demoGuarded') : undefined"
            @click="openRevoke(row)"
          >
            {{ t("page.tokens.revoke") }}
          </UiButton>
        </div>
      </template>
    </UiTable>

    <AdminModal
      v-if="dialog === 'create'"
      :title="t('page.tokens.createTitle')"
      :description="t('page.tokens.createDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form id="create-token-form" class="admin-form" @submit.prevent="submitCreate">
        <UiInput
          v-model="tokenName"
          :label="t('page.tokens.name')"
          :placeholder="t('page.tokens.namePlaceholder')"
          :disabled="pending"
          required
        />
        <p v-if="formError" class="admin-error" role="alert">{{ formError }}</p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="create-token-form"
          variant="primary"
          :loading="pending"
        >
          {{
            pending ? t("page.tokens.creating") : t("page.tokens.createSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="dialog === 'revoke'"
      :title="t('page.tokens.revokeTitle')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <p class="admin-confirm">
        {{
          t("page.tokens.revokeDescription", {
            name: selected?.name ?? "",
            prefix: selected?.prefix ?? "",
          })
        }}
      </p>
      <p v-if="formError" class="admin-error" role="alert">{{ formError }}</p>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton variant="danger" :loading="pending" @click="submitRevoke">
          {{
            pending
              ? t("page.tokens.revoking")
              : t("page.tokens.revokeSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>

    <SecretReveal
      v-if="secret"
      :title="secret.title"
      :description="secret.description"
      :label="secret.label"
      :secret="secret.value"
      @close="secret = null"
    />
  </section>
</template>

<style scoped src="./admin.css"></style>

<style scoped>
.tokens-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  align-self: flex-start;
  padding: var(--space-1) var(--space-2);
  color: var(--fg-muted);
  font-size: 13px;
  cursor: pointer;
  user-select: none;
}

.tokens-toggle input {
  accent-color: var(--accent);
}
</style>
