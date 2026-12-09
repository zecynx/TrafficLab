<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { api } from "../api/client";
import { apiErrorMessage } from "../api/error-message";
import UiBadge from "../ui/UiBadge.vue";
import UiCard from "../ui/UiCard.vue";
import UiSelect from "../ui/UiSelect.vue";
import UiTable from "../ui/UiTable.vue";
import type { UiTableColumn } from "../ui/types";
import {
  formatCi,
  formatMissingRate,
  sliceStatusLabelKey,
} from "../utils/slice-format";
import {
  buildSliceRows,
  UNKNOWN_DIMENSION_VALUE,
  type SliceRow,
} from "../utils/slice-rows";
import type {
  SliceAggregation,
  SliceDimension,
  SliceReport,
  SliceStatus,
} from "../utils/slice-types";

const props = defineProps<{
  experimentId: string;
  primaryMetricId: string | null;
}>();

const { t, te } = useI18n();

const DIMENSIONS: SliceDimension[] = [
  "device",
  "market",
  "category_l1",
  "intent_type",
];

const dimension = ref<SliceDimension>("device");
const report = ref<SliceReport | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);

/**
 * Monotonic request id: a slow response for an older dimension must never
 * overwrite the data of a newer selection.
 */
let requestSeq = 0;

async function loadSlices(): Promise<void> {
  const seq = ++requestSeq;
  loading.value = true;
  error.value = null;
  try {
    const payload = await api<SliceReport>("/api/actions/report.slices", {
      method: "POST",
      body: JSON.stringify({
        experiment_id: props.experimentId,
        dimension: dimension.value,
        metric_ids: props.primaryMetricId ? [props.primaryMetricId] : undefined,
      }),
    });
    if (seq !== requestSeq) return;
    report.value = payload;
  } catch (cause) {
    if (seq !== requestSeq) return;
    report.value = null;
    error.value = apiErrorMessage(cause, t, te);
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

function setDimension(value: string): void {
  dimension.value = value as SliceDimension;
}

watch(
  [() => props.experimentId, dimension, () => props.primaryMetricId],
  () => {
    void loadSlices();
  },
  { immediate: true },
);

const rows = computed<SliceRow[]>(() => {
  const payload = report.value;
  if (payload === null) return [];
  return buildSliceRows(payload, props.primaryMetricId);
});

const columns = computed<UiTableColumn<SliceRow>[]>(() => [
  {
    key: "value",
    label: t("page.sliceExplorer.value"),
  },
  {
    key: "n",
    label: t("page.sliceExplorer.n"),
    width: "90px",
    align: "right",
  },
  {
    key: "variant",
    label: t("page.sliceExplorer.variant"),
    width: "130px",
  },
  {
    key: "control",
    label: t("page.sliceExplorer.control"),
    width: "120px",
    align: "right",
  },
  {
    key: "variantValue",
    label: t("page.sliceExplorer.variantValue"),
    width: "120px",
    align: "right",
  },
  {
    key: "uplift",
    label: t("page.sliceExplorer.uplift"),
    width: "110px",
    align: "right",
  },
  {
    key: "ci",
    label: t("page.sliceExplorer.ci"),
    width: "150px",
    align: "right",
  },
  {
    key: "pValue",
    label: t("page.sliceExplorer.pValue"),
    width: "100px",
    align: "right",
  },
  {
    key: "status",
    label: t("page.sliceExplorer.status"),
    width: "120px",
  },
]);

const dataQuality = computed(() => report.value?.data_quality ?? null);

/** Rate values are proportions; count/mean values are plain numbers. */
function formatMetricValue(
  value: number | null,
  aggregation: SliceAggregation | null,
): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (aggregation === "rate") return `${Math.round(value * 10_000) / 100}%`;
  return String(Math.round(value * 10_000) / 10_000);
}

function formatSignedPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const percent = Math.round(value * 10_000) / 100;
  return `${percent > 0 ? "+" : ""}${percent}%`;
}

/**
 * The column is explicitly relative, so a missing relative uplift stays
 * missing instead of falling back to an absolute delta.
 */
function formatUplift(row: SliceRow): string {
  if (row.upliftRel !== null && Number.isFinite(row.upliftRel)) {
    return formatSignedPercent(row.upliftRel);
  }
  return "—";
}

function formatPValue(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return value < 0.0001 ? "<0.0001" : value.toFixed(4);
}

function statusVariant(
  status: SliceStatus,
): "success" | "warning" | "danger" {
  if (status === "ok") return "success";
  if (status === "srm_breached") return "danger";
  return "warning";
}

const REASON_LABEL_KEYS = {
  no_data: "page.sliceExplorer.reasons.no_data",
  small_sample: "page.sliceExplorer.reasons.small_sample",
  srm_breached: "page.sliceExplorer.reasons.srm_breached",
  no_primary_metric: "page.sliceExplorer.reasons.no_primary_metric",
} as const;

/** Map stable reason codes to localized labels; unknown codes stay raw. */
function reasonLabel(reason: string): string {
  const key = REASON_LABEL_KEYS[reason as keyof typeof REASON_LABEL_KEYS];
  return key === undefined ? reason : t(key);
}

function badgeTitle(row: SliceRow): string | undefined {
  if (row.reasons.length === 0) return undefined;
  return row.reasons.map(reasonLabel).join(", ");
}
</script>

<template>
  <section class="slice-explorer">
    <div class="slice-explorer__head">
      <div class="slice-explorer__heading">
        <h3 class="slice-explorer__title">
          {{ t("page.sliceExplorer.title") }}
        </h3>
        <p class="slice-explorer__description">
          {{ t("page.sliceExplorer.description") }}
        </p>
      </div>
      <UiSelect
        class="slice-explorer__dimension"
        :model-value="dimension"
        :label="t('page.sliceExplorer.dimension')"
        @update:model-value="setDimension"
      >
        <option v-for="item in DIMENSIONS" :key="item" :value="item">
          {{ t(`page.sliceExplorer.dimensions.${item}`) }}
        </option>
      </UiSelect>
    </div>

    <p v-if="error" class="slice-explorer__error" role="alert">
      {{ error }}
    </p>

    <UiTable
      :columns="columns"
      :rows="rows"
      row-key="key"
      :loading="loading"
      :empty-text="t('page.sliceExplorer.empty')"
    >
      <template #loading>
        {{ t("page.sliceExplorer.loading") }}
      </template>
      <template #cell-value="{ row }">
        <code class="slice-explorer__value">
          {{
            row.value === UNKNOWN_DIMENSION_VALUE
              ? t("page.sliceExplorer.unknownValue")
              : row.value
          }}
        </code>
      </template>
      <template #cell-n="{ row }">
        <span class="slice-explorer__mono">{{ row.n }}</span>
      </template>
      <template #cell-variant="{ row }">
        <code v-if="row.variantKey" class="slice-explorer__variant">
          {{ row.variantKey }}
        </code>
        <span v-else class="slice-explorer__muted">—</span>
      </template>
      <template #cell-control="{ row }">
        <span class="slice-explorer__mono">
          {{ formatMetricValue(row.controlValue, row.aggregation) }}
        </span>
      </template>
      <template #cell-variantValue="{ row }">
        <span class="slice-explorer__mono">
          {{ formatMetricValue(row.variantValue, row.aggregation) }}
        </span>
      </template>
      <template #cell-uplift="{ row }">
        <span v-if="row.variantKey === null" class="slice-explorer__muted">
          —
        </span>
        <span v-else class="slice-explorer__mono">
          {{ formatUplift(row) }}
        </span>
      </template>
      <template #cell-ci="{ row }">
        <span class="slice-explorer__mono">
          {{ formatCi(row.ciLow, row.ciHigh) }}
        </span>
      </template>
      <template #cell-pValue="{ row }">
        <span
          class="slice-explorer__mono"
          :class="{ 'slice-explorer__mono--significant': row.significant }"
        >
          {{ formatPValue(row.pValue) }}
        </span>
      </template>
      <template #cell-status="{ row }">
        <UiBadge
          :variant="statusVariant(row.status)"
          :title="badgeTitle(row)"
        >
          {{ t(sliceStatusLabelKey(row.status)) }}
        </UiBadge>
      </template>
    </UiTable>

    <UiCard v-if="dataQuality" padding="sm" class="slice-explorer__quality">
      <div class="slice-explorer__quality-grid">
        <div class="slice-explorer__fact">
          <span class="slice-explorer__fact-label">
            {{ t("page.sliceExplorer.missingDimension") }}
          </span>
          <span class="slice-explorer__fact-value">
            {{ formatMissingRate(dataQuality.missing_dimension_rate) }}
          </span>
        </div>
        <div class="slice-explorer__fact">
          <span class="slice-explorer__fact-label">
            {{ t("page.sliceExplorer.coverage") }}
          </span>
          <UiBadge variant="warning">
            {{ t("page.sliceExplorer.coverageUnknown") }}
          </UiBadge>
        </div>
        <div class="slice-explorer__fact">
          <span class="slice-explorer__fact-label">
            {{ t("page.sliceExplorer.backfillExcluded") }}
          </span>
          <span class="slice-explorer__fact-value">
            {{ dataQuality.backfill_facts_excluded }}
          </span>
        </div>
      </div>
    </UiCard>
  </section>
</template>

<style scoped>
.slice-explorer {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-6);
  padding-top: var(--space-4);
  border-top: 1px solid var(--border);
}

.slice-explorer__head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--space-4);
}

.slice-explorer__heading {
  min-width: 0;
}

.slice-explorer__title {
  margin: 0;
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 600;
}

.slice-explorer__description {
  margin: var(--space-1) 0 0;
  color: var(--fg-subtle);
  font-size: 12px;
}

.slice-explorer__dimension {
  width: 220px;
  max-width: 100%;
}

.slice-explorer__error {
  margin: 0;
  color: var(--danger);
  font-size: 13px;
}

.slice-explorer__value,
.slice-explorer__variant {
  padding: 1px var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 12px;
}

.slice-explorer__mono {
  font-family: var(--font-mono);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.slice-explorer__mono--significant {
  color: var(--success);
  font-weight: 600;
}

.slice-explorer__muted {
  color: var(--fg-subtle);
}

.slice-explorer__quality {
  margin-top: var(--space-1);
}

.slice-explorer__quality-grid {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-4) var(--space-6);
}

.slice-explorer__fact {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.slice-explorer__fact-label {
  color: var(--fg-muted);
  font-size: 12px;
  font-weight: 500;
}

.slice-explorer__fact-value {
  font-family: var(--font-mono);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
</style>
