<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { api } from "../../api/client";
import { apiErrorMessage } from "../../api/error-message";
import UiButton from "../../ui/UiButton.vue";
import UiInput from "../../ui/UiInput.vue";
import UiTable from "../../ui/UiTable.vue";
import type { UiTableColumn } from "../../ui/types";
import { formatDateTime } from "../../utils/datetime";

interface AuditRow {
  id: string;
  userId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  detail: unknown;
  createdAt: string;
}

interface AuditResponse {
  rows: AuditRow[];
  nextCursor?: string;
}

const { t, te } = useI18n();

const rows = ref<AuditRow[]>([]);
const loading = ref(false);
const loadingMore = ref(false);
const loadError = ref<string | null>(null);

const actionInput = ref("");
const entityInput = ref("");
const appliedAction = ref("");
const appliedEntity = ref("");
const nextCursor = ref<string | null>(null);

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

function detailText(row: AuditRow): string {
  if (row.detail === null || row.detail === undefined) return "—";
  return typeof row.detail === "string" ? row.detail : JSON.stringify(row.detail);
}

async function load(reset: boolean): Promise<void> {
  if (reset) {
    loading.value = true;
    loadError.value = null;
  } else {
    loadingMore.value = true;
  }

  try {
    const params = new URLSearchParams();
    if (appliedAction.value !== "") params.set("action", appliedAction.value);
    if (appliedEntity.value !== "") params.set("entity", appliedEntity.value);
    if (!reset && nextCursor.value !== null) {
      params.set("cursor", nextCursor.value);
    }

    const query = params.toString();
    const result = await api<AuditResponse>(
      `/api/audit-logs${query === "" ? "" : `?${query}`}`,
    );

    rows.value = reset ? result.rows : [...rows.value, ...result.rows];
    nextCursor.value = result.nextCursor ?? null;
  } catch (cause) {
    loadError.value = messageFor(cause);
  } finally {
    if (reset) loading.value = false;
    else loadingMore.value = false;
  }
}

function applyFilters(): void {
  appliedAction.value = actionInput.value.trim();
  appliedEntity.value = entityInput.value.trim();
  nextCursor.value = null;
  void load(true);
}

function resetFilters(): void {
  actionInput.value = "";
  entityInput.value = "";
  appliedAction.value = "";
  appliedEntity.value = "";
  nextCursor.value = null;
  void load(true);
}

function loadMore(): void {
  if (nextCursor.value !== null && !loadingMore.value) {
    void load(false);
  }
}

const columns = computed<UiTableColumn<AuditRow>[]>(() => [
  {
    key: "createdAt",
    label: t("page.audit.columns.createdAt"),
    width: "170px",
    formatter: (row) => formatDateTime(row.createdAt),
  },
  { key: "action", label: t("page.audit.columns.action") },
  { key: "entity", label: t("page.audit.columns.entity") },
  {
    key: "entityId",
    label: t("page.audit.columns.entityId"),
    width: "180px",
  },
  {
    key: "userId",
    label: t("page.audit.columns.userId"),
    width: "150px",
  },
  { key: "detail", label: t("page.audit.columns.detail") },
]);

onMounted(() => {
  void load(true);
});
</script>

<template>
  <section class="admin-page">
    <header class="admin-header">
      <div>
        <h1 class="admin-title">{{ t("page.audit.title") }}</h1>
        <p class="admin-description">{{ t("page.audit.description") }}</p>
      </div>
    </header>

    <p v-if="loadError" class="admin-error" role="alert">{{ loadError }}</p>

    <div class="admin-toolbar">
      <div class="admin-filter">
        <UiInput
          v-model="actionInput"
          :label="t('page.audit.action')"
          :placeholder="t('page.audit.actionPlaceholder')"
          @keyup.enter="applyFilters"
        />
      </div>
      <div class="admin-filter">
        <UiInput
          v-model="entityInput"
          :label="t('page.audit.entity')"
          :placeholder="t('page.audit.entityPlaceholder')"
          @keyup.enter="applyFilters"
        />
      </div>
      <UiButton variant="primary" @click="applyFilters">
        {{ t("page.audit.apply") }}
      </UiButton>
      <UiButton variant="ghost" @click="resetFilters">
        {{ t("page.audit.reset") }}
      </UiButton>
    </div>

    <UiTable
      :columns="columns"
      :rows="rows"
      row-key="id"
      :loading="loading"
      :empty-text="t('page.audit.empty')"
    >
      <template #cell-action="{ row }">
        <span class="admin-mono">{{ row.action }}</span>
      </template>
      <template #cell-entityId="{ row }">
        <span class="admin-mono">{{ row.entityId ?? "—" }}</span>
      </template>
      <template #cell-userId="{ row }">
        {{ row.userId ?? t("page.audit.systemUser") }}
      </template>
      <template #cell-detail="{ row }">
        <span class="admin-detail">{{ detailText(row) }}</span>
      </template>
    </UiTable>

    <div v-if="nextCursor !== null" class="admin-load-more">
      <UiButton :loading="loadingMore" @click="loadMore">
        {{
          loadingMore
            ? t("page.audit.loadingMore")
            : t("page.audit.loadMore")
        }}
      </UiButton>
    </div>
  </section>
</template>

<style scoped src="./admin.css"></style>
