<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { api } from "../api/client";
import { apiErrorMessage } from "../api/error-message";
import UiBadge from "../ui/UiBadge.vue";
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

interface ExperimentAlert {
  type: "srm_breached" | "guardrail_breached";
  text: string;
  metric_id?: string;
  variant_key?: string;
}

interface ExperimentSummary {
  id: string;
  layerId: string;
  name: string;
  status: ExperimentStatus;
  rangeStart: number;
  rangeEnd: number;
  createdAt: string;
  configVersion: number;
  variants: unknown[];
  /** Compact snapshot alerts persisted by `report.refresh`. */
  alerts?: ExperimentAlert[];
}

interface LayerSummary {
  id: string;
  name: string;
}

/** The layer bucket space is `[0, 10000)`, so 100 buckets is one percent. */
const BUCKET_COUNT = 10_000;

const { t, te } = useI18n();

const layers = ref<LayerSummary[]>([]);
const experiments = ref<ExperimentSummary[]>([]);
const selectedLayerId = ref("");
const loading = ref(false);
const loadError = ref<string | null>(null);

/** Only the newest list response may write state after a filter change. */
let requestSeq = 0;

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

async function loadLayers(): Promise<void> {
  try {
    layers.value = await api<LayerSummary[]>("/api/actions/layer.list", {
      method: "POST",
      body: "{}",
    });
  } catch {
    // The list still works with raw layer ids if the filter options fail.
    layers.value = [];
  }
}

async function loadExperiments(): Promise<void> {
  const seq = ++requestSeq;
  loading.value = true;
  loadError.value = null;
  try {
    const body =
      selectedLayerId.value === ""
        ? "{}"
        : JSON.stringify({ layer_id: selectedLayerId.value });
    const rows = await api<ExperimentSummary[]>(
      "/api/actions/experiment.list",
      { method: "POST", body },
    );
    if (seq === requestSeq) experiments.value = rows;
  } catch (cause) {
    if (seq === requestSeq) loadError.value = messageFor(cause);
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

watch(selectedLayerId, () => {
  void loadExperiments();
});

onMounted(() => {
  void Promise.all([loadLayers(), loadExperiments()]);
});

const layerNames = computed(() => {
  const names = new Map<string, string>();
  for (const layer of layers.value) names.set(layer.id, layer.name);
  return names;
});

function layerName(id: string): string {
  return layerNames.value.get(id) ?? id;
}

function trafficShare(experiment: ExperimentSummary): number {
  return (experiment.rangeEnd - experiment.rangeStart) / (BUCKET_COUNT / 100);
}

function formatPercent(value: number): string {
  return `${Math.round(value * 100) / 100}%`;
}

function rangeText(start: number, end: number): string {
  return t("page.experiments.rangeValue", { start, end });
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

function alertsOf(row: ExperimentSummary): ExperimentAlert[] {
  return row.alerts ?? [];
}

function hasAlert(
  row: ExperimentSummary,
  type: ExperimentAlert["type"],
): boolean {
  return alertsOf(row).some((alert) => alert.type === type);
}

/** Hover text keeps the full backend explanation without widening the row. */
function alertTitle(row: ExperimentSummary): string {
  return alertsOf(row)
    .map((alert) => alert.text)
    .join("\n");
}

const columns = computed<UiTableColumn<ExperimentSummary>[]>(() => [
  { key: "name", label: t("page.experiments.name") },
  {
    key: "layer",
    label: t("page.experiments.layer"),
    formatter: (row) => layerName(row.layerId),
  },
  {
    key: "status",
    label: t("page.experiments.status"),
    width: "110px",
  },
  {
    key: "alerts",
    label: t("page.experiments.alerts"),
    width: "180px",
  },
  {
    key: "trafficShare",
    label: t("page.experiments.trafficShare"),
    width: "110px",
    align: "right",
    formatter: (row) => formatPercent(trafficShare(row)),
  },
  {
    key: "range",
    label: t("page.experiments.range"),
    width: "150px",
    formatter: (row) => rangeText(row.rangeStart, row.rangeEnd),
  },
  {
    key: "variants",
    label: t("page.experiments.variants"),
    width: "90px",
    align: "right",
    formatter: (row) => String(row.variants.length),
  },
  {
    key: "configVersion",
    label: t("page.experiments.configVersion"),
    width: "100px",
    align: "right",
    formatter: (row) =>
      t("page.experiments.versionValue", { version: row.configVersion }),
  },
  {
    key: "createdAt",
    label: t("page.experiments.createdAt"),
    width: "170px",
    formatter: (row) => formatDateTime(row.createdAt),
  },
]);

const emptyText = computed(() =>
  selectedLayerId.value === ""
    ? t("page.experiments.empty")
    : t("page.experiments.noResults"),
);
</script>

<template>
  <section class="experiments-page">
    <header class="experiments-header">
      <div>
        <h1 class="experiments-title">{{ t("page.experiments.title") }}</h1>
        <p class="experiments-description">
          {{ t("page.experiments.description") }}
        </p>
      </div>
    </header>

    <UiCard padding="sm">
      <div class="experiments-filter">
        <label class="experiments-field">
          <span class="experiments-field__label">
            {{ t("page.experiments.filterLayer") }}
          </span>
          <select v-model="selectedLayerId" class="experiments-select">
            <option value="">{{ t("page.experiments.allLayers") }}</option>
            <option v-for="layer in layers" :key="layer.id" :value="layer.id">
              {{ layer.name }}
            </option>
          </select>
        </label>
        <span class="experiments-count">
          {{ t("page.experiments.count", { count: experiments.length }) }}
        </span>
      </div>
    </UiCard>

    <p v-if="loadError" class="experiments-error" role="alert">
      {{ loadError }}
    </p>

    <UiCard v-if="!loadError" padding="none">
      <UiTable
        :columns="columns"
        :rows="experiments"
        row-key="id"
        :loading="loading"
        :empty-text="emptyText"
      >
        <template #cell-name="{ row }">
          <RouterLink
            class="experiments-name"
            :to="`/experiments/${row.id}`"
          >
            {{ row.name }}
          </RouterLink>
        </template>
        <template #cell-status="{ row }">
          <UiBadge :variant="statusVariant(row.status)">
            {{ statusLabel(row.status) }}
          </UiBadge>
        </template>
        <template #cell-alerts="{ row }">
          <div
            v-if="alertsOf(row).length > 0"
            class="experiments-alerts"
            :title="alertTitle(row)"
          >
            <UiBadge
              v-if="hasAlert(row, 'srm_breached')"
              variant="danger"
            >
              {{ t("page.experiments.srmAlert") }}
            </UiBadge>
            <UiBadge
              v-if="hasAlert(row, 'guardrail_breached')"
              variant="danger"
            >
              {{ t("page.experiments.guardrailAlert") }}
            </UiBadge>
          </div>
          <span v-else class="experiments-no-alert">—</span>
        </template>
      </UiTable>
    </UiCard>
  </section>
</template>

<style scoped>
.experiments-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
}

.experiments-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.experiments-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.experiments-description {
  margin: var(--space-1) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.experiments-filter {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--space-3);
}

.experiments-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  width: 240px;
  max-width: 100%;
}

.experiments-field__label {
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
}

.experiments-select {
  width: 100%;
  min-height: 34px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
}

.experiments-select:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}

.experiments-count {
  color: var(--fg-subtle);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.experiments-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}

.experiments-name {
  font-weight: 500;
}

.experiments-alerts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
}

.experiments-no-alert {
  color: var(--fg-subtle);
}
</style>
