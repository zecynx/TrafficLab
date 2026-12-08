<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { api, ApiError, apiUrl } from "../api/client";
import { apiErrorMessage } from "../api/error-message";
import { useAuthStore } from "../stores/auth";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiTable from "../ui/UiTable.vue";
import type { UiTableColumn } from "../ui/types";
import { formatDateTime } from "../utils/datetime";

type ExperimentStatus =
  | "draft"
  | "running"
  | "paused"
  | "concluded"
  | "archived";

type DecisionType = "rollout" | "rollback" | "extend";

/** One concluded experiment as projected by `ops.summary`. */
interface RecentConclusion {
  experiment_id: string;
  name: string;
  concluded_at: string;
  decision: {
    type: DecisionType;
    variant_key?: string;
    reason: string;
  };
}

/** Pinned `ops.summary` payload (Task 1). */
interface OpsSummary {
  experiments: {
    total: number;
    by_status: Record<ExperimentStatus, number>;
  };
  layers: { total: number };
  events_today: { accepted: number };
  alerts: { active: number };
  recent_conclusions: RecentConclusion[];
}

/** `by_status` is always zero-filled for every status. */
const STATUSES: readonly ExperimentStatus[] = [
  "draft",
  "running",
  "paused",
  "concluded",
  "archived",
];

const SDK_URL =
  "https://github.com/zecynx/TrafficLab/blob/main/packages/sdk/README.md";

const { t, te } = useI18n();
const auth = useAuthStore();
const canExport = computed(
  () => auth.role === "tenant_admin" && !auth.isDemoAccount,
);

const exporting = ref(false);
const exportError = ref<string | null>(null);

const numberFormatter = new Intl.NumberFormat("zh-CN");

function formatCount(value: number): string {
  return numberFormatter.format(value);
}

const summary = ref<OpsSummary | null>(null);
const loading = ref(false);
const loadError = ref<string | null>(null);

/** Only the newest response may write state. */
let requestSeq = 0;

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

async function loadSummary(): Promise<void> {
  const seq = ++requestSeq;
  loading.value = true;
  loadError.value = null;
  try {
    const payload = await api<OpsSummary>("/api/actions/ops.summary", {
      method: "POST",
      body: "{}",
    });
    if (seq === requestSeq) summary.value = payload;
  } catch (cause) {
    if (seq === requestSeq) loadError.value = messageFor(cause);
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

onMounted(loadSummary);

/**
 * Download the tenant-wide tar.gz. The worker streams `application/gzip`; a
 * non-2xx response is still a JSON error envelope, so decode it into the same
 * `ApiError` the JSON client produces and reuse its message table.
 */
async function exportTenant(): Promise<void> {
  if (exporting.value) return;
  exporting.value = true;
  exportError.value = null;
  try {
    const response = await fetch(apiUrl("/v1/tenant/export"), {
      credentials: "same-origin",
    });
    if (!response.ok) {
      let code = `http_${response.status}`;
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body.error === "string") code = body.error;
      } catch {
        // Non-JSON error body keeps the HTTP status fallback code.
      }
      throw new ApiError(response.status, code);
    }

    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "trafficlab-export.tar.gz";
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    // Give the browser a tick to start the download before dropping the blob.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  } catch (cause) {
    exportError.value = messageFor(cause);
  } finally {
    exporting.value = false;
  }
}

function statusLabel(status: ExperimentStatus): string {
  return t(`page.layers.status.${status}`);
}

function statusVariant(
  status: ExperimentStatus,
): "neutral" | "accent" | "success" | "warning" | "danger" {
  switch (status) {
    case "running":
      return "success";
    case "draft":
      return "accent";
    case "paused":
      return "warning";
    case "concluded":
    case "archived":
      return "neutral";
  }
}

function decisionLabel(type: DecisionType): string {
  return t(`page.experimentDetail.decisionType.${type}`);
}

/** Rollout reads as good, rollback as bad, extend as in-between. */
function decisionVariant(
  type: DecisionType,
): "neutral" | "accent" | "success" | "warning" | "danger" {
  switch (type) {
    case "rollout":
      return "success";
    case "rollback":
      return "danger";
    case "extend":
      return "warning";
  }
}

const conclusionColumns = computed<UiTableColumn<RecentConclusion>[]>(() => [
  {
    key: "name",
    label: t("page.overview.columns.experiment"),
  },
  {
    key: "decision",
    label: t("page.overview.columns.decision"),
    width: "100px",
    formatter: (row) => decisionLabel(row.decision.type),
  },
  {
    key: "variant",
    label: t("page.overview.columns.variant"),
    width: "130px",
    formatter: (row) => row.decision.variant_key ?? "—",
  },
  {
    key: "reason",
    label: t("page.overview.columns.reason"),
  },
  {
    key: "concluded_at",
    label: t("page.overview.columns.concludedAt"),
    width: "170px",
    formatter: (row) => formatDateTime(row.concluded_at),
  },
]);
</script>

<template>
  <section class="overview-page">
    <header class="overview-header">
      <div>
        <h1 class="overview-title">{{ t("page.overview.title") }}</h1>
        <p class="overview-description">
          {{ t("page.overview.description") }}
        </p>
      </div>
      <UiButton
        v-if="canExport"
        variant="secondary"
        size="sm"
        :loading="exporting"
        @click="exportTenant"
      >
        {{ t("page.overview.exportAll") }}
      </UiButton>
    </header>

    <p v-if="exportError" class="overview-export-error" role="alert">
      {{ exportError }}
    </p>

    <template v-if="loadError">
      <p class="overview-error" role="alert">{{ loadError }}</p>
      <UiButton size="sm" variant="ghost" @click="loadSummary">
        {{ t("common.retry") }}
      </UiButton>
    </template>

    <p v-else-if="loading || summary === null" class="overview-state">
      {{ t("common.loading") }}
    </p>

    <template v-else-if="summary.experiments.total === 0">
      <UiCard
        :title="t('page.overview.empty.title')"
        :description="t('page.overview.empty.description')"
      >
        <div class="overview-empty">
          <p class="overview-empty__body">
            {{ t("page.overview.empty.body") }}
          </p>
          <div class="overview-empty__actions">
            <RouterLink
              class="overview-empty__cta overview-empty__cta--primary"
              to="/layers"
            >
              {{ t("page.overview.empty.layers") }}
            </RouterLink>
            <RouterLink class="overview-empty__cta" to="/playground">
              {{ t("page.overview.empty.playground") }}
            </RouterLink>
            <a
              class="overview-empty__cta"
              :href="SDK_URL"
              target="_blank"
              rel="noopener"
            >
              {{ t("page.overview.empty.sdk") }}
            </a>
          </div>
          <p class="overview-empty__hint">
            {{ t("page.overview.empty.hint") }}
          </p>
        </div>
      </UiCard>
    </template>

    <template v-else>
      <div class="overview-kpis">
        <article class="overview-kpi">
          <span class="overview-kpi__label">
            {{ t("page.overview.kpis.experiments") }}
          </span>
          <span class="overview-kpi__value">
            {{ formatCount(summary.experiments.total) }}
          </span>
        </article>

        <article class="overview-kpi">
          <span class="overview-kpi__label">
            {{ t("page.overview.kpis.layers") }}
          </span>
          <span class="overview-kpi__value">
            {{ formatCount(summary.layers.total) }}
          </span>
        </article>

        <article class="overview-kpi">
          <span class="overview-kpi__label">
            {{ t("page.overview.kpis.eventsToday") }}
          </span>
          <span class="overview-kpi__value">
            {{ formatCount(summary.events_today.accepted) }}
          </span>
          <span class="overview-kpi__hint">
            {{ t("page.overview.eventsHint") }}
          </span>
        </article>

        <article
          class="overview-kpi"
          :class="{ 'overview-kpi--alert': summary.alerts.active > 0 }"
        >
          <span class="overview-kpi__label">
            {{ t("page.overview.kpis.activeAlerts") }}
          </span>
          <span class="overview-kpi__value">
            {{ formatCount(summary.alerts.active) }}
          </span>
          <span class="overview-kpi__hint">
            {{ t("page.overview.alertsHint") }}
          </span>
        </article>
      </div>

      <UiCard
        :title="t('page.overview.statusTitle')"
        :description="t('page.overview.statusDescription')"
      >
        <div class="overview-status-grid">
          <div
            v-for="status in STATUSES"
            :key="status"
            class="overview-status"
          >
            <span class="overview-status__count">
              {{ formatCount(summary.experiments.by_status[status]) }}
            </span>
            <UiBadge :variant="statusVariant(status)">
              {{ statusLabel(status) }}
            </UiBadge>
          </div>
        </div>
      </UiCard>

      <UiCard
        :title="t('page.overview.conclusionsTitle')"
        :description="t('page.overview.conclusionsDescription')"
      >
        <UiTable
          :columns="conclusionColumns"
          :rows="summary.recent_conclusions"
          row-key="experiment_id"
          :empty-text="t('page.overview.conclusionsEmpty')"
        >
          <template #cell-name="{ row }">
            <RouterLink
              class="overview-conclusion-name"
              :to="`/experiments/${row.experiment_id}`"
            >
              {{ row.name }}
            </RouterLink>
          </template>
          <template #cell-decision="{ row }">
            <UiBadge :variant="decisionVariant(row.decision.type)">
              {{ decisionLabel(row.decision.type) }}
            </UiBadge>
          </template>
          <template #cell-variant="{ row }">
            <code v-if="row.decision.variant_key" class="overview-variant">
              {{ row.decision.variant_key }}
            </code>
            <span v-else class="overview-muted">—</span>
          </template>
          <template #cell-reason="{ row }">
            <span class="overview-reason">{{ row.decision.reason }}</span>
          </template>
        </UiTable>
      </UiCard>
    </template>
  </section>
</template>

<style scoped>
.overview-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
}

.overview-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.overview-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.overview-description {
  margin: var(--space-1) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.overview-export-error {
  margin: 0;
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  color: var(--danger);
  font-size: 13px;
}

.overview-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--space-3);
}

.overview-kpi {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-4) var(--space-6);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-sm);
}

.overview-kpi__label {
  color: var(--fg-muted);
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0.02em;
}

.overview-kpi__value {
  color: var(--fg);
  font-size: 28px;
  font-weight: 600;
  line-height: 1.1;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
}

.overview-kpi--alert .overview-kpi__value {
  color: var(--danger);
}

.overview-kpi__hint {
  margin-top: var(--space-1);
  color: var(--fg-subtle);
  font-size: 12px;
  line-height: 1.4;
}

.overview-empty {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.overview-empty__body {
  margin: 0;
  color: var(--fg);
  font-size: 13px;
  font-weight: 500;
}

.overview-empty__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.overview-empty__cta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  padding: 0 var(--space-4);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  color: var(--fg);
  font-size: 13px;
  font-weight: 500;
  transition:
    background var(--transition),
    border-color var(--transition),
    color var(--transition);
}

.overview-empty__cta:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--fg);
  text-decoration: none;
}

.overview-empty__cta--primary {
  border-color: var(--accent-fill);
  background: var(--accent-fill);
  color: var(--on-accent);
}

.overview-empty__cta--primary:hover {
  border-color: var(--accent-fill-hover);
  background: var(--accent-fill-hover);
  color: var(--on-accent);
}

.overview-empty__hint {
  margin: 0;
  color: var(--fg-subtle);
  font-size: 12px;
  line-height: 1.5;
}

.overview-status-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: var(--space-3);
}

.overview-status {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
}

.overview-status__count {
  color: var(--fg);
  font-size: 22px;
  font-weight: 600;
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
}

.overview-conclusion-name {
  font-weight: 500;
}

.overview-variant {
  padding: 1px var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  font-family: var(--font-mono);
  font-size: 12px;
}

.overview-reason {
  display: block;
  max-width: 420px;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.overview-muted {
  color: var(--fg-subtle);
  font-size: 12px;
}

.overview-state {
  margin: 0;
  padding: var(--space-8) 0;
  color: var(--fg-muted);
  font-size: 13px;
  text-align: center;
}

.overview-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}
</style>
