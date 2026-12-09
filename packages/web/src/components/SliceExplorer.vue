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
import type {
  SliceAggregation,
  SliceDimension,
  SliceMetricComparison,
  SliceReport,
  SliceStatus,
  SliceValueResult,
  SliceVariantResult,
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

/** Reserved core value for facts whose dimension could not be resolved. */
const UNKNOWN_DIMENSION_VALUE = "__unknown__";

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

/** One table row: a slice value × one non-control variant. */
interface SliceRow {
  key: string;
  value: string;
  n: number;
  variantKey: string | null;
  controlValue: number | null;
  variantValue: number | null;
  upliftRel: number | null;
  upliftAbs: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  pValue: number | null;
  significant: boolean;
  status: SliceStatus;
  reasons: string[];
  aggregation: SliceAggregation | null;
}

/**
 * The report is requested with the primary metric id, so that metric is the
 * one to show. Fall back to the variant's own primary metric, then its first
 * metric, when the request was not narrowed.
 */
function pickMetric(
  variant: SliceVariantResult | null,
): SliceMetricComparison | null {
  if (variant === null) return null;
  const requestedId = props.primaryMetricId;
  if (requestedId !== null) {
    const requested = variant.metrics.find(
      (metric) => metric.metric_id === requestedId,
    );
    if (requested !== undefined) return requested;
  }
  return (
    variant.metrics.find((metric) => metric.is_primary) ??
    variant.metrics[0] ??
    null
  );
}

function buildRow(
  slice: SliceValueResult,
  variant: SliceVariantResult | null,
): SliceRow {
  const metric = pickMetric(variant);
  const isTreatment = variant !== null && !variant.is_control;
  return {
    key: `${slice.value}:${variant?.variant_key ?? "__none__"}`,
    value:
      slice.value === UNKNOWN_DIMENSION_VALUE
        ? t("page.sliceExplorer.unknownValue")
        : slice.value,
    n: slice.n,
    variantKey: isTreatment ? variant.variant_key : null,
    controlValue: metric?.control_value ?? null,
    variantValue: isTreatment ? (metric?.variant_value ?? null) : null,
    upliftRel: isTreatment ? (metric?.uplift_rel ?? null) : null,
    upliftAbs: isTreatment ? (metric?.uplift_abs ?? null) : null,
    ciLow: isTreatment ? (metric?.ci_low ?? null) : null,
    ciHigh: isTreatment ? (metric?.ci_high ?? null) : null,
    pValue: isTreatment ? (metric?.p_value ?? null) : null,
    significant: isTreatment ? (metric?.significant ?? false) : false,
    status: slice.status,
    reasons: slice.insufficient_reasons,
    aggregation: metric?.aggregation ?? null,
  };
}

/**
 * R8: experiments may have several non-control variants, so emit one row per
 * slice value × non-control variant. A slice with no treatment variant still
 * gets one row with the variant columns blank.
 */
const rows = computed<SliceRow[]>(() => {
  const payload = report.value;
  if (payload === null) return [];

  const result: SliceRow[] = [];
  for (const slice of payload.values) {
    const treatments = slice.variants.filter((variant) => !variant.is_control);
    if (treatments.length === 0) {
      result.push(buildRow(slice, null));
      continue;
    }
    for (const variant of treatments) {
      result.push(buildRow(slice, variant));
    }
  }
  return result;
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

function formatSignedNumber(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const rounded = Math.round(value * 10_000) / 10_000;
  return `${rounded > 0 ? "+" : ""}${rounded}`;
}

/** Relative uplift when available; absolute delta only as a display fallback. */
function formatUplift(row: SliceRow): string {
  if (row.upliftRel !== null && Number.isFinite(row.upliftRel)) {
    return formatSignedPercent(row.upliftRel);
  }
  if (row.upliftAbs !== null && Number.isFinite(row.upliftAbs)) {
    return formatSignedNumber(row.upliftAbs);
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
      :empty-text="
        error
          ? t('page.sliceExplorer.error')
          : t('page.sliceExplorer.empty')
      "
    >
      <template #loading>
        {{ t("page.sliceExplorer.loading") }}
      </template>
      <template #cell-value="{ row }">
        <code class="slice-explorer__value">{{ row.value }}</code>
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
          :title="row.reasons.join(', ')"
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
