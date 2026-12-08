<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { api } from "../api/client";
import { apiErrorMessage } from "../api/error-message";
import { useAuthStore } from "../stores/auth";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiTable from "../ui/UiTable.vue";
import type { UiTableColumn } from "../ui/types";

type TrustMode = "auto" | "confirm";
type TrustSource = "default" | "tenant";

/**
 * One row of the effective trust map. `source` is inferred by comparing the
 * effective mode from `trust.get` with the catalog's built-in default: the
 * worker API exposes the merged map, not the raw override rows, so an
 * explicit override that happens to equal the default reads as "default".
 */
interface TrustRow {
  action: string;
  defaultMode: TrustMode;
  currentMode: TrustMode;
  source: TrustSource;
}

interface CatalogEntry {
  name: string;
  trustDefault: TrustMode;
  /** Token-only trust is moot for session-only actions. */
  sessionOnly: boolean;
}

interface TrustGetResult {
  policies: Record<string, TrustMode>;
}

interface RowError {
  action: string;
  message: string;
}

const { t, te } = useI18n();
const auth = useAuthStore();

/** `trust.get` is readable by every authenticated role; writes are admin-only. */
const canRead = computed(() => auth.role !== null);
const canWrite = computed(() => auth.role === "tenant_admin");

const catalog = ref<CatalogEntry[]>([]);
const policies = ref<Record<string, TrustMode>>({});
const loading = ref(false);
const loadError = ref<string | null>(null);

const pendingAction = ref<string | null>(null);
const rowError = ref<RowError | null>(null);

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

function modeLabel(mode: TrustMode): string {
  return t(`page.trust.mode.${mode}`);
}

function sourceLabel(source: TrustSource): string {
  return t(`page.trust.source.${source}`);
}

const rows = computed<TrustRow[]>(() =>
  catalog.value
    .filter((entry) => !entry.sessionOnly)
    .map((entry): TrustRow => {
      const currentMode = policies.value[entry.name] ?? entry.trustDefault;
      return {
        action: entry.name,
        defaultMode: entry.trustDefault,
        currentMode,
        source: currentMode === entry.trustDefault ? "default" : "tenant",
      };
    })
    .sort((a, b) => a.action.localeCompare(b.action)),
);

const columns = computed<UiTableColumn<TrustRow>[]>(() => {
  const base: UiTableColumn<TrustRow>[] = [
    { key: "action", label: t("page.trust.columns.action") },
    {
      key: "defaultMode",
      label: t("page.trust.columns.defaultMode"),
      width: "130px",
    },
    {
      key: "currentMode",
      label: t("page.trust.columns.currentMode"),
      width: "130px",
    },
    {
      key: "source",
      label: t("page.trust.columns.source"),
      width: "120px",
    },
  ];
  if (canWrite.value) {
    base.push({
      key: "actions",
      label: t("common.actions"),
      width: "140px",
      align: "right",
    });
  }
  return base;
});

async function loadTrust(): Promise<void> {
  if (!canRead.value) return;
  loading.value = true;
  loadError.value = null;
  try {
    // The effective map comes from trust.get; the catalog supplies each
    // action's built-in default and the full action list (including trust.set).
    const [trust, actions] = await Promise.all([
      api<TrustGetResult>("/api/actions/trust.get", {
        method: "POST",
        body: "{}",
      }),
      api<CatalogEntry[]>("/api/actions-catalog"),
    ]);
    policies.value = trust.policies;
    catalog.value = actions;
  } catch (cause) {
    loadError.value = messageFor(cause);
  } finally {
    loading.value = false;
  }
}

onMounted(loadTrust);

async function toggleMode(row: TrustRow): Promise<void> {
  if (!canWrite.value || auth.isDemoAccount || pendingAction.value !== null) {
    return;
  }

  const next: TrustMode = row.currentMode === "auto" ? "confirm" : "auto";
  pendingAction.value = row.action;
  rowError.value = null;
  try {
    await api<{ ok: true }>("/api/actions/trust.set", {
      method: "POST",
      body: JSON.stringify({ action: row.action, mode: next }),
    });
    // trust.set returns just `{ ok: true }`; fold the new mode into the local
    // map instead of refetching the whole catalog + policy map.
    policies.value = { ...policies.value, [row.action]: next };
  } catch (cause) {
    rowError.value = { action: row.action, message: messageFor(cause) };
  } finally {
    pendingAction.value = null;
  }
}
</script>

<template>
  <section class="trust-page">
    <header class="trust-header">
      <div>
        <h1 class="trust-title">{{ t("page.trust.title") }}</h1>
        <p class="trust-description">{{ t("page.trust.description") }}</p>
      </div>
    </header>

    <p v-if="!canRead" class="trust-note">{{ t("page.trust.noAccess") }}</p>
    <p v-else-if="!canWrite" class="trust-note">
      {{ t("page.trust.readOnlyNote") }}
    </p>

    <p v-if="loadError" class="trust-error" role="alert">{{ loadError }}</p>

    <UiCard v-if="canRead && !loadError" padding="none">
      <UiTable
        :columns="columns"
        :rows="rows"
        row-key="action"
        :loading="loading"
        :empty-text="t('page.trust.empty')"
      >
        <template #cell-action="{ row }">
          <div class="trust-action-cell">
            <code class="trust-action">{{ row.action }}</code>
            <span v-if="row.currentMode === 'confirm'" class="trust-hint">
              {{ t("page.trust.confirmHint") }}
            </span>
          </div>
        </template>
        <template #cell-defaultMode="{ row }">
          <UiBadge
            :variant="row.defaultMode === 'confirm' ? 'warning' : 'neutral'"
          >
            {{ modeLabel(row.defaultMode) }}
          </UiBadge>
        </template>
        <template #cell-currentMode="{ row }">
          <UiBadge
            :variant="row.currentMode === 'confirm' ? 'warning' : 'neutral'"
          >
            {{ modeLabel(row.currentMode) }}
          </UiBadge>
        </template>
        <template #cell-source="{ row }">
          <UiBadge :variant="row.source === 'tenant' ? 'accent' : 'neutral'">
            {{ sourceLabel(row.source) }}
          </UiBadge>
        </template>
        <template #cell-actions="{ row }">
          <UiButton
            size="sm"
            variant="ghost"
            :loading="pendingAction === row.action"
            :disabled="
              auth.isDemoAccount ||
              (pendingAction !== null && pendingAction !== row.action)
            "
            :title="auth.isDemoAccount ? t('common.demoGuarded') : undefined"
            @click="toggleMode(row)"
          >
            {{
              pendingAction === row.action
                ? t("page.trust.updating")
                : row.currentMode === "auto"
                  ? t("page.trust.setConfirm")
                  : t("page.trust.setAuto")
            }}
          </UiButton>
        </template>
      </UiTable>
    </UiCard>

    <p v-if="rowError" class="trust-error" role="alert">
      {{
        t("page.trust.updateFailed", {
          action: rowError.action,
          message: rowError.message,
        })
      }}
    </p>
  </section>
</template>

<style scoped>
.trust-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
}

.trust-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.trust-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.trust-description {
  margin: var(--space-1) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.trust-note {
  margin: 0;
  color: var(--fg-subtle);
  font-size: 12px;
  line-height: 1.5;
}

.trust-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}

.trust-action-cell {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.trust-action {
  padding: 1px var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  font-family: var(--font-mono);
  font-size: 12px;
  word-break: break-all;
}

.trust-hint {
  color: var(--fg-subtle);
  font-size: 12px;
  line-height: 1.5;
}
</style>
