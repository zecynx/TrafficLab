<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
import { api } from "../api/client";
import { apiErrorMessage } from "../api/error-message";
import AdminModal from "../components/AdminModal.vue";
import SliceExplorer from "../components/SliceExplorer.vue";
import { useAuthStore } from "../stores/auth";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";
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

interface Decision {
  type: string;
  variant_key?: string;
  reason?: string;
}

interface Variant {
  id: string;
  key: string;
  name: string;
  payload: unknown;
  subStart: number;
  subEnd: number;
  isControl: boolean;
}

interface ExperimentVersion {
  version: number;
  changeSummary: string;
  createdAt: string;
}

/** Attached metrics use the pinned snake_case block from `experiment.get`. */
interface ExperimentMetric {
  metric_id: string;
  name: string;
  aggregation: Aggregation;
  direction: Direction;
  is_guardrail: boolean;
  is_primary: boolean;
}

/** `metric.list` rows (camelCase) used to populate the attach picker. */
interface MetricOption {
  id: string;
  name: string;
  aggregation: Aggregation;
  direction: Direction;
  isGuardrail: boolean;
  attachedCount: number;
}

type Aggregation = "rate" | "count" | "mean";
type Direction = "higher_better" | "lower_better";

interface ExperimentDetail {
  id: string;
  layerId: string;
  name: string;
  status: ExperimentStatus;
  rangeStart: number;
  rangeEnd: number;
  unallocated: string;
  decision: Decision | null;
  createdBy: string;
  createdAt: string;
  configVersion: number;
  variants: Variant[];
  metrics: ExperimentMetric[];
  versions: ExperimentVersion[];
}

/** One metric's computed numbers for a single variant (`report.get`). */
interface ReportMetricValue {
  metric_id: string;
  name: string;
  aggregation: Aggregation;
  direction: Direction;
  is_guardrail: boolean;
  is_primary: boolean;
  value: number | null;
  numerator: number;
  denominator: number;
  uplift_abs: number | null;
  uplift_rel: number | null;
  p_value: number | null;
  significant: boolean;
}

interface ReportVariant {
  key: string;
  name: string;
  is_control: boolean;
  metrics: ReportMetricValue[];
}

interface ReportSrm {
  available: boolean;
  chi2: number | null;
  df: number;
  p: number | null;
  breached: boolean;
  expected: Array<{ variant_key: string; share: number }>;
  observed: Array<{ variant_key: string; count: number }>;
}

interface ReportGuardrail {
  metric_id: string;
  name: string;
  variant_key: string;
  direction: Direction;
  control_value: number | null;
  variant_value: number | null;
  p_value: number | null;
  breached: boolean;
}

interface ReportAlert {
  type: "srm_breached" | "guardrail_breached";
  text: string;
  metric_id?: string;
  variant_key?: string;
}

type ConclusionType = "investigate" | "rollback" | "rollout" | "extend";

interface ReportConclusion {
  type: ConclusionType;
  variant_key?: string;
  text: string;
}

type QjRoundStatus = "creating" | "rating" | "done" | "failed";

/** One QueryJudge round as surfaced by the report's `qj` block. */
interface ReportQjVariant {
  variant_key: string;
  round_status: QjRoundStatus;
  ndcg: { "10": number | null };
  error: string | null;
}

/**
 * `qj` is null when the experiment has no link row or QueryJudge is disabled;
 * an enabled link with no launches has `variants: []` and no `batch`.
 */
interface ReportQjSection {
  enabled: boolean;
  batch?: number;
  variants: ReportQjVariant[];
}

/** Pinned CaseLoop contract degradation; the literal reason drives UI copy. */
interface ReportSbSection {
  enabled: false;
  reason: string;
}

/** Full live report payload returned by `report.get`. */
interface ReportPayload {
  experiment_id: string;
  status: ExperimentStatus;
  config_version: number;
  day_range: { start: string | null; end: string | null };
  primary_metric_id: string | null;
  variants: ReportVariant[];
  srm: ReportSrm;
  guardrails: ReportGuardrail[];
  alerts: ReportAlert[];
  suggested_conclusion: ReportConclusion;
  computed_at: string;
  qj: ReportQjSection | null;
  sb: ReportSbSection | null;
}

/** One comparison row, joined by `variant_key` (never by array index). */
interface QjRow {
  key: string;
  name: string;
  status: QjRoundStatus | null;
  ndcg: number | null;
  error: string | null;
}

interface QjLaunchResponse {
  batch: number;
  rounds: Array<{
    variant_key: string;
    round_id: string;
    status: QjRoundStatus;
  }>;
}

/** Flattened primary-metric table row: one variant's numbers. */
interface PrimaryReportRow {
  key: string;
  name: string;
  is_control: boolean;
  aggregation: Aggregation;
  direction: Direction;
  value: number | null;
  upliftRel: number | null;
  pValue: number | null;
  significant: boolean;
}

interface LayerSummary {
  id: string;
  name: string;
}

interface EditVariant {
  key: string;
  name: string;
  share: string;
  payload: string;
  is_control: boolean;
}

interface VariantInput {
  key: string;
  name: string;
  share: number;
  payload: unknown;
  is_control: boolean;
}

type StatusAction = "start" | "pause" | "resume" | "archive";
type Dialog = "edit" | "conclude" | "delete" | "attach" | null;
type ExportFormat = "csv" | "json";

/** The layer bucket space is `[0, 10000)`, so 100 buckets is one percent. */
const BUCKET_COUNT = 10_000;
const MAX_VARIANTS = 10;
const DECISION_TYPES: readonly DecisionType[] = [
  "rollout",
  "rollback",
  "extend",
];

const { t, te } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();

const canWrite = computed(
  () => auth.role === "tenant_admin" || auth.role === "experimenter",
);

const experiment = ref<ExperimentDetail | null>(null);
const layers = ref<LayerSummary[]>([]);
const loading = ref(false);
const loadError = ref<string | null>(null);
const busy = ref<StatusAction | null>(null);
const actionError = ref<string | null>(null);

const libraryMetrics = ref<MetricOption[]>([]);
const libraryLoading = ref(false);
const libraryError = ref<string | null>(null);
const metricBusy = ref<string | null>(null);
const metricsError = ref<string | null>(null);

const report = ref<ReportPayload | null>(null);
const reportLoading = ref(false);
const reportBusy = ref(false);
const reportError = ref<string | null>(null);
const reportRefreshError = ref<string | null>(null);
const exportBusy = ref<ExportFormat | null>(null);
const exportError = ref<string | null>(null);

/**
 * The worker exposes no read-back for an experiment's saved link CSVs, so the
 * qj editor is write-only: toggles are inferred from the live report blocks and
 * the CSV drafts start empty. This gap is called out in the report.
 */
const qjEnabled = ref(false);
const qjQueriesCsv = ref("");
const qjVariantCsv = reactive<Record<string, string>>({});
const qjBusy = ref(false);
const qjSaveError = ref<string | null>(null);
const qjNotice = ref<string | null>(null);
const launchBusy = ref(false);
const launchError = ref<string | null>(null);
const launchNotice = ref<string | null>(null);

const sbEnabled = ref(false);
const sbBusy = ref(false);
const sbSaveError = ref<string | null>(null);
const sbNotice = ref<string | null>(null);

/**
 * Last enablement read back from the server; null until a report resolves.
 * A report reload only overwrites a toggle that is still pristine, so an
 * unsaved edit is never silently reverted.
 */
const qjServerEnabled = ref<boolean | null>(null);
const sbServerEnabled = ref<boolean | null>(null);

const dialog = ref<Dialog>(null);
const pending = ref(false);
const formError = ref<string | null>(null);

const attachForm = reactive<{ metricId: string; isPrimary: boolean }>({
  metricId: "",
  isPrimary: true,
});

const editForm = reactive<{
  name: string;
  trafficShare: string;
  variants: EditVariant[];
}>({ name: "", trafficShare: "", variants: [] });

const editBaseline = ref({
  name: "",
  trafficShare: 0,
  variants: "[]",
});

const concludeForm = reactive<{
  type: DecisionType;
  variantKey: string;
  reason: string;
}>({ type: "rollout", variantKey: "", reason: "" });

/** Only the newest detail response may write state after an id change. */
let requestSeq = 0;
/** Same guard for the report fetch, which trails the detail fetch. */
let reportSeq = 0;

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

function currentId(): string {
  const value = route.params.id;
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

/** Drop drafts and toggle state when navigating to a different experiment. */
function resetLinkForms(): void {
  qjEnabled.value = false;
  qjQueriesCsv.value = "";
  for (const key of Object.keys(qjVariantCsv)) delete qjVariantCsv[key];
  qjSaveError.value = null;
  qjNotice.value = null;
  qjServerEnabled.value = null;
  launchError.value = null;
  launchNotice.value = null;
  sbEnabled.value = false;
  sbSaveError.value = null;
  sbNotice.value = null;
  sbServerEnabled.value = null;
}

/** Keep one results-CSV draft per current variant key. */
function syncQjVariantDrafts(exp: ExperimentDetail): void {
  const keys = new Set(exp.variants.map((variant) => variant.key));
  for (const key of Object.keys(qjVariantCsv)) {
    if (!keys.has(key)) delete qjVariantCsv[key];
  }
  for (const key of keys) {
    if (!(key in qjVariantCsv)) qjVariantCsv[key] = "";
  }
}

async function loadLayers(): Promise<void> {
  try {
    layers.value = await api<LayerSummary[]>("/api/actions/layer.list", {
      method: "POST",
      body: "{}",
    });
  } catch {
    // The detail page still works with the raw layer id as a fallback.
    layers.value = [];
  }
}

async function loadExperiment(): Promise<void> {
  const id = currentId();
  const seq = ++requestSeq;
  reportSeq += 1;
  if (id === "") {
    experiment.value = null;
    report.value = null;
    reportError.value = null;
    reportRefreshError.value = null;
    exportError.value = null;
    resetLinkForms();
    loading.value = false;
    loadError.value = t("error.not_found");
    return;
  }

  loading.value = true;
  loadError.value = null;
  if (experiment.value?.id !== id) {
    experiment.value = null;
    report.value = null;
    reportError.value = null;
    reportRefreshError.value = null;
    exportError.value = null;
    resetLinkForms();
  }

  try {
    const detail = await api<ExperimentDetail>(
      "/api/actions/experiment.get",
      { method: "POST", body: JSON.stringify({ id }) },
    );
    if (seq !== requestSeq) return;
    experiment.value = detail;
    syncQjVariantDrafts(detail);
    actionError.value = null;
    reportRefreshError.value = null;
    void loadLayers();
    void loadReport();
  } catch (cause) {
    if (seq === requestSeq) loadError.value = messageFor(cause);
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

/**
 * Fetch the live report for the currently loaded experiment. The worker
 * rejects experiments without attached metrics (`400 no_metrics`), so that
 * case short-circuits into the report section's empty state.
 */
async function loadReport(): Promise<void> {
  const exp = experiment.value;
  const seq = ++reportSeq;
  if (exp === null || exp.metrics.length === 0) {
    report.value = null;
    reportError.value = null;
    reportLoading.value = false;
    // Without a report there is no read-back of link enablement.
    qjServerEnabled.value = null;
    sbServerEnabled.value = null;
    return;
  }

  reportLoading.value = true;
  reportError.value = null;
  try {
    const payload = await api<ReportPayload>("/api/actions/report.get", {
      method: "POST",
      body: JSON.stringify({ experiment_id: exp.id }),
    });
    if (seq !== reportSeq) return;
    report.value = payload;
    // The report blocks are the only server-side read-back of link enablement.
    const nextQj = payload.qj !== null;
    const nextSb = payload.sb !== null;
    // Adopt server state only into a pristine toggle; an unsaved edit wins.
    if (
      qjServerEnabled.value === null ||
      qjEnabled.value === qjServerEnabled.value
    ) {
      qjEnabled.value = nextQj;
    }
    if (
      sbServerEnabled.value === null ||
      sbEnabled.value === sbServerEnabled.value
    ) {
      sbEnabled.value = nextSb;
    }
    qjServerEnabled.value = nextQj;
    sbServerEnabled.value = nextSb;
  } catch (cause) {
    if (seq !== reportSeq) return;
    report.value = null;
    reportError.value = messageFor(cause);
  } finally {
    if (seq === reportSeq) reportLoading.value = false;
  }
}

/** Persist a fresh snapshot, then reload the live report the page renders. */
async function refreshReport(): Promise<void> {
  const exp = experiment.value;
  if (exp === null || !canWrite.value || reportBusy.value) return;

  reportBusy.value = true;
  reportRefreshError.value = null;
  try {
    await api("/api/actions/report.refresh", {
      method: "POST",
      body: JSON.stringify({ experiment_id: exp.id }),
    });
    // Navigating away mid-refresh must not reload or report the wrong page.
    if (experiment.value?.id === exp.id) await loadReport();
  } catch (cause) {
    if (experiment.value?.id === exp.id) {
      reportRefreshError.value = messageFor(cause);
    }
  } finally {
    reportBusy.value = false;
  }
}

/** Save an export response as a file without leaving the page. */
function downloadFile(
  content: string,
  mimeType: string,
  filename: string,
): void {
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Give the browser a tick to start the download before dropping the blob.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * Export the live report. CSV returns `{ csv }` and JSON returns the full
 * `report.get` payload, so both formats stay in sync with the page's numbers.
 * Reads are open to every authenticated role, so no `canWrite` guard here.
 */
async function exportReport(format: ExportFormat): Promise<void> {
  const exp = experiment.value;
  if (exp === null || exportBusy.value !== null) return;

  exportBusy.value = format;
  exportError.value = null;
  try {
    const payload = await api<ReportPayload | { csv: string }>(
      "/api/actions/report.export",
      {
        method: "POST",
        body: JSON.stringify({ experiment_id: exp.id, format }),
      },
    );
    const isCsv = format === "csv" && "csv" in payload;
    downloadFile(
      isCsv ? payload.csv : JSON.stringify(payload, null, 2),
      isCsv
        ? "text/csv;charset=utf-8"
        : "application/json;charset=utf-8",
      `report-${exp.id}.${format}`,
    );
  } catch (cause) {
    // Navigating away mid-export must not show the error on another page.
    if (experiment.value?.id === exp.id) exportError.value = messageFor(cause);
  } finally {
    exportBusy.value = null;
  }
}

watch(
  () => route.params.id,
  () => {
    void loadExperiment();
  },
  { immediate: true },
);

const layerNames = computed(() => {
  const names = new Map<string, string>();
  for (const layer of layers.value) names.set(layer.id, layer.name);
  return names;
});

function layerName(id: string): string {
  return layerNames.value.get(id) ?? id;
}

const canEdit = computed(() => {
  const status = experiment.value?.status;
  return canWrite.value && (status === "draft" || status === "paused");
});

const canDelete = computed(() => {
  const status = experiment.value?.status;
  return canWrite.value && (status === "draft" || status === "archived");
});

function rangeText(start: number, end: number): string {
  return t("page.experimentDetail.rangeValue", { start, end });
}

function trafficShare(exp: ExperimentDetail): number {
  return (exp.rangeEnd - exp.rangeStart) / (BUCKET_COUNT / 100);
}

function variantSharePercent(variant: Variant): number {
  const exp = experiment.value;
  if (exp === null) return 0;
  const width = exp.rangeEnd - exp.rangeStart;
  if (width <= 0) return 0;
  return ((variant.subEnd - variant.subStart) / width) * 100;
}

function formatPercent(value: number): string {
  return `${Math.round(value * 100) / 100}%`;
}

function formatInputNumber(value: number): string {
  return String(Math.round(value * 10_000) / 10_000);
}

function displayPayload(payload: unknown): string {
  try {
    const text = JSON.stringify(payload, null, 2);
    return text ?? t("page.experimentDetail.payloadEmpty");
  } catch {
    return String(payload);
  }
}

function payloadInput(payload: unknown): string {
  try {
    return JSON.stringify(payload) ?? "null";
  } catch {
    return "null";
  }
}

function subRangeText(variant: Variant): string {
  return t("page.experimentDetail.variantRange", {
    range: rangeText(variant.subStart, variant.subEnd),
  });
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

function decisionTypeLabel(type: string): string {
  switch (type) {
    case "rollout":
    case "rollback":
    case "extend":
      return t(`page.experimentDetail.decisionType.${type}`);
    default:
      return type;
  }
}

async function runStatusAction(action: StatusAction): Promise<void> {
  if (experiment.value === null || busy.value !== null) return;
  busy.value = action;
  actionError.value = null;
  try {
    await api(`/api/actions/experiment.${action}`, {
      method: "POST",
      body: JSON.stringify({ id: experiment.value.id }),
    });
    await loadExperiment();
  } catch (cause) {
    actionError.value = messageFor(cause);
  } finally {
    busy.value = null;
  }
}

function aggregationLabel(aggregation: Aggregation): string {
  return t(`page.metrics.aggregation.${aggregation}`);
}

function directionLabel(direction: Direction): string {
  return t(`page.metrics.direction.${direction}`);
}

const attachedMetricIds = computed(
  () =>
    new Set(
      (experiment.value?.metrics ?? []).map((metric) => metric.metric_id),
    ),
);

const availableMetrics = computed(() =>
  libraryMetrics.value.filter((metric) => !attachedMetricIds.value.has(metric.id)),
);

async function loadMetricLibrary(): Promise<void> {
  libraryLoading.value = true;
  libraryError.value = null;
  try {
    libraryMetrics.value = await api<MetricOption[]>("/api/actions/metric.list", {
      method: "POST",
      body: "{}",
    });
  } catch (cause) {
    libraryError.value = messageFor(cause);
  } finally {
    libraryLoading.value = false;
  }
}

function openAttach(): void {
  const exp = experiment.value;
  if (exp === null || !canWrite.value) return;
  attachForm.metricId = "";
  // The first attachment is forced primary by the worker; pre-check it so the
  // checkbox matches what will happen.
  attachForm.isPrimary = exp.metrics.length === 0;
  formError.value = null;
  libraryError.value = null;
  metricsError.value = null;
  dialog.value = "attach";
  void loadMetricLibrary();
}

async function submitAttach(): Promise<void> {
  const exp = experiment.value;
  if (pending.value || exp === null) return;

  if (attachForm.metricId === "") {
    formError.value = t("page.experimentDetail.attachRequired");
    return;
  }

  pending.value = true;
  formError.value = null;
  try {
    await api("/api/actions/metric.attach", {
      method: "POST",
      body: JSON.stringify({
        experiment_id: exp.id,
        metric_id: attachForm.metricId,
        is_primary: attachForm.isPrimary,
      }),
    });
    dialog.value = null;
    await loadExperiment();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function detachMetric(metric: ExperimentMetric): Promise<void> {
  const exp = experiment.value;
  if (
    exp === null ||
    metric.is_primary ||
    !canWrite.value ||
    metricBusy.value !== null
  ) {
    return;
  }

  metricBusy.value = metric.metric_id;
  metricsError.value = null;
  try {
    await api("/api/actions/metric.detach", {
      method: "POST",
      body: JSON.stringify({
        experiment_id: exp.id,
        metric_id: metric.metric_id,
      }),
    });
    await loadExperiment();
  } catch (cause) {
    metricsError.value = messageFor(cause);
  } finally {
    metricBusy.value = null;
  }
}

/**
 * Promoting an already-linked secondary metric is one `metric.attach` call with
 * `is_primary: true`; the worker demotes the old primary and promotes this link
 * atomically, so the experiment never loses its primary metric.
 */
async function setPrimaryMetric(metric: ExperimentMetric): Promise<void> {
  const exp = experiment.value;
  if (
    exp === null ||
    metric.is_primary ||
    !canWrite.value ||
    metricBusy.value !== null
  ) {
    return;
  }

  metricBusy.value = metric.metric_id;
  metricsError.value = null;
  try {
    await api("/api/actions/metric.attach", {
      method: "POST",
      body: JSON.stringify({
        experiment_id: exp.id,
        metric_id: metric.metric_id,
        is_primary: true,
      }),
    });
  } catch (cause) {
    metricsError.value = messageFor(cause);
  } finally {
    await loadExperiment();
    metricBusy.value = null;
  }
}

const metricColumns = computed<UiTableColumn<ExperimentMetric>[]>(() => {
  const base: UiTableColumn<ExperimentMetric>[] = [
    { key: "name", label: t("page.experimentDetail.metricName") },
    {
      key: "aggregation",
      label: t("page.experimentDetail.metricAggregation"),
      width: "110px",
      formatter: (row) => aggregationLabel(row.aggregation),
    },
    {
      key: "direction",
      label: t("page.experimentDetail.metricDirection"),
      width: "110px",
      formatter: (row) => directionLabel(row.direction),
    },
    {
      key: "is_guardrail",
      label: t("page.experimentDetail.metricGuardrail"),
      width: "90px",
    },
    {
      key: "is_primary",
      label: t("page.experimentDetail.metricPrimary"),
      width: "90px",
    },
  ];
  if (canWrite.value) {
    base.push({
      key: "actions",
      label: t("common.actions"),
      width: "170px",
      align: "right",
    });
  }
  return base;
});

const versionColumns = computed<UiTableColumn<ExperimentVersion>[]>(() => [
  {
    key: "version",
    label: t("page.experimentDetail.version"),
    width: "90px",
    formatter: (row) =>
      t("page.experimentDetail.versionValue", { version: row.version }),
  },
  {
    key: "changeSummary",
    label: t("page.experimentDetail.changeSummary"),
  },
  {
    key: "createdAt",
    label: t("page.experimentDetail.versionTime"),
    width: "170px",
    formatter: (row) => formatDateTime(row.createdAt),
  },
]);

/** Primary-metric rows for the report table, flattened from the variants. */
const primaryReport = computed<{
  metric: ReportMetricValue | null;
  rows: PrimaryReportRow[];
}>(() => {
  const payload = report.value;
  if (payload === null || payload.primary_metric_id === null) {
    return { metric: null, rows: [] };
  }

  const rows: PrimaryReportRow[] = [];
  let metric: ReportMetricValue | null = null;
  for (const variant of payload.variants) {
    const own = variant.metrics.find(
      (item) => item.metric_id === payload.primary_metric_id,
    );
    if (own === undefined) continue;
    metric = own;
    rows.push({
      key: variant.key,
      name: variant.name,
      is_control: variant.is_control,
      aggregation: own.aggregation,
      direction: own.direction,
      value: own.value,
      upliftRel: own.uplift_rel,
      pValue: own.p_value,
      significant: own.significant,
    });
  }
  return { metric, rows };
});

const reportGuardrailRows = computed<ReportGuardrail[]>(
  () => report.value?.guardrails ?? [],
);

const primaryReportColumns = computed<UiTableColumn<PrimaryReportRow>[]>(() => [
  {
    key: "variant",
    label: t("page.experimentReport.variant"),
    width: "180px",
  },
  {
    key: "value",
    label: t("page.experimentReport.value"),
    width: "140px",
    align: "right",
  },
  {
    key: "upliftRel",
    label: t("page.experimentReport.upliftRel"),
    width: "130px",
    align: "right",
  },
  {
    key: "pValue",
    label: t("page.experimentReport.pValue"),
    width: "110px",
    align: "right",
  },
  {
    key: "significant",
    label: t("page.experimentReport.significance"),
    width: "100px",
  },
]);

const guardrailReportColumns = computed<UiTableColumn<ReportGuardrail>[]>(
  () => [
    {
      key: "name",
      label: t("page.experimentReport.guardrailMetric"),
    },
    {
      key: "variant_key",
      label: t("page.experimentReport.variant"),
      width: "130px",
    },
    {
      key: "control_value",
      label: t("page.experimentReport.controlValue"),
      width: "120px",
      align: "right",
    },
    {
      key: "variant_value",
      label: t("page.experimentReport.variantValue"),
      width: "120px",
      align: "right",
    },
    {
      key: "p_value",
      label: t("page.experimentReport.pValue"),
      width: "110px",
      align: "right",
    },
    {
      key: "breached",
      label: t("page.experimentReport.guardrailStatus"),
      width: "100px",
    },
  ],
);

/** Rate values are proportions; count/mean values are plain numbers. */
function formatReportValue(
  value: number | null,
  aggregation: Aggregation,
): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (aggregation === "rate") return formatPercent(value * 100);
  return formatReportNumber(value);
}

function formatReportNumber(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return String(Math.round(value * 10_000) / 10_000);
}

/** Relative uplift (0.2 → "+20%"), keeping the sign for badge coloring. */
function formatSignedPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const percent = Math.round(value * 10_000) / 100;
  return `${percent > 0 ? "+" : ""}${percent}%`;
}

function formatPValue(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return value < 0.0001 ? "<0.0001" : value.toFixed(4);
}

/**
 * Uplift is "good" only when it moves the metric in its configured direction,
 * so lower_better metrics invert the usual green/red reading.
 */
function upliftTone(
  upliftRel: number | null,
  direction: Direction,
): "success" | "danger" | "neutral" {
  if (upliftRel === null || !Number.isFinite(upliftRel) || upliftRel === 0) {
    return "neutral";
  }
  const better = direction === "higher_better" ? upliftRel > 0 : upliftRel < 0;
  return better ? "success" : "danger";
}

function guardrailRowKey(row: ReportGuardrail): string {
  return `${row.metric_id}:${row.variant_key}`;
}

function conclusionLabel(type: ConclusionType): string {
  return t(`page.experimentReport.conclusionType.${type}`);
}

function conclusionTone(
  type: ConclusionType,
): "neutral" | "accent" | "success" | "warning" | "danger" {
  switch (type) {
    case "investigate":
      return "warning";
    case "rollback":
      return "danger";
    case "rollout":
      return "success";
    case "extend":
      return "accent";
  }
}

function reportDayRange(): string {
  const range = report.value?.day_range;
  if (range === undefined || range.start === null || range.end === null) {
    return "—";
  }
  return t("page.experimentReport.dayRange", {
    start: range.start,
    end: range.end,
  });
}

/**
 * `qj`/`sb` are the report's live read-back of experiment-link state: null when
 * the link is disabled (or no row exists), non-null when enabled.
 */
const qjConfigured = computed(() => report.value?.qj?.enabled === true);
const sbConfigured = computed(() => (report.value?.sb ?? null) !== null);
const qjBatch = computed(() => report.value?.qj?.batch ?? null);

/**
 * Enablement is only known once `report.get` resolves (or a metric-less
 * experiment leaves it unknowable). Without that read-back the UI must not
 * claim "disabled" nor submit `{enabled:false}` over a possibly-enabled link.
 */
const linkStateKnown = computed(
  () => report.value !== null && reportError.value === null,
);
const linkStateLoading = computed(
  () => (loading.value || reportLoading.value) && report.value === null,
);

const qjBadgeLabel = computed(() => {
  if (!linkStateKnown.value) {
    return t("page.experimentLinks.stateUnknownBadge");
  }
  return qjConfigured.value
    ? t("page.experimentLinks.qjEnabledBadge")
    : t("page.experimentLinks.qjDisabledBadge");
});

const sbBadgeLabel = computed(() => {
  if (!linkStateKnown.value) {
    return t("page.experimentLinks.stateUnknownBadge");
  }
  return sbConfigured.value
    ? t("page.experimentLinks.sbEnabledBadge")
    : t("page.experimentLinks.sbDisabledBadge");
});

/**
 * Join report rounds to experiment variants by `variant_key`: the report block
 * is ordered by key while `ReportPayload.variants` follows subStart, so zipping
 * by index would mismatch arms.
 */
const qjRows = computed<QjRow[]>(() => {
  const exp = experiment.value;
  if (exp === null) return [];

  const byKey = new Map<string, ReportQjVariant>();
  for (const round of report.value?.qj?.variants ?? []) {
    byKey.set(round.variant_key, round);
  }

  const rows: QjRow[] = exp.variants.map((variant) => {
    const round = byKey.get(variant.key);
    return {
      key: variant.key,
      name: variant.name,
      status: round?.round_status ?? null,
      ndcg: round?.ndcg["10"] ?? null,
      error: round?.error ?? null,
    };
  });

  // Orphan rounds (variant removed after launch) still surface.
  const known = new Set(exp.variants.map((variant) => variant.key));
  for (const round of report.value?.qj?.variants ?? []) {
    if (known.has(round.variant_key)) continue;
    rows.push({
      key: round.variant_key,
      name: round.variant_key,
      status: round.round_status,
      ndcg: round.ndcg["10"],
      error: round.error,
    });
  }
  return rows;
});

/** Chips only cover variants that actually have a tracking round. */
const qjRoundRows = computed(() =>
  qjRows.value.filter((row) => row.status !== null),
);

const canLaunchQj = computed(() => {
  const status = experiment.value?.status;
  return (
    canWrite.value &&
    linkStateKnown.value &&
    qjConfigured.value &&
    (status === "running" || status === "paused")
  );
});

function qjRoundLabel(status: QjRoundStatus | null): string {
  if (status === null) return t("page.experimentLinks.roundNone");
  return t(`page.experimentLinks.roundStatus.${status}`);
}

function qjRoundTone(
  status: QjRoundStatus | null,
): "neutral" | "accent" | "success" | "warning" | "danger" {
  switch (status) {
    case "creating":
      return "warning";
    case "rating":
      return "accent";
    case "done":
      return "success";
    case "failed":
      return "danger";
    case null:
      return "neutral";
  }
}

function formatNdcg(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return String(Math.round(value * 10_000) / 10_000);
}

/** Render the pinned degradation literal with localized, human-readable copy. */
function sbReasonLabel(reason: string): string {
  const key = `page.experimentLinks.sbDegradedReason.${reason}`;
  if (te(key)) return t(key);
  return t("page.experimentLinks.sbUnknownReason", { reason });
}

const qjColumns = computed<UiTableColumn<QjRow>[]>(() => [
  {
    key: "key",
    label: t("page.experimentLinks.columnVariant"),
    width: "220px",
  },
  {
    key: "status",
    label: t("page.experimentLinks.columnRoundStatus"),
    width: "120px",
  },
  {
    key: "ndcg",
    label: t("page.experimentLinks.columnNdcg"),
    width: "140px",
    align: "right",
  },
  { key: "error", label: t("page.experimentLinks.columnError") },
]);

/**
 * Persist the QueryJudge CSV payload. Enabling requires a complete set (the
 * worker validates the same invariant); disabling preserves the stored CSVs.
 */
async function saveQjConfig(): Promise<void> {
  const exp = experiment.value;
  if (
    exp === null ||
    !canWrite.value ||
    qjBusy.value ||
    !linkStateKnown.value
  ) {
    return;
  }

  qjSaveError.value = null;
  qjNotice.value = null;

  const body: {
    experiment_id: string;
    enabled: boolean;
    queries_csv?: string;
    variant_data?: Array<{ variant_key: string; results_csv: string }>;
  } = { experiment_id: exp.id, enabled: qjEnabled.value };

  if (qjEnabled.value) {
    const queries = qjQueriesCsv.value.trim();
    if (queries === "") {
      qjSaveError.value = t("page.experimentLinks.queriesRequired");
      return;
    }

    const variantData: Array<{ variant_key: string; results_csv: string }> = [];
    for (const variant of exp.variants) {
      const csv = (qjVariantCsv[variant.key] ?? "").trim();
      if (csv === "") {
        qjSaveError.value = t("page.experimentLinks.variantResultsRequired", {
          key: variant.key,
        });
        return;
      }
      variantData.push({ variant_key: variant.key, results_csv: csv });
    }

    body.queries_csv = queries;
    body.variant_data = variantData;
  }

  qjBusy.value = true;
  try {
    await api("/api/actions/experiment.qj.configure", {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (experiment.value?.id !== exp.id) return;
    qjNotice.value = t("page.experimentLinks.qjSaved");
    await loadReport();
  } catch (cause) {
    if (experiment.value?.id === exp.id) {
      qjSaveError.value = messageFor(cause);
    }
  } finally {
    qjBusy.value = false;
  }
}

async function saveSbConfig(): Promise<void> {
  const exp = experiment.value;
  if (
    exp === null ||
    !canWrite.value ||
    sbBusy.value ||
    !linkStateKnown.value
  ) {
    return;
  }

  sbBusy.value = true;
  sbSaveError.value = null;
  sbNotice.value = null;
  try {
    await api("/api/actions/experiment.sb.configure", {
      method: "POST",
      body: JSON.stringify({
        experiment_id: exp.id,
        enabled: sbEnabled.value,
      }),
    });
    if (experiment.value?.id !== exp.id) return;
    sbNotice.value = t("page.experimentLinks.sbSaved");
    await loadReport();
  } catch (cause) {
    if (experiment.value?.id === exp.id) {
      sbSaveError.value = messageFor(cause);
    }
  } finally {
    sbBusy.value = false;
  }
}

async function launchQj(): Promise<void> {
  const exp = experiment.value;
  if (exp === null || !canLaunchQj.value || launchBusy.value) return;

  launchBusy.value = true;
  launchError.value = null;
  launchNotice.value = null;
  try {
    const result = await api<QjLaunchResponse>("/api/actions/link.qjLaunch", {
      method: "POST",
      body: JSON.stringify({ experiment_id: exp.id }),
    });
    if (experiment.value?.id !== exp.id) return;
    launchNotice.value = t("page.experimentLinks.launchSuccess", {
      batch: result.batch,
    });
    // Reload so the new batch's rounds and status chips appear immediately.
    await loadReport();
  } catch (cause) {
    if (experiment.value?.id === exp.id) {
      launchError.value = messageFor(cause);
    }
  } finally {
    launchBusy.value = false;
  }
}

function closeDialog(): void {
  if (pending.value) return;
  dialog.value = null;
  formError.value = null;
}

function openEdit(): void {
  const exp = experiment.value;
  if (exp === null || !canEdit.value) return;

  const traffic = trafficShare(exp);
  editForm.name = exp.name;
  editForm.trafficShare = formatInputNumber(traffic);
  editForm.variants = exp.variants.map((variant) => ({
    key: variant.key,
    name: variant.name,
    share: formatInputNumber(variantSharePercent(variant)),
    payload: payloadInput(variant.payload),
    is_control: variant.isControl,
  }));
  editBaseline.value = {
    name: exp.name,
    trafficShare: traffic,
    variants: JSON.stringify(editForm.variants),
  };
  formError.value = null;
  dialog.value = "edit";
}

function openConclude(): void {
  if (experiment.value === null) return;
  concludeForm.type = "rollout";
  concludeForm.variantKey = "";
  concludeForm.reason = "";
  formError.value = null;
  dialog.value = "conclude";
}

function openDelete(): void {
  if (experiment.value === null || !canDelete.value || auth.isDemoAccount) return;
  formError.value = null;
  dialog.value = "delete";
}

const editShareTotal = computed(() =>
  editForm.variants.reduce((total, variant) => {
    const share = Number.parseFloat(variant.share);
    return total + (Number.isFinite(share) ? share : 0);
  }, 0),
);

const editShareInvalid = computed(
  () => Math.abs(editShareTotal.value - 100) > 0.01,
);

function addEditVariant(): void {
  if (editForm.variants.length >= MAX_VARIANTS) return;
  editForm.variants.push({
    key: "",
    name: "",
    share: "0",
    payload: "{}",
    is_control: false,
  });
}

function removeEditVariant(index: number): void {
  if (editForm.variants.length <= 2) return;
  const [removed] = editForm.variants.splice(index, 1);
  if (removed?.is_control) {
    const first = editForm.variants[0];
    if (first !== undefined) first.is_control = true;
  }
}

function setEditControl(index: number): void {
  editForm.variants.forEach((variant, variantIndex) => {
    variant.is_control = variantIndex === index;
  });
}

/** Validate the editor drafts and convert them into the update input shape. */
function buildEditVariants(): VariantInput[] | null {
  const seen = new Set<string>();
  const built: VariantInput[] = [];

  for (const draft of editForm.variants) {
    const key = draft.key.trim();
    const name = draft.name.trim();
    const share = Number.parseFloat(draft.share);

    if (
      key === "" ||
      name === "" ||
      !Number.isFinite(share) ||
      share < 0 ||
      share > 100 ||
      seen.has(key)
    ) {
      formError.value = t("page.experimentDetail.editInvalidVariants");
      return null;
    }
    seen.add(key);

    let payload: unknown = null;
    if (draft.payload.trim() !== "") {
      try {
        payload = JSON.parse(draft.payload) as unknown;
      } catch {
        formError.value = t("page.experimentDetail.editInvalidPayload", {
          key,
        });
        return null;
      }
    }

    built.push({ key, name, share: share / 100, payload, is_control: draft.is_control });
  }

  if (built.filter((variant) => variant.is_control).length !== 1) {
    formError.value = t("page.experimentDetail.editInvalidControl");
    return null;
  }
  if (editShareInvalid.value) {
    formError.value = t("page.experimentDetail.editShareInvalid");
    return null;
  }

  // Normalize away display-rounding drift so the worker's 1e-9 sum check holds.
  const total = built.reduce((sum, variant) => sum + variant.share, 0);
  return built.map((variant) => ({ ...variant, share: variant.share / total }));
}

async function submitEdit(): Promise<void> {
  const exp = experiment.value;
  if (pending.value || exp === null) return;

  const name = editForm.name.trim();
  if (name === "") {
    formError.value = t("page.experimentDetail.editNameRequired");
    return;
  }

  const trafficPercent = Number.parseFloat(editForm.trafficShare);
  if (
    !Number.isFinite(trafficPercent) ||
    trafficPercent <= 0 ||
    trafficPercent > 100
  ) {
    formError.value = t("page.experimentDetail.editTrafficShareInvalid");
    return;
  }

  const trafficChanged =
    Math.abs(trafficPercent - editBaseline.value.trafficShare) > 0.001;
  const variantsChanged =
    JSON.stringify(editForm.variants) !== editBaseline.value.variants;

  const body: {
    id: string;
    name?: string;
    traffic_share?: number;
    variants?: VariantInput[];
  } = { id: exp.id };

  if (name !== editBaseline.value.name) body.name = name;
  if (trafficChanged) body.traffic_share = trafficPercent / 100;
  if (variantsChanged) {
    const variants = buildEditVariants();
    if (variants === null) return;
    body.variants = variants;
  }

  if (
    body.name === undefined &&
    body.traffic_share === undefined &&
    body.variants === undefined
  ) {
    dialog.value = null;
    return;
  }

  pending.value = true;
  formError.value = null;
  try {
    await api("/api/actions/experiment.update", {
      method: "POST",
      body: JSON.stringify(body),
    });
    dialog.value = null;
    await loadExperiment();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function submitConclude(): Promise<void> {
  const exp = experiment.value;
  if (pending.value || exp === null) return;

  const reason = concludeForm.reason.trim();
  if (reason === "") {
    formError.value = t("page.experimentDetail.reasonRequired");
    return;
  }
  if (concludeForm.type === "rollout" && concludeForm.variantKey === "") {
    formError.value = t("page.experimentDetail.variantRequired");
    return;
  }

  const decision: { type: DecisionType; reason: string; variant_key?: string } =
    { type: concludeForm.type, reason };
  if (concludeForm.type === "rollout") {
    decision.variant_key = concludeForm.variantKey;
  }

  pending.value = true;
  formError.value = null;
  try {
    await api("/api/actions/experiment.conclude", {
      method: "POST",
      body: JSON.stringify({ id: exp.id, decision }),
    });
    dialog.value = null;
    await loadExperiment();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function submitDelete(): Promise<void> {
  const exp = experiment.value;
  if (pending.value || exp === null) return;

  pending.value = true;
  formError.value = null;
  try {
    await api("/api/actions/experiment.delete", {
      method: "POST",
      body: JSON.stringify({ id: exp.id }),
    });
    dialog.value = null;
    await router.push("/experiments");
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <section class="detail-page">
    <header class="detail-header">
      <div>
        <RouterLink class="detail-back" to="/experiments">
          ← {{ t("page.experimentDetail.back") }}
        </RouterLink>
        <div class="detail-title-row">
          <h1 class="detail-title">
            {{ experiment?.name ?? t("page.experimentDetail.title") }}
          </h1>
          <UiBadge
            v-if="experiment"
            :variant="statusVariant(experiment.status)"
          >
            {{ statusLabel(experiment.status) }}
          </UiBadge>
        </div>
        <p class="detail-description">
          {{ t("page.experimentDetail.description") }}
        </p>
      </div>
    </header>

    <p v-if="loadError" class="detail-error" role="alert">{{ loadError }}</p>

    <p v-if="loading && !experiment" class="detail-state">
      {{ t("common.loading") }}
    </p>

    <template v-if="experiment">
      <UiCard>
        <dl class="detail-meta">
          <div class="detail-meta__item">
            <dt class="detail-meta__label">
              {{ t("page.experimentDetail.meta.layer") }}
            </dt>
            <dd class="detail-meta__value">
              {{ layerName(experiment.layerId) }}
            </dd>
          </div>
          <div class="detail-meta__item">
            <dt class="detail-meta__label">
              {{ t("page.experimentDetail.meta.range") }}
            </dt>
            <dd class="detail-meta__value detail-meta__mono">
              {{ rangeText(experiment.rangeStart, experiment.rangeEnd) }}
            </dd>
          </div>
          <div class="detail-meta__item">
            <dt class="detail-meta__label">
              {{ t("page.experimentDetail.meta.trafficShare") }}
            </dt>
            <dd class="detail-meta__value detail-meta__mono">
              {{ formatPercent(trafficShare(experiment)) }}
            </dd>
          </div>
          <div class="detail-meta__item">
            <dt class="detail-meta__label">
              {{ t("page.experimentDetail.meta.configVersion") }}
            </dt>
            <dd class="detail-meta__value detail-meta__mono">
              {{
                t("page.experimentDetail.versionValue", {
                  version: experiment.configVersion,
                })
              }}
            </dd>
          </div>
          <div class="detail-meta__item">
            <dt class="detail-meta__label">
              {{ t("page.experimentDetail.meta.createdAt") }}
            </dt>
            <dd class="detail-meta__value">
              {{ formatDateTime(experiment.createdAt) }}
            </dd>
          </div>
        </dl>

        <div v-if="experiment.decision" class="detail-decision">
          <div class="detail-decision__head">
            <span class="detail-meta__label">
              {{ t("page.experimentDetail.meta.decision") }}
            </span>
            <UiBadge variant="accent">
              {{ decisionTypeLabel(experiment.decision.type) }}
            </UiBadge>
            <code
              v-if="experiment.decision.variant_key"
              class="detail-decision__variant"
            >
              {{ experiment.decision.variant_key }}
            </code>
          </div>
          <p v-if="experiment.decision.reason" class="detail-decision__reason">
            {{ experiment.decision.reason }}
          </p>
        </div>

        <p v-if="!canWrite" class="detail-note">
          {{ t("page.experimentDetail.viewerNote") }}
        </p>
      </UiCard>

      <UiCard
        v-if="canWrite"
        :title="t('page.experimentDetail.actionsTitle')"
        :description="t('page.experimentDetail.actionsDescription')"
      >
        <div class="detail-actions">
          <UiButton
            v-if="experiment.status === 'draft'"
            variant="primary"
            :loading="busy === 'start'"
            :disabled="busy !== null"
            @click="runStatusAction('start')"
          >
            {{
              busy === "start"
                ? t("page.experimentDetail.starting")
                : t("page.experimentDetail.start")
            }}
          </UiButton>
          <UiButton
            v-if="experiment.status === 'running'"
            variant="secondary"
            :loading="busy === 'pause'"
            :disabled="busy !== null"
            @click="runStatusAction('pause')"
          >
            {{
              busy === "pause"
                ? t("page.experimentDetail.pausing")
                : t("page.experimentDetail.pause")
            }}
          </UiButton>
          <UiButton
            v-if="experiment.status === 'paused'"
            variant="primary"
            :loading="busy === 'resume'"
            :disabled="busy !== null"
            @click="runStatusAction('resume')"
          >
            {{
              busy === "resume"
                ? t("page.experimentDetail.resuming")
                : t("page.experimentDetail.resume")
            }}
          </UiButton>
          <UiButton
            v-if="experiment.status === 'running' || experiment.status === 'paused'"
            variant="secondary"
            :disabled="busy !== null"
            @click="openConclude"
          >
            {{ t("page.experimentDetail.conclude") }}
          </UiButton>
          <UiButton
            v-if="experiment.status === 'concluded'"
            variant="secondary"
            :loading="busy === 'archive'"
            :disabled="busy !== null"
            @click="runStatusAction('archive')"
          >
            {{
              busy === "archive"
                ? t("page.experimentDetail.archiving")
                : t("page.experimentDetail.archive")
            }}
          </UiButton>
          <UiButton
            v-if="canEdit"
            variant="ghost"
            :disabled="busy !== null"
            @click="openEdit"
          >
            {{ t("page.experimentDetail.edit") }}
          </UiButton>
          <UiButton
            v-if="canDelete"
            variant="ghost"
            :disabled="busy !== null || auth.isDemoAccount"
            :title="auth.isDemoAccount ? t('common.demoGuarded') : undefined"
            @click="openDelete"
          >
            {{ t("page.experimentDetail.delete") }}
          </UiButton>
        </div>

        <p v-if="experiment.status === 'running'" class="detail-hint">
          {{ t("page.experimentDetail.editLockedRunning") }}
        </p>
        <p v-if="actionError" class="detail-error" role="alert">
          {{ actionError }}
        </p>
      </UiCard>

      <UiCard
        :title="t('page.experimentDetail.variantsTitle')"
        :description="
          t('page.experimentDetail.variantsDescription', {
            count: experiment.variants.length,
          })
        "
      >
        <p
          v-if="experiment.variants.length === 0"
          class="detail-state"
        >
          {{ t("page.experimentDetail.variantsEmpty") }}
        </p>
        <div v-else class="variant-list">
          <article
            v-for="variant in experiment.variants"
            :key="variant.id"
            class="variant-card"
          >
            <header class="variant-card__head">
              <code class="variant-card__key">{{ variant.key }}</code>
              <span class="variant-card__name">{{ variant.name }}</span>
              <UiBadge :variant="variant.isControl ? 'accent' : 'neutral'">
                {{
                  variant.isControl
                    ? t("page.experimentDetail.variantControl")
                    : t("page.experimentDetail.variantTreatment")
                }}
              </UiBadge>
              <span class="variant-card__share">
                {{
                  t("page.experimentDetail.variantShare", {
                    value: formatPercent(variantSharePercent(variant)),
                  })
                }}
              </span>
            </header>
            <p class="variant-card__range">{{ subRangeText(variant) }}</p>
            <div class="variant-card__payload">
              <span class="variant-card__payload-label">
                {{ t("page.experimentDetail.payload") }}
              </span>
              <pre class="variant-card__code">{{ displayPayload(variant.payload) }}</pre>
            </div>
          </article>
        </div>
      </UiCard>

      <UiCard
        :title="t('page.experimentDetail.metricsTitle')"
        :description="
          t('page.experimentDetail.metricsDescription', {
            count: experiment.metrics.length,
          })
        "
      >
        <template v-if="canWrite" #actions>
          <UiButton size="sm" variant="secondary" @click="openAttach">
            {{ t("page.experimentDetail.attach") }}
          </UiButton>
        </template>

        <p v-if="metricsError" class="detail-error" role="alert">
          {{ metricsError }}
        </p>

        <UiTable
          :columns="metricColumns"
          :rows="experiment.metrics"
          row-key="metric_id"
          :empty-text="t('page.experimentDetail.metricsEmpty')"
        >
          <template #cell-name="{ row }">
            <span class="metric-name">{{ row.name }}</span>
          </template>
          <template #cell-is_guardrail="{ row }">
            <UiBadge :variant="row.is_guardrail ? 'warning' : 'neutral'">
              {{
                row.is_guardrail
                  ? t("page.metrics.guardrailYes")
                  : t("page.metrics.guardrailNo")
              }}
            </UiBadge>
          </template>
          <template #cell-is_primary="{ row }">
            <UiBadge v-if="row.is_primary" variant="accent">
              {{ t("page.experimentDetail.primaryBadge") }}
            </UiBadge>
            <span v-else class="metric-secondary">—</span>
          </template>
          <template #cell-actions="{ row }">
            <div v-if="canWrite" class="metric-actions">
              <UiButton
                v-if="!row.is_primary"
                size="sm"
                variant="ghost"
                :loading="metricBusy === row.metric_id"
                :disabled="metricBusy !== null"
                @click="setPrimaryMetric(row)"
              >
                {{ t("page.experimentDetail.setPrimary") }}
              </UiButton>
              <UiButton
                v-if="!row.is_primary"
                size="sm"
                variant="danger"
                :disabled="metricBusy !== null"
                @click="detachMetric(row)"
              >
                {{ t("page.experimentDetail.detach") }}
              </UiButton>
            </div>
          </template>
        </UiTable>

        <p
          v-if="experiment.metrics.some((metric) => metric.is_primary)"
          class="detail-hint"
        >
          {{ t("page.experimentDetail.primaryLocked") }}
        </p>
      </UiCard>

      <UiCard
        :title="t('page.experimentReport.title')"
        :description="t('page.experimentReport.description')"
      >
        <template #actions>
          <UiButton
            size="sm"
            variant="secondary"
            :loading="exportBusy === 'csv'"
            :disabled="
              exportBusy !== null || experiment.metrics.length === 0
            "
            @click="exportReport('csv')"
          >
            {{
              exportBusy === "csv"
                ? t("page.experimentReport.exporting")
                : t("page.experimentReport.exportCsv")
            }}
          </UiButton>
          <UiButton
            size="sm"
            variant="secondary"
            :loading="exportBusy === 'json'"
            :disabled="
              exportBusy !== null || experiment.metrics.length === 0
            "
            @click="exportReport('json')"
          >
            {{
              exportBusy === "json"
                ? t("page.experimentReport.exporting")
                : t("page.experimentReport.exportJson")
            }}
          </UiButton>
          <UiButton
            v-if="canWrite"
            size="sm"
            variant="secondary"
            :loading="reportBusy"
            :disabled="
              reportBusy || reportLoading || experiment.metrics.length === 0
            "
            @click="refreshReport"
          >
            {{
              reportBusy
                ? t("page.experimentReport.refreshing")
                : t("page.experimentReport.refresh")
            }}
          </UiButton>
        </template>

        <p v-if="reportRefreshError" class="detail-error" role="alert">
          {{ reportRefreshError }}
        </p>

        <p v-if="exportError" class="detail-error" role="alert">
          {{ exportError }}
        </p>

        <p v-if="experiment.metrics.length === 0" class="detail-state">
          {{ t("page.experimentReport.empty") }}
        </p>

        <p v-else-if="reportLoading" class="detail-state">
          {{ t("common.loading") }}
        </p>

        <template v-else-if="reportError">
          <p class="detail-error" role="alert">{{ reportError }}</p>
          <UiButton size="sm" variant="ghost" @click="loadReport">
            {{ t("common.retry") }}
          </UiButton>
        </template>

        <template v-else-if="report">
          <div class="report-meta">
            <span>
              {{
                t("page.experimentReport.computedAt", {
                  time: formatDateTime(report.computed_at),
                })
              }}
            </span>
            <span>{{ reportDayRange() }}</span>
            <span>
              {{
                t("page.experimentReport.configVersion", {
                  version: report.config_version,
                })
              }}
            </span>
          </div>

          <div
            v-if="report.srm.breached"
            class="report-banner report-banner--danger"
            role="alert"
          >
            <UiBadge variant="danger">
              {{ t("page.experimentReport.srmBadge") }}
            </UiBadge>
            <span class="report-banner__text">
              {{ t("page.experimentReport.srmBreached") }}
            </span>
            <span class="report-banner__meta">
              {{ t("page.experimentReport.pValue") }}
              {{ formatPValue(report.srm.p) }}
            </span>
          </div>
          <div
            v-else-if="!report.srm.available"
            class="report-banner report-banner--muted"
          >
            {{ t("page.experimentReport.srmUnavailable") }}
          </div>
          <div v-else class="report-banner report-banner--success">
            <UiBadge variant="success">
              {{ t("page.experimentReport.srmOk") }}
            </UiBadge>
            <span class="report-banner__meta">
              {{ t("page.experimentReport.pValue") }}
              {{ formatPValue(report.srm.p) }}
            </span>
          </div>

          <section class="report-section">
            <h3 class="report-section__title">
              {{
                t("page.experimentReport.primaryTitle", {
                  name:
                    primaryReport.metric?.name ??
                    t("page.experimentReport.primaryFallback"),
                })
              }}
            </h3>
            <p v-if="primaryReport.rows.length === 0" class="detail-state">
              {{ t("page.experimentReport.noPrimary") }}
            </p>
            <UiTable
              v-else
              :columns="primaryReportColumns"
              :rows="primaryReport.rows"
              row-key="key"
            >
              <template #cell-variant="{ row }">
                <div class="report-variant">
                  <code class="report-variant__key">{{ row.key }}</code>
                  <span class="report-variant__name">{{ row.name }}</span>
                  <UiBadge v-if="row.is_control" variant="accent">
                    {{ t("page.experimentDetail.variantControl") }}
                  </UiBadge>
                </div>
              </template>
              <template #cell-value="{ row }">
                <span class="report-mono">
                  {{ formatReportValue(row.value, row.aggregation) }}
                </span>
              </template>
              <template #cell-upliftRel="{ row }">
                <span v-if="row.is_control" class="report-muted">
                  {{ t("page.experimentReport.baseline") }}
                </span>
                <UiBadge
                  v-else-if="row.upliftRel !== null"
                  :variant="upliftTone(row.upliftRel, row.direction)"
                >
                  {{ formatSignedPercent(row.upliftRel) }}
                </UiBadge>
                <span v-else class="report-muted">—</span>
              </template>
              <template #cell-pValue="{ row }">
                <span class="report-mono">
                  {{ row.is_control ? "—" : formatPValue(row.pValue) }}
                </span>
              </template>
              <template #cell-significant="{ row }">
                <span v-if="row.is_control" class="report-muted">—</span>
                <UiBadge
                  v-else
                  :variant="row.significant ? 'success' : 'neutral'"
                >
                  {{
                    row.significant
                      ? t("page.experimentReport.significant")
                      : t("page.experimentReport.notSignificant")
                  }}
                </UiBadge>
              </template>
            </UiTable>
          </section>

          <section class="report-section">
            <h3 class="report-section__title">
              {{ t("page.experimentReport.guardrailsTitle") }}
            </h3>
            <UiTable
              :columns="guardrailReportColumns"
              :rows="reportGuardrailRows"
              :row-key="guardrailRowKey"
              :empty-text="t('page.experimentReport.guardrailsEmpty')"
            >
              <template #cell-control_value="{ row }">
                <span class="report-mono">
                  {{ formatReportNumber(row.control_value) }}
                </span>
              </template>
              <template #cell-variant_value="{ row }">
                <span
                  class="report-mono"
                  :class="{ 'report-mono--danger': row.breached }"
                >
                  {{ formatReportNumber(row.variant_value) }}
                </span>
              </template>
              <template #cell-p_value="{ row }">
                <span class="report-mono">
                  {{ formatPValue(row.p_value) }}
                </span>
              </template>
              <template #cell-breached="{ row }">
                <UiBadge v-if="row.breached" variant="danger">
                  {{ t("page.experimentReport.breached") }}
                </UiBadge>
                <span v-else class="report-muted">
                  {{ t("page.experimentReport.normal") }}
                </span>
              </template>
            </UiTable>
          </section>

          <SliceExplorer
            :experiment-id="experiment.id"
            :primary-metric-id="report.primary_metric_id"
          />

          <section
            class="report-conclusion"
            :class="`report-conclusion--${report.suggested_conclusion.type}`"
          >
            <div class="report-conclusion__head">
              <span class="report-section__title">
                {{ t("page.experimentReport.conclusionTitle") }}
              </span>
              <UiBadge
                :variant="conclusionTone(report.suggested_conclusion.type)"
              >
                {{ conclusionLabel(report.suggested_conclusion.type) }}
              </UiBadge>
            </div>
            <p class="report-conclusion__text">
              {{ report.suggested_conclusion.text }}
            </p>
            <p
              v-if="report.suggested_conclusion.variant_key"
              class="report-conclusion__variant"
            >
              {{
                t("page.experimentReport.conclusionVariant", {
                  variant: report.suggested_conclusion.variant_key,
                })
              }}
            </p>
          </section>
        </template>
      </UiCard>

      <UiCard
        :title="t('page.experimentLinks.title')"
        :description="t('page.experimentLinks.description')"
      >
        <p v-if="!canWrite" class="detail-note">
          {{ t("page.experimentLinks.viewerNote") }}
        </p>

        <p v-if="!linkStateKnown" class="detail-hint" role="status">
          {{
            linkStateLoading
              ? t("page.experimentLinks.stateLoading")
              : t("page.experimentLinks.stateUnknown")
          }}
        </p>

        <section class="link-section">
          <header class="link-section__head">
            <h3 class="link-section__title">
              {{ t("page.experimentLinks.qjTitle") }}
            </h3>
            <UiBadge
              :variant="linkStateKnown && qjConfigured ? 'success' : 'neutral'"
            >
              {{ qjBadgeLabel }}
            </UiBadge>
            <span v-if="qjBatch !== null" class="link-section__meta">
              {{ t("page.experimentLinks.batch", { batch: qjBatch }) }}
            </span>
          </header>
          <p class="detail-hint">
            {{ t("page.experimentLinks.qjDescription") }}
          </p>

          <template v-if="canWrite">
            <label class="detail-check">
              <input
                v-model="qjEnabled"
                type="checkbox"
                :disabled="qjBusy || !linkStateKnown"
              />
              <span>{{ t("page.experimentLinks.qjEnable") }}</span>
            </label>

            <div v-if="qjEnabled" class="link-config">
              <p class="detail-hint">
                {{ t("page.experimentLinks.qjReadbackHint") }}
              </p>
              <label class="detail-field">
                <span class="detail-field__label">
                  {{ t("page.experimentLinks.queriesLabel") }}
                </span>
                <textarea
                  v-model="qjQueriesCsv"
                  class="detail-textarea detail-textarea--code"
                  rows="3"
                  spellcheck="false"
                  :placeholder="t('page.experimentLinks.queriesPlaceholder')"
                  :disabled="qjBusy || !linkStateKnown"
                />
                <span class="detail-hint">
                  {{ t("page.experimentLinks.queriesHint") }}
                </span>
              </label>

              <div class="link-variants">
                <span class="detail-field__label">
                  {{ t("page.experimentLinks.variantResultsLabel") }}
                </span>
                <p class="detail-hint">
                  {{ t("page.experimentLinks.variantResultsHint") }}
                </p>
                <div
                  v-for="variant in experiment.variants"
                  :key="variant.id"
                  class="link-variant"
                >
                  <code class="link-variant__key">{{ variant.key }}</code>
                  <textarea
                    v-model="qjVariantCsv[variant.key]"
                    class="detail-textarea detail-textarea--code"
                    rows="3"
                    spellcheck="false"
                    :placeholder="
                      t('page.experimentLinks.variantResultsPlaceholder')
                    "
                    :disabled="qjBusy || !linkStateKnown"
                  />
                </div>
                <p
                  v-if="experiment.variants.length === 0"
                  class="detail-state"
                >
                  {{ t("page.experimentDetail.variantsEmpty") }}
                </p>
              </div>
            </div>

            <div class="link-actions">
              <UiButton
                size="sm"
                variant="secondary"
                :loading="qjBusy"
                :disabled="qjBusy || !linkStateKnown"
                @click="saveQjConfig"
              >
                {{
                  qjBusy
                    ? t("page.experimentLinks.qjSaving")
                    : t("page.experimentLinks.qjSave")
                }}
              </UiButton>
              <UiButton
                v-if="qjConfigured"
                size="sm"
                variant="primary"
                :loading="launchBusy"
                :disabled="!canLaunchQj || launchBusy"
                @click="launchQj"
              >
                {{
                  launchBusy
                    ? t("page.experimentLinks.launching")
                    : t("page.experimentLinks.launch")
                }}
              </UiButton>
              <RouterLink class="detail-link" to="/links">
                {{ t("page.experimentLinks.manageLinks") }}
              </RouterLink>
            </div>

            <p v-if="qjConfigured && !canLaunchQj" class="detail-hint">
              {{ t("page.experimentLinks.launchStatusHint") }}
            </p>
            <p v-if="qjSaveError" class="detail-error" role="alert">
              {{ qjSaveError }}
            </p>
            <p v-if="qjNotice" class="link-notice">{{ qjNotice }}</p>
            <p v-if="launchError" class="detail-error" role="alert">
              {{ launchError }}
            </p>
            <p v-if="launchNotice" class="link-notice">{{ launchNotice }}</p>
          </template>

          <p
            v-if="!canWrite && linkStateKnown && !qjConfigured"
            class="detail-state"
          >
            {{ t("page.experimentLinks.qjDisabledEmpty") }}
          </p>

          <template v-if="qjConfigured">
            <div class="link-rounds">
              <span class="link-section__subtitle">
                {{ t("page.experimentLinks.roundsTitle") }}
              </span>
              <p v-if="qjRoundRows.length === 0" class="detail-state">
                {{ t("page.experimentLinks.noRounds") }}
              </p>
              <div v-else class="link-chips">
                <span
                  v-for="row in qjRoundRows"
                  :key="row.key"
                  class="link-chip"
                >
                  <code class="link-chip__key">{{ row.key }}</code>
                  <UiBadge :variant="qjRoundTone(row.status)">
                    {{ qjRoundLabel(row.status) }}
                  </UiBadge>
                </span>
              </div>
            </div>

            <UiTable
              :columns="qjColumns"
              :rows="qjRows"
              row-key="key"
              :empty-text="t('page.experimentLinks.noRounds')"
            >
              <template #cell-key="{ row }">
                <div class="link-variant-label">
                  <code class="link-variant__key">{{ row.key }}</code>
                  <span class="link-variant__name">{{ row.name }}</span>
                </div>
              </template>
              <template #cell-status="{ row }">
                <UiBadge :variant="qjRoundTone(row.status)">
                  {{ qjRoundLabel(row.status) }}
                </UiBadge>
              </template>
              <template #cell-ndcg="{ row }">
                <span class="report-mono">{{ formatNdcg(row.ndcg) }}</span>
              </template>
              <template #cell-error="{ row }">
                <span v-if="row.error" class="link-error-text">
                  {{ row.error }}
                </span>
                <span v-else class="report-muted">—</span>
              </template>
            </UiTable>
          </template>
        </section>

        <section class="link-section">
          <header class="link-section__head">
            <h3 class="link-section__title">
              {{ t("page.experimentLinks.sbTitle") }}
            </h3>
            <UiBadge
              :variant="linkStateKnown && sbConfigured ? 'warning' : 'neutral'"
            >
              {{ sbBadgeLabel }}
            </UiBadge>
          </header>
          <p class="detail-hint">
            {{ t("page.experimentLinks.sbDescription") }}
          </p>

          <template v-if="canWrite">
            <label class="detail-check">
              <input
                v-model="sbEnabled"
                type="checkbox"
                :disabled="sbBusy || !linkStateKnown"
              />
              <span>{{ t("page.experimentLinks.sbEnable") }}</span>
            </label>
            <div class="link-actions">
              <UiButton
                size="sm"
                variant="secondary"
                :loading="sbBusy"
                :disabled="sbBusy || !linkStateKnown"
                @click="saveSbConfig"
              >
                {{
                  sbBusy
                    ? t("page.experimentLinks.sbSaving")
                    : t("page.experimentLinks.sbSave")
                }}
              </UiButton>
            </div>
            <p v-if="sbSaveError" class="detail-error" role="alert">
              {{ sbSaveError }}
            </p>
            <p v-if="sbNotice" class="link-notice">{{ sbNotice }}</p>
          </template>

          <div v-if="report && report.sb" class="link-degraded" role="status">
            <UiBadge variant="warning">
              {{ t("page.experimentLinks.sbDegradedBadge") }}
            </UiBadge>
            <span class="report-banner__text">
              {{ sbReasonLabel(report.sb.reason) }}
            </span>
          </div>
          <p v-else-if="linkStateKnown && !sbConfigured" class="detail-state">
            {{ t("page.experimentLinks.sbDisabled") }}
          </p>
        </section>
      </UiCard>

      <UiCard
        :title="t('page.experimentDetail.versionsTitle')"
        :description="
          t('page.experimentDetail.versionsDescription', {
            count: experiment.versions.length,
          })
        "
      >
        <UiTable
          :columns="versionColumns"
          :rows="experiment.versions"
          row-key="version"
          :empty-text="t('page.experimentDetail.versionsEmpty')"
        />
      </UiCard>
    </template>

    <AdminModal
      v-if="experiment && canWrite && dialog === 'edit'"
      :title="t('page.experimentDetail.editTitle')"
      :description="t('page.experimentDetail.editDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form id="edit-experiment-form" class="detail-form" @submit.prevent="submitEdit">
        <UiInput
          v-model="editForm.name"
          :label="t('page.experimentDetail.editName')"
          maxlength="128"
          :disabled="pending"
          required
        />
        <UiInput
          v-model="editForm.trafficShare"
          type="number"
          min="0.01"
          max="100"
          step="0.01"
          :label="t('page.experimentDetail.editTrafficShare')"
          :hint="t('page.experimentDetail.editTrafficShareHint')"
          :disabled="pending"
          required
        />

        <div class="edit-variants">
          <div class="edit-variants__head">
            <span class="detail-field__label">
              {{ t("page.experimentDetail.editVariants") }}
            </span>
            <span
              class="edit-variants__total"
              :class="{ 'edit-variants__total--invalid': editShareInvalid }"
            >
              {{
                t("page.experimentDetail.editShareTotal", {
                  total: Math.round(editShareTotal * 100) / 100,
                })
              }}
            </span>
          </div>

          <div
            v-for="(variant, index) in editForm.variants"
            :key="index"
            class="edit-variant"
          >
            <div class="edit-variant__head">
              <span class="edit-variant__index">
                {{
                  t("page.experimentDetail.editVariantIndex", {
                    index: index + 1,
                  })
                }}
              </span>
              <UiButton
                size="sm"
                variant="ghost"
                :disabled="pending || editForm.variants.length <= 2"
                @click="removeEditVariant(index)"
              >
                {{ t("page.experimentDetail.editRemoveVariant") }}
              </UiButton>
            </div>

            <div class="edit-variant__grid">
              <UiInput
                v-model="variant.key"
                :label="t('page.experimentDetail.editVariantKey')"
                maxlength="32"
                :disabled="pending"
                required
              />
              <UiInput
                v-model="variant.name"
                :label="t('page.experimentDetail.editVariantName')"
                maxlength="64"
                :disabled="pending"
                required
              />
              <UiInput
                v-model="variant.share"
                type="number"
                min="0"
                max="100"
                step="any"
                :label="t('page.experimentDetail.editVariantShare')"
                :disabled="pending"
                required
              />
              <label class="edit-variant__control">
                <input
                  type="radio"
                  name="edit-variant-control"
                  :checked="variant.is_control"
                  :disabled="pending"
                  @change="setEditControl(index)"
                />
                <span>{{ t("page.experimentDetail.variantControl") }}</span>
              </label>
            </div>

            <label class="detail-field">
              <span class="detail-field__label">
                {{ t("page.experimentDetail.editVariantPayload") }}
              </span>
              <textarea
                v-model="variant.payload"
                class="detail-textarea detail-textarea--code"
                rows="2"
                spellcheck="false"
                :disabled="pending"
              />
            </label>
          </div>

          <UiButton
            size="sm"
            variant="ghost"
            :disabled="pending || editForm.variants.length >= MAX_VARIANTS"
            @click="addEditVariant"
          >
            {{ t("page.experimentDetail.editAddVariant") }}
          </UiButton>
        </div>

        <p v-if="formError" class="detail-error" role="alert">{{ formError }}</p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="edit-experiment-form"
          variant="primary"
          :loading="pending"
        >
          {{
            pending
              ? t("page.experimentDetail.editSaving")
              : t("page.experimentDetail.editSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="experiment && canWrite && dialog === 'conclude'"
      :title="t('page.experimentDetail.concludeTitle')"
      :description="t('page.experimentDetail.concludeDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form
        id="conclude-experiment-form"
        class="detail-form"
        @submit.prevent="submitConclude"
      >
        <fieldset class="decision-fieldset">
          <legend class="detail-field__label">
            {{ t("page.experimentDetail.decisionTypeLabel") }}
          </legend>
          <label
            v-for="type in DECISION_TYPES"
            :key="type"
            class="decision-option"
          >
            <input
              v-model="concludeForm.type"
              type="radio"
              name="decision-type"
              :value="type"
              :disabled="pending"
            />
            <span>{{ decisionTypeLabel(type) }}</span>
          </label>
        </fieldset>

        <label class="detail-field">
          <span class="detail-field__label">
            {{ t("page.experimentDetail.decisionVariantLabel") }}
          </span>
          <select
            v-model="concludeForm.variantKey"
            class="detail-select"
            :disabled="pending || concludeForm.type !== 'rollout'"
          >
            <option value="">
              {{ t("page.experimentDetail.decisionVariantPlaceholder") }}
            </option>
            <option
              v-for="variant in experiment.variants"
              :key="variant.id"
              :value="variant.key"
            >
              {{ variant.key }} · {{ variant.name }}
            </option>
          </select>
          <span class="detail-hint">
            {{ t("page.experimentDetail.decisionVariantHint") }}
          </span>
        </label>

        <label class="detail-field">
          <span class="detail-field__label">
            {{ t("page.experimentDetail.reasonLabel") }}
          </span>
          <textarea
            v-model="concludeForm.reason"
            class="detail-textarea"
            rows="3"
            maxlength="500"
            :placeholder="t('page.experimentDetail.reasonPlaceholder')"
            :disabled="pending"
            required
          />
        </label>

        <p v-if="formError" class="detail-error" role="alert">{{ formError }}</p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="conclude-experiment-form"
          variant="primary"
          :loading="pending"
        >
          {{
            pending
              ? t("page.experimentDetail.concluding")
              : t("page.experimentDetail.concludeSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="experiment && canWrite && dialog === 'delete'"
      :title="t('page.experimentDetail.deleteTitle')"
      :description="
        t('page.experimentDetail.deleteDescription', {
          name: experiment.name,
        })
      "
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <p class="detail-hint">{{ t("page.experimentDetail.deleteWarning") }}</p>
      <p v-if="formError" class="detail-error" role="alert">{{ formError }}</p>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          variant="danger"
          :loading="pending"
          @click="submitDelete"
        >
          {{
            pending
              ? t("page.experimentDetail.deleting")
              : t("page.experimentDetail.deleteSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>
    <AdminModal
      v-if="experiment && canWrite && dialog === 'attach'"
      :title="t('page.experimentDetail.attachTitle')"
      :description="t('page.experimentDetail.attachDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form
        id="attach-metric-form"
        class="detail-form"
        @submit.prevent="submitAttach"
      >
        <label class="detail-field">
          <span class="detail-field__label">
            {{ t("page.experimentDetail.attachSelect") }}
          </span>
          <select
            v-model="attachForm.metricId"
            class="detail-select"
            :disabled="pending || libraryLoading"
          >
            <option value="">
              {{ t("page.experimentDetail.attachPlaceholder") }}
            </option>
            <option
              v-for="metric in availableMetrics"
              :key="metric.id"
              :value="metric.id"
            >
              {{ metric.name }} · {{ aggregationLabel(metric.aggregation) }}
            </option>
          </select>
        </label>

        <p v-if="libraryLoading" class="detail-hint">
          {{ t("common.loading") }}
        </p>
        <template v-else-if="libraryError">
          <p class="detail-error" role="alert">{{ libraryError }}</p>
          <UiButton size="sm" variant="ghost" @click="loadMetricLibrary">
            {{ t("common.retry") }}
          </UiButton>
        </template>
        <p v-else-if="availableMetrics.length === 0" class="detail-hint">
          {{ t("page.experimentDetail.attachNoMetrics") }}
          <RouterLink class="detail-link" to="/metrics">
            {{ t("page.experimentDetail.attachGoToLibrary") }}
          </RouterLink>
        </p>

        <label class="detail-check">
          <input
            v-model="attachForm.isPrimary"
            type="checkbox"
            :disabled="pending || experiment.metrics.length === 0"
          />
          <span>{{ t("page.experimentDetail.attachPrimary") }}</span>
        </label>
        <p class="detail-hint">
          {{ t("page.experimentDetail.attachPrimaryHint") }}
        </p>

        <p v-if="formError" class="detail-error" role="alert">{{ formError }}</p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="attach-metric-form"
          variant="primary"
          :loading="pending"
          :disabled="libraryLoading || availableMetrics.length === 0"
        >
          {{
            pending
              ? t("page.experimentDetail.attaching")
              : t("page.experimentDetail.attachSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>
  </section>
</template>

<style scoped>
.detail-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
}

.detail-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.detail-back {
  display: inline-block;
  margin-bottom: var(--space-2);
  color: var(--fg-muted);
  font-size: 12px;
}

.detail-back:hover {
  color: var(--fg);
  text-decoration: none;
}

.detail-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
}

.detail-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.detail-description {
  margin: var(--space-1) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.detail-state {
  margin: 0;
  padding: var(--space-4) 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.detail-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}

.detail-note,
.detail-hint {
  margin: var(--space-2) 0 0;
  color: var(--fg-subtle);
  font-size: 12px;
  line-height: 1.5;
}

.detail-link {
  color: var(--accent);
}

.detail-check {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--fg-muted);
  font-size: 13px;
  cursor: pointer;
}

.detail-check input {
  accent-color: var(--accent);
}

.metric-name {
  font-weight: 500;
}

.metric-secondary {
  color: var(--fg-subtle);
}

.metric-actions {
  display: inline-flex;
  justify-content: flex-end;
  gap: var(--space-1);
}

.report-meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-4);
  margin-bottom: var(--space-4);
  color: var(--fg-subtle);
  font-size: 12px;
}

.report-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: 13px;
}

.report-banner--danger {
  border-color: var(--danger);
  background: var(--danger-soft);
  color: var(--danger);
}

.report-banner--success {
  border-color: var(--success);
  background: var(--success-soft);
  color: var(--fg-muted);
}

.report-banner--muted {
  background: var(--bg-subtle);
  color: var(--fg-muted);
}

.report-banner__text {
  flex: 1;
  min-width: 160px;
}

.report-banner__meta {
  color: inherit;
  font-family: var(--font-mono);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.report-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-4);
}

.report-section__title {
  margin: 0;
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 600;
}

.report-variant {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.report-variant__key {
  padding: 1px var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 12px;
}

.report-variant__name {
  color: var(--fg-muted);
  font-size: 13px;
}

.report-mono {
  font-family: var(--font-mono);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.report-mono--danger {
  color: var(--danger);
  font-weight: 600;
}

.report-muted {
  color: var(--fg-subtle);
}

.report-conclusion {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-6);
  padding: var(--space-4);
  border: 1px solid var(--border);
  border-left-width: 3px;
  border-radius: var(--radius);
  background: var(--bg-subtle);
}

.report-conclusion__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.report-conclusion__text {
  margin: 0;
  color: var(--fg);
  font-size: 13px;
  line-height: 1.6;
}

.report-conclusion__variant {
  margin: 0;
  color: var(--fg-muted);
  font-size: 12px;
}

.report-conclusion--rollout {
  border-left-color: var(--success);
}

.report-conclusion--rollback {
  border-left-color: var(--danger);
}

.report-conclusion--investigate {
  border-left-color: var(--warning);
}

.report-conclusion--extend {
  border-left-color: var(--accent);
}

.detail-meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--space-4);
  margin: 0;
}

.detail-meta__item {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.detail-meta__label {
  color: var(--fg-subtle);
  font-size: 12px;
}

.detail-meta__value {
  margin: 0;
  color: var(--fg);
  font-size: 13px;
}

.detail-meta__mono {
  font-family: var(--font-mono);
  font-size: 12px;
}

.detail-decision {
  margin-top: var(--space-4);
  padding-top: var(--space-4);
  border-top: 1px solid var(--border);
}

.detail-decision__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.detail-decision__variant {
  color: var(--fg-muted);
  font-family: var(--font-mono);
  font-size: 12px;
}

.detail-decision__reason {
  margin: var(--space-2) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
  line-height: 1.6;
  white-space: pre-wrap;
}

.detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.variant-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.variant-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-subtle);
}

.variant-card__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.variant-card__key {
  padding: 1px var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 12px;
}

.variant-card__name {
  color: var(--fg);
  font-size: 13px;
  font-weight: 600;
}

.variant-card__share {
  margin-left: auto;
  color: var(--fg-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.variant-card__range {
  margin: 0;
  color: var(--fg-subtle);
  font-family: var(--font-mono);
  font-size: 12px;
}

.variant-card__payload {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.variant-card__payload-label {
  color: var(--fg-subtle);
  font-size: 12px;
}

.variant-card__code {
  max-height: 220px;
  margin: 0;
  padding: var(--space-2) var(--space-3);
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg-muted);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
}

.link-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.link-section + .link-section {
  margin-top: var(--space-6);
  padding-top: var(--space-4);
  border-top: 1px solid var(--border);
}

.link-section__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.link-section__title {
  margin: 0;
  color: var(--fg);
  font-size: 14px;
  font-weight: 600;
}

.link-section__subtitle {
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 600;
}

.link-section__meta {
  margin-left: auto;
  color: var(--fg-subtle);
  font-family: var(--font-mono);
  font-size: 12px;
}

.link-config {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.link-variants {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.link-variant {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-subtle);
}

.link-variant__key {
  align-self: flex-start;
  padding: 1px var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 12px;
}

.link-variant__name {
  color: var(--fg-muted);
  font-size: 13px;
}

.link-variant-label {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.link-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.link-notice {
  margin: 0;
  color: var(--success);
  font-size: 12px;
}

.link-rounds {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-2);
}

.link-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.link-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}

.link-chip__key {
  padding: 1px var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 12px;
}

.link-error-text {
  color: var(--danger);
  font-size: 12px;
  word-break: break-word;
}

.link-degraded {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--warning);
  border-radius: var(--radius-sm);
  background: var(--warning-soft);
}

.detail-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.detail-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.detail-field__label {
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
}

.detail-select {
  width: 100%;
  min-height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
}

.detail-select:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}

.detail-select:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.detail-textarea {
  width: 100%;
  min-height: 60px;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  resize: vertical;
  transition:
    border-color var(--transition),
    box-shadow var(--transition);
}

.detail-textarea:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}

.detail-textarea--code {
  font-family: var(--font-mono);
  font-size: 12px;
}

.edit-variants {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.edit-variants__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.edit-variants__total {
  color: var(--fg-subtle);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.edit-variants__total--invalid {
  color: var(--danger);
}

.edit-variant {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-subtle);
}

.edit-variant__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.edit-variant__index {
  color: var(--fg);
  font-size: 12px;
  font-weight: 600;
}

.edit-variant__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
  align-items: end;
}

.edit-variant__control {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 36px;
  color: var(--fg-muted);
  font-size: 13px;
  cursor: pointer;
}

.edit-variant__control input,
.decision-option input {
  accent-color: var(--accent);
}

.decision-fieldset {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin: 0;
  padding: 0;
  border: none;
}

.decision-fieldset legend {
  margin-bottom: var(--space-2);
  padding: 0;
}

.decision-option {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--fg-muted);
  font-size: 13px;
  cursor: pointer;
}

@media (max-width: 720px) {
  .edit-variant__grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
