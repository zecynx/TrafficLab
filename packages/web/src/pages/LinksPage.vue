<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
import { api } from "../api/client";
import { apiErrorMessage } from "../api/error-message";
import AdminModal from "../components/AdminModal.vue";
import { useAuthStore } from "../stores/auth";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";
import UiTable from "../ui/UiTable.vue";
import type { UiTableColumn } from "../ui/types";

type LinkType = "queryjudge" | "caseloop";
type Dialog = "create" | "edit" | "delete" | null;

/** `link.create/list/get` always returns the token redacted to `has_token`. */
interface Link {
  id: string;
  type: LinkType;
  name: string;
  endpoint: string;
  has_token: boolean;
}

type LinkTestResult =
  | { ok: true; status: number }
  | { ok: false; error: { code: string; message: string } };

interface LinkTestState {
  ok: boolean;
  text: string;
}

const LINK_TYPES: readonly LinkType[] = ["queryjudge", "caseloop"];

const { t, te } = useI18n();
const auth = useAuthStore();

/** Reads are admin + experimenter; every write (including `link.test`) is admin. */
const canRead = computed(
  () => auth.role === "tenant_admin" || auth.role === "experimenter",
);
const canWrite = computed(() => auth.role === "tenant_admin");

const links = ref<Link[]>([]);
const loading = ref(false);
const loadError = ref<string | null>(null);

const dialog = ref<Dialog>(null);
const selected = ref<Link | null>(null);
const pending = ref(false);
const formError = ref<string | null>(null);

const createForm = reactive<{
  type: LinkType;
  name: string;
  endpoint: string;
  token: string;
}>({ type: "queryjudge", name: "", endpoint: "", token: "" });

const editForm = reactive<{
  name: string;
  endpoint: string;
  token: string;
}>({ name: "", endpoint: "", token: "" });

const testBusy = ref<string | null>(null);
const testResults = ref<Record<string, LinkTestState>>({});

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

function typeLabel(type: LinkType): string {
  return t(`page.links.typeLabel.${type}`);
}

/**
 * The worker accepts any valid URL, but outbound probes only make sense for
 * HTTP endpoints, so the page enforces the stronger rule.
 */
function isValidEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

async function loadLinks(): Promise<void> {
  if (!canRead.value) return;
  loading.value = true;
  loadError.value = null;
  try {
    links.value = await api<Link[]>("/api/actions/link.list", {
      method: "POST",
      body: "{}",
    });
  } catch (cause) {
    loadError.value = messageFor(cause);
  } finally {
    loading.value = false;
  }
}

onMounted(loadLinks);

function openCreate(): void {
  if (!canWrite.value) return;
  createForm.type = "queryjudge";
  createForm.name = "";
  createForm.endpoint = "";
  createForm.token = "";
  formError.value = null;
  dialog.value = "create";
}

function openEdit(link: Link): void {
  if (!canWrite.value) return;
  selected.value = link;
  editForm.name = link.name;
  editForm.endpoint = link.endpoint;
  editForm.token = "";
  formError.value = null;
  dialog.value = "edit";
}

function openDelete(link: Link): void {
  if (!canWrite.value || auth.isDemoAccount) return;
  selected.value = link;
  formError.value = null;
  dialog.value = "delete";
}

function closeDialog(): void {
  if (pending.value) return;
  dialog.value = null;
  selected.value = null;
  formError.value = null;
}

async function submitCreate(): Promise<void> {
  if (pending.value) return;

  const name = createForm.name.trim();
  const endpoint = createForm.endpoint.trim();
  if (name === "") {
    formError.value = t("page.links.nameRequired");
    return;
  }
  if (!isValidEndpoint(endpoint)) {
    formError.value = t("page.links.endpointInvalid");
    return;
  }

  const token = createForm.token.trim();
  pending.value = true;
  formError.value = null;
  try {
    await api("/api/actions/link.create", {
      method: "POST",
      body: JSON.stringify({
        type: createForm.type,
        name,
        endpoint,
        ...(token === "" ? {} : { token }),
      }),
    });
    // Drop the one-time secret as soon as the server has accepted it.
    createForm.token = "";
    dialog.value = null;
    await loadLinks();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function submitEdit(): Promise<void> {
  const link = selected.value;
  if (pending.value || link === null) return;

  const name = editForm.name.trim();
  const endpoint = editForm.endpoint.trim();
  if (name === "") {
    formError.value = t("page.links.nameRequired");
    return;
  }
  if (!isValidEndpoint(endpoint)) {
    formError.value = t("page.links.endpointInvalid");
    return;
  }

  const token = editForm.token.trim();
  pending.value = true;
  formError.value = null;
  try {
    await api("/api/actions/link.update", {
      method: "POST",
      body: JSON.stringify({
        id: link.id,
        name,
        endpoint,
        // Omitted token preserves the stored ciphertext (one-way door).
        ...(token === "" ? {} : { token }),
      }),
    });
    // Endpoint/token changed, so any earlier probe result is stale.
    delete testResults.value[link.id];
    // Do not keep a submitted secret in memory after success.
    editForm.token = "";
    dialog.value = null;
    selected.value = null;
    await loadLinks();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function submitDelete(): Promise<void> {
  const link = selected.value;
  if (pending.value || link === null) return;

  pending.value = true;
  formError.value = null;
  try {
    await api("/api/actions/link.delete", {
      method: "POST",
      body: JSON.stringify({ id: link.id }),
    });
    // Forget any cached probe result for the deleted link.
    delete testResults.value[link.id];
    dialog.value = null;
    selected.value = null;
    await loadLinks();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function runTest(link: Link): Promise<void> {
  if (testBusy.value !== null) return;
  testBusy.value = link.id;
  try {
    const result = await api<LinkTestResult>("/api/actions/link.test", {
      method: "POST",
      body: JSON.stringify({ id: link.id }),
    });
    testResults.value = {
      ...testResults.value,
      [link.id]: result.ok
        ? { ok: true, text: t("page.links.testOk", { status: result.status }) }
        : {
            ok: false,
            text: t("page.links.testFailed", { code: result.error.code }),
          },
    };
  } catch (cause) {
    testResults.value = {
      ...testResults.value,
      [link.id]: { ok: false, text: messageFor(cause) },
    };
  } finally {
    testBusy.value = null;
  }
}

const columns = computed<UiTableColumn<Link>[]>(() => {
  const base: UiTableColumn<Link>[] = [
    {
      key: "type",
      label: t("page.links.type"),
      width: "120px",
      formatter: (row) => typeLabel(row.type),
    },
    { key: "name", label: t("page.links.name") },
    { key: "endpoint", label: t("page.links.endpoint") },
    {
      key: "has_token",
      label: t("page.links.hasToken"),
      width: "90px",
    },
  ];
  if (canWrite.value) {
    base.push({
      key: "test",
      label: t("page.links.testColumn"),
      width: "190px",
    });
    base.push({
      key: "actions",
      label: t("common.actions"),
      width: "170px",
      align: "right",
    });
  }
  return base;
});
</script>

<template>
  <section class="links-page">
    <header class="links-header">
      <div>
        <h1 class="links-title">{{ t("page.links.title") }}</h1>
        <p class="links-description">{{ t("page.links.description") }}</p>
      </div>
      <UiButton v-if="canWrite" variant="primary" @click="openCreate">
        {{ t("page.links.create") }}
      </UiButton>
    </header>

    <p v-if="!canRead" class="links-note">{{ t("page.links.noAccess") }}</p>
    <p v-else-if="!canWrite" class="links-note">
      {{ t("page.links.readOnlyNote") }}
    </p>

    <p v-if="loadError" class="links-error" role="alert">{{ loadError }}</p>

    <UiCard v-if="canRead && !loadError" padding="none">
      <UiTable
        :columns="columns"
        :rows="links"
        row-key="id"
        :loading="loading"
        :empty-text="t('page.links.empty')"
      >
        <template #cell-type="{ row }">
          <UiBadge variant="accent">{{ typeLabel(row.type) }}</UiBadge>
        </template>
        <template #cell-name="{ row }">
          <span class="links-name">{{ row.name }}</span>
        </template>
        <template #cell-endpoint="{ row }">
          <code class="links-endpoint">{{ row.endpoint }}</code>
        </template>
        <template #cell-has_token="{ row }">
          <UiBadge :variant="row.has_token ? 'success' : 'neutral'">
            {{
              row.has_token
                ? t("page.links.hasTokenYes")
                : t("page.links.hasTokenNo")
            }}
          </UiBadge>
        </template>
        <template #cell-test="{ row }">
          <UiBadge
            v-if="testResults[row.id]"
            :variant="testResults[row.id].ok ? 'success' : 'danger'"
          >
            {{ testResults[row.id].text }}
          </UiBadge>
          <span v-else class="links-muted">—</span>
        </template>
        <template #cell-actions="{ row }">
          <div v-if="canWrite" class="links-actions">
            <UiButton size="sm" variant="ghost" @click="openEdit(row)">
              {{ t("page.links.edit") }}
            </UiButton>
            <UiButton
              size="sm"
              variant="ghost"
              :loading="testBusy === row.id"
              :disabled="testBusy !== null"
              @click="runTest(row)"
            >
              {{
                testBusy === row.id
                  ? t("page.links.testing")
                  : t("page.links.test")
              }}
            </UiButton>
            <UiButton
              size="sm"
              variant="danger"
              :disabled="auth.isDemoAccount"
              :title="auth.isDemoAccount ? t('common.demoGuarded') : undefined"
              @click="openDelete(row)"
            >
              {{ t("page.links.delete") }}
            </UiButton>
          </div>
        </template>
      </UiTable>
    </UiCard>

    <AdminModal
      v-if="canWrite && dialog === 'create'"
      :title="t('page.links.createTitle')"
      :description="t('page.links.createDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form
        id="create-link-form"
        class="links-form"
        @submit.prevent="submitCreate"
      >
        <label class="links-field">
          <span class="links-field__label">{{ t("page.links.type") }}</span>
          <select v-model="createForm.type" class="links-select" :disabled="pending">
            <option v-for="type in LINK_TYPES" :key="type" :value="type">
              {{ typeLabel(type) }}
            </option>
          </select>
        </label>
        <UiInput
          v-model="createForm.name"
          :label="t('page.links.name')"
          :placeholder="t('page.links.namePlaceholder')"
          maxlength="64"
          :disabled="pending"
          required
        />
        <UiInput
          v-model="createForm.endpoint"
          type="url"
          :label="t('page.links.endpoint')"
          :placeholder="t('page.links.endpointPlaceholder')"
          :hint="t('page.links.endpointHint')"
          :disabled="pending"
          required
        />
        <UiInput
          v-model="createForm.token"
          type="password"
          :label="t('page.links.token')"
          :placeholder="t('page.links.tokenPlaceholder')"
          :hint="t('page.links.tokenHint')"
          autocomplete="new-password"
          :disabled="pending"
        />
        <p v-if="formError" class="links-error" role="alert">{{ formError }}</p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="create-link-form"
          variant="primary"
          :loading="pending"
        >
          {{
            pending ? t("page.links.creating") : t("page.links.createSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="canWrite && dialog === 'edit' && selected"
      :title="t('page.links.editTitle')"
      :description="t('page.links.editDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form id="edit-link-form" class="links-form" @submit.prevent="submitEdit">
        <UiInput
          v-model="editForm.name"
          :label="t('page.links.name')"
          :placeholder="t('page.links.namePlaceholder')"
          maxlength="64"
          :disabled="pending"
          required
        />
        <UiInput
          v-model="editForm.endpoint"
          type="url"
          :label="t('page.links.endpoint')"
          :placeholder="t('page.links.endpointPlaceholder')"
          :hint="t('page.links.endpointHint')"
          :disabled="pending"
          required
        />
        <UiInput
          v-model="editForm.token"
          type="password"
          :label="t('page.links.token')"
          :placeholder="t('page.links.tokenEditPlaceholder')"
          :hint="t('page.links.tokenEditHint')"
          autocomplete="new-password"
          :disabled="pending"
        />
        <p v-if="formError" class="links-error" role="alert">{{ formError }}</p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="edit-link-form"
          variant="primary"
          :loading="pending"
        >
          {{ pending ? t("page.links.saving") : t("page.links.editSubmit") }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="canWrite && dialog === 'delete' && selected"
      :title="t('page.links.deleteTitle')"
      :description="
        t('page.links.deleteDescription', { name: selected.name })
      "
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <p class="links-note">{{ t("page.links.deleteWarning") }}</p>
      <p v-if="formError" class="links-error" role="alert">{{ formError }}</p>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton variant="danger" :loading="pending" @click="submitDelete">
          {{ pending ? t("page.links.deleting") : t("page.links.deleteSubmit") }}
        </UiButton>
      </template>
    </AdminModal>
  </section>
</template>

<style scoped>
.links-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
}

.links-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.links-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.links-description {
  margin: var(--space-1) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.links-note {
  margin: 0;
  color: var(--fg-subtle);
  font-size: 12px;
  line-height: 1.5;
}

.links-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}

.links-name {
  font-weight: 500;
}

.links-endpoint {
  padding: 1px var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  font-family: var(--font-mono);
  font-size: 12px;
  word-break: break-all;
}

.links-muted {
  color: var(--fg-subtle);
  font-size: 12px;
}

.links-actions {
  display: inline-flex;
  justify-content: flex-end;
  gap: var(--space-1);
}

.links-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.links-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.links-field__label {
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
}

.links-select {
  width: 100%;
  min-height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
}

.links-select:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}

.links-select:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
</style>
