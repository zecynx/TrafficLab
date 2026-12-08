<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
import { api } from "../../api/client";
import { apiErrorMessage } from "../../api/error-message";
import AdminModal from "../../components/AdminModal.vue";
import SecretReveal from "../../components/SecretReveal.vue";
import { useAuthStore, type UserRole } from "../../stores/auth";
import UiBadge from "../../ui/UiBadge.vue";
import UiButton from "../../ui/UiButton.vue";
import UiInput from "../../ui/UiInput.vue";
import UiSelect from "../../ui/UiSelect.vue";
import UiTable from "../../ui/UiTable.vue";
import type { UiTableColumn } from "../../ui/types";
import { formatDateTime } from "../../utils/datetime";

interface Member {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  status: "active" | "disabled";
  createdAt: string;
}

interface InviteResult {
  id: string;
  email: string;
  name: string;
  role: Exclude<UserRole, "tenant_admin">;
  initialPassword: string;
}

interface SecretState {
  title: string;
  description: string;
  label: string;
  value: string;
}

type Dialog = "invite" | "edit" | "reset" | "disable" | null;

const { t, te } = useI18n();
const auth = useAuthStore();

const members = ref<Member[]>([]);
const loading = ref(false);
const loadError = ref<string | null>(null);

const dialog = ref<Dialog>(null);
const selected = ref<Member | null>(null);
const pending = ref(false);
const formError = ref<string | null>(null);
const inviteForm = reactive<{
  name: string;
  email: string;
  role: "experimenter" | "viewer";
}>({ name: "", email: "", role: "viewer" });
const editForm = reactive<{
  name: string;
  role: UserRole;
  status: "active" | "disabled";
}>({ name: "", role: "viewer", status: "active" });
const secret = ref<SecretState | null>(null);

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

async function loadMembers(): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    members.value = await api<Member[]>("/api/actions/member.list", {
      method: "POST",
      body: "{}",
    });
  } catch (cause) {
    loadError.value = messageFor(cause);
  } finally {
    loading.value = false;
  }
}

const columns = computed<UiTableColumn<Member>[]>(() => [
  { key: "name", label: t("page.members.columns.name") },
  { key: "email", label: t("page.members.columns.email") },
  {
    key: "role",
    label: t("page.members.columns.role"),
    formatter: (row) => t(`layout.role.${row.role}`),
  },
  { key: "status", label: t("page.members.columns.status"), width: "100px" },
  {
    key: "createdAt",
    label: t("page.members.columns.createdAt"),
    formatter: (row) => formatDateTime(row.createdAt),
  },
  {
    key: "actions",
    label: t("common.actions"),
    align: "right",
    width: "260px",
  },
]);

function openInvite(): void {
  if (auth.isDemoAccount) return;
  inviteForm.name = "";
  inviteForm.email = "";
  inviteForm.role = "viewer";
  formError.value = null;
  dialog.value = "invite";
}

function openEdit(member: Member): void {
  if (auth.isDemoAccount) return;
  selected.value = member;
  editForm.name = member.name;
  editForm.role = member.role;
  editForm.status = member.status;
  formError.value = null;
  dialog.value = "edit";
}

function openReset(member: Member): void {
  if (auth.isDemoAccount) return;
  selected.value = member;
  formError.value = null;
  dialog.value = "reset";
}

function openDisable(member: Member): void {
  if (auth.isDemoAccount) return;
  selected.value = member;
  formError.value = null;
  dialog.value = "disable";
}

function closeDialog(): void {
  if (pending.value) return;
  dialog.value = null;
  selected.value = null;
  formError.value = null;
}

async function submitInvite(): Promise<void> {
  if (pending.value) return;
  pending.value = true;
  formError.value = null;
  try {
    const result = await api<InviteResult>("/api/actions/member.invite", {
      method: "POST",
      body: JSON.stringify({
        name: inviteForm.name.trim(),
        email: inviteForm.email.trim(),
        role: inviteForm.role,
      }),
    });
    dialog.value = null;
    secret.value = {
      title: t("page.members.inviteSuccessTitle"),
      description: t("page.members.inviteSuccessDescription", {
        name: result.name,
      }),
      label: t("page.members.initialPasswordLabel"),
      value: result.initialPassword,
    };
    await loadMembers();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function submitEdit(): Promise<void> {
  if (pending.value || selected.value === null) return;
  const member = selected.value;
  pending.value = true;
  formError.value = null;
  try {
    await api<Member>("/api/actions/member.update", {
      method: "POST",
      body: JSON.stringify({
        id: member.id,
        name: editForm.name.trim(),
        role: editForm.role,
        status: editForm.status,
      }),
    });
    dialog.value = null;
    selected.value = null;
    await loadMembers();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function submitReset(): Promise<void> {
  if (pending.value || selected.value === null) return;
  const member = selected.value;
  pending.value = true;
  formError.value = null;
  try {
    const result = await api<{ initialPassword: string }>(
      "/api/actions/member.resetPassword",
      { method: "POST", body: JSON.stringify({ id: member.id }) },
    );
    dialog.value = null;
    selected.value = null;
    secret.value = {
      title: t("page.members.resetSuccessTitle"),
      description: t("page.members.resetSuccessDescription", {
        name: member.name,
      }),
      label: t("page.members.initialPasswordLabel"),
      value: result.initialPassword,
    };
    await loadMembers();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function submitDisable(): Promise<void> {
  if (pending.value || selected.value === null) return;
  pending.value = true;
  formError.value = null;
  try {
    await api<{ ok: true }>("/api/actions/member.disable", {
      method: "POST",
      body: JSON.stringify({ id: selected.value.id }),
    });
    dialog.value = null;
    selected.value = null;
    await loadMembers();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

onMounted(loadMembers);
</script>

<template>
  <section class="admin-page">
    <header class="admin-header">
      <div>
        <h1 class="admin-title">{{ t("page.members.title") }}</h1>
        <p class="admin-description">
          {{ t("page.members.description") }}
        </p>
      </div>
      <UiButton
        variant="primary"
        :disabled="auth.isDemoAccount"
        :title="auth.isDemoAccount ? t('common.demoGuarded') : undefined"
        @click="openInvite"
      >
        {{ t("page.members.invite") }}
      </UiButton>
    </header>

    <p v-if="loadError" class="admin-error" role="alert">{{ loadError }}</p>

    <UiTable
      :columns="columns"
      :rows="members"
      row-key="id"
      :loading="loading"
      :empty-text="t('page.members.empty')"
    >
      <template #cell-status="{ row }">
        <UiBadge :variant="row.status === 'active' ? 'success' : 'danger'">
          {{
            row.status === "active"
              ? t("page.members.statusActive")
              : t("page.members.statusDisabled")
          }}
        </UiBadge>
      </template>
      <template #cell-actions="{ row }">
        <div class="admin-row-actions">
          <UiButton
            size="sm"
            variant="ghost"
            :disabled="auth.isDemoAccount"
            :title="auth.isDemoAccount ? t('common.demoGuarded') : undefined"
            @click="openEdit(row)"
          >
            {{ t("page.members.edit") }}
          </UiButton>
          <UiButton
            size="sm"
            variant="ghost"
            :disabled="auth.isDemoAccount"
            :title="auth.isDemoAccount ? t('common.demoGuarded') : undefined"
            @click="openReset(row)"
          >
            {{ t("page.members.reset") }}
          </UiButton>
          <UiButton
            size="sm"
            variant="danger"
            :disabled="
              row.status !== 'active' ||
              row.id === auth.user?.id ||
              auth.isDemoAccount
            "
            :title="auth.isDemoAccount ? t('common.demoGuarded') : undefined"
            @click="openDisable(row)"
          >
            {{ t("page.members.disable") }}
          </UiButton>
        </div>
      </template>
    </UiTable>

    <AdminModal
      v-if="dialog === 'invite'"
      :title="t('page.members.inviteTitle')"
      :description="t('page.members.inviteDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form id="invite-member-form" class="admin-form" @submit.prevent="submitInvite">
        <UiInput
          v-model="inviteForm.name"
          :label="t('page.members.name')"
          :placeholder="t('page.members.namePlaceholder')"
          autocomplete="name"
          :disabled="pending"
          required
        />
        <UiInput
          v-model="inviteForm.email"
          type="email"
          :label="t('page.members.email')"
          :placeholder="t('page.members.emailPlaceholder')"
          autocomplete="email"
          :disabled="pending"
          required
        />
        <label class="admin-field">
          <span class="admin-field__label">{{ t("page.members.role") }}</span>
          <select v-model="inviteForm.role" class="admin-select" :disabled="pending">
            <option value="experimenter">
              {{ t("layout.role.experimenter") }}
            </option>
            <option value="viewer">{{ t("layout.role.viewer") }}</option>
          </select>
        </label>
        <p v-if="formError" class="admin-error" role="alert">{{ formError }}</p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="invite-member-form"
          variant="primary"
          :loading="pending"
        >
          {{
            pending ? t("page.members.inviting") : t("page.members.inviteSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="dialog === 'edit'"
      :title="t('page.members.editTitle')"
      :description="t('page.members.editDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form id="edit-member-form" class="admin-form" @submit.prevent="submitEdit">
        <UiInput
          v-model="editForm.name"
          :label="t('page.members.name')"
          :placeholder="t('page.members.namePlaceholder')"
          autocomplete="name"
          :disabled="pending"
          required
        />
        <UiSelect
          v-model="editForm.role"
          :label="t('page.members.role')"
          :disabled="pending"
        >
          <option value="tenant_admin">
            {{ t("page.members.roleOptions.tenant_admin") }}
          </option>
          <option value="experimenter">
            {{ t("page.members.roleOptions.experimenter") }}
          </option>
          <option value="viewer">
            {{ t("page.members.roleOptions.viewer") }}
          </option>
        </UiSelect>
        <UiSelect
          v-model="editForm.status"
          :label="t('page.members.editStatus')"
          :disabled="pending"
        >
          <option value="active">
            {{ t("page.members.statusOptions.active") }}
          </option>
          <option
            v-if="selected?.id !== auth.user?.id"
            value="disabled"
          >
            {{ t("page.members.statusOptions.disabled") }}
          </option>
        </UiSelect>
        <p v-if="formError" class="admin-error" role="alert">{{ formError }}</p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="edit-member-form"
          variant="primary"
          :loading="pending"
        >
          {{
            pending
              ? t("page.members.editSaving")
              : t("page.members.editSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="dialog === 'reset'"
      :title="t('page.members.resetTitle')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <p class="admin-confirm">
        {{
          t("page.members.resetDescription", { name: selected?.name ?? "" })
        }}
      </p>
      <p v-if="formError" class="admin-error" role="alert">{{ formError }}</p>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton variant="primary" :loading="pending" @click="submitReset">
          {{ pending ? t("page.members.resetting") : t("page.members.resetSubmit") }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="dialog === 'disable'"
      :title="t('page.members.disableTitle')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <p class="admin-confirm">
        {{
          t("page.members.disableDescription", { name: selected?.name ?? "" })
        }}
      </p>
      <p v-if="formError" class="admin-error" role="alert">{{ formError }}</p>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton variant="danger" :loading="pending" @click="submitDisable">
          {{
            pending
              ? t("page.members.disabling")
              : t("page.members.disableSubmit")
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
