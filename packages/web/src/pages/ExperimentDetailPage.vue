<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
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

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

function currentId(): string {
  const value = route.params.id;
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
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
  if (id === "") {
    experiment.value = null;
    loading.value = false;
    loadError.value = t("error.not_found");
    return;
  }

  loading.value = true;
  loadError.value = null;
  if (experiment.value?.id !== id) experiment.value = null;

  try {
    const detail = await api<ExperimentDetail>(
      "/api/actions/experiment.get",
      { method: "POST", body: JSON.stringify({ id }) },
    );
    if (seq !== requestSeq) return;
    experiment.value = detail;
    actionError.value = null;
    void loadLayers();
  } catch (cause) {
    if (seq === requestSeq) loadError.value = messageFor(cause);
  } finally {
    if (seq === requestSeq) loading.value = false;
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
 * The worker rejects attaching an already-linked metric, so promoting a
 * secondary metric means detaching it first and re-attaching it with
 * `is_primary: true` (which performs the atomic primary swap).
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
    await api("/api/actions/metric.detach", {
      method: "POST",
      body: JSON.stringify({
        experiment_id: exp.id,
        metric_id: metric.metric_id,
      }),
    });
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
    // A failed re-attach can leave the secondary detached, so always re-read.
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
  if (experiment.value === null || !canDelete.value) return;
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
            :disabled="busy !== null"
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
          step="0.1"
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
                step="0.01"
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
  gap: var(--space-5);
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
