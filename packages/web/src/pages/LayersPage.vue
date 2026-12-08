<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
import { api } from "../api/client";
import { apiErrorMessage } from "../api/error-message";
import AdminModal from "../components/AdminModal.vue";
import SecretReveal from "../components/SecretReveal.vue";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";
import { useAuthStore } from "../stores/auth";
import { formatDateTime } from "../utils/datetime";

type ExperimentStatus =
  | "draft"
  | "running"
  | "paused"
  | "concluded"
  | "archived";

interface LayerExperiment {
  id: string;
  name: string;
  status: ExperimentStatus;
  rangeStart: number;
  rangeEnd: number;
}

interface Layer {
  id: string;
  name: string;
  salt: string;
  description: string | null;
  createdAt: string;
  experiments: LayerExperiment[];
}

interface CreatedLayer {
  id: string;
  name: string;
  salt: string;
  description: string | null;
  createdAt: string;
}

interface VariantDraft {
  key: string;
  name: string;
  share: string;
  payload: string;
  is_control: boolean;
}

interface VariantPayload {
  key: string;
  name: string;
  share: number;
  payload: unknown;
  is_control: boolean;
}

interface DistributionSegment {
  key: string;
  label: string;
  percent: number;
  background: string;
  status?: ExperimentStatus;
  free?: boolean;
  muted?: boolean;
}

interface SaltState {
  title: string;
  description: string;
  label: string;
  value: string;
}

type Dialog = "layer" | "experiment" | null;

/** Layer bucket space is `[0, 10000)`, so one bucket is 0.01 percent. */
const BUCKET_COUNT = 10_000;
const MAX_VARIANTS = 10;
const SEGMENT_COLORS = [
  "var(--accent)",
  "var(--success)",
  "var(--warning)",
  "var(--danger)",
];
/**
 * Paused/concluded experiments still reserve their buckets in the worker, so
 * they render as a muted hatch rather than looking like free space.
 */
const OCCUPYING_FILL =
  "repeating-linear-gradient(135deg, var(--border-strong) 0, var(--border-strong) 3px, var(--bg-subtle) 3px, var(--bg-subtle) 6px)";

const { t, te } = useI18n();
const auth = useAuthStore();
const canWrite = computed(
  () => auth.role === "tenant_admin" || auth.role === "experimenter",
);

const layers = ref<Layer[]>([]);
const loading = ref(false);
const loadError = ref<string | null>(null);

const dialog = ref<Dialog>(null);
const pending = ref(false);
const formError = ref<string | null>(null);
const selectedLayer = ref<Layer | null>(null);
const salt = ref<SaltState | null>(null);

const layerForm = reactive({ name: "", description: "" });
const experimentForm = reactive<{
  name: string;
  trafficShare: number;
  variants: VariantDraft[];
}>({ name: "", trafficShare: 20, variants: [] });

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

async function loadLayers(): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    layers.value = await api<Layer[]>("/api/actions/layer.list", {
      method: "POST",
      body: "{}",
    });
  } catch (cause) {
    loadError.value = messageFor(cause);
  } finally {
    loading.value = false;
  }
}

/** Draft and running are the only statuses drawn as active (colored) ranges. */
function isActiveStatus(status: ExperimentStatus): boolean {
  return status === "draft" || status === "running";
}

/**
 * Every non-archived experiment reserves its bucket range: the worker releases
 * a range only on archive, so paused and concluded experiments still block new
 * allocations and must occupy the distribution bar too.
 */
function occupiedExperiments(layer: Layer): LayerExperiment[] {
  return layer.experiments
    .filter((experiment) => experiment.status !== "archived")
    .sort((left, right) => left.rangeStart - right.rangeStart);
}

function activeExperiments(layer: Layer): LayerExperiment[] {
  return occupiedExperiments(layer).filter((experiment) =>
    isActiveStatus(experiment.status),
  );
}

function experimentPercent(experiment: LayerExperiment): number {
  return (experiment.rangeEnd - experiment.rangeStart) / (BUCKET_COUNT / 100);
}

function occupiedPercentTotal(layer: Layer): number {
  return occupiedExperiments(layer).reduce(
    (total, experiment) => total + experimentPercent(experiment),
    0,
  );
}

function freePercent(layer: Layer): number {
  return Math.max(0, 100 - occupiedPercentTotal(layer));
}

function colorForIndex(index: number): string {
  return SEGMENT_COLORS[index % SEGMENT_COLORS.length] ?? "var(--accent)";
}

function colorForExperiment(layer: Layer, experiment: LayerExperiment): string {
  if (!isActiveStatus(experiment.status)) return OCCUPYING_FILL;
  const index = activeExperiments(layer).findIndex(
    (item) => item.id === experiment.id,
  );
  return colorForIndex(index < 0 ? 0 : index);
}

function freeSegment(start: number, end: number): DistributionSegment {
  return {
    key: `free-${start}-${end}`,
    label: t("page.layers.free"),
    percent: (end - start) / (BUCKET_COUNT / 100),
    background: "var(--bg-hover)",
    free: true,
  };
}

/**
 * Walk every occupying range in order, filling only the genuine gaps with a
 * free segment so the bar always spans the full bucket space and paused or
 * concluded experiments are never mistaken for free capacity.
 */
function distributionOf(layer: Layer): DistributionSegment[] {
  const segments: DistributionSegment[] = [];
  const occupied = occupiedExperiments(layer);
  let cursor = 0;
  let activeIndex = 0;

  occupied.forEach((experiment) => {
    if (experiment.rangeStart > cursor) {
      segments.push(freeSegment(cursor, experiment.rangeStart));
    }
    const active = isActiveStatus(experiment.status);
    segments.push({
      key: experiment.id,
      label: experiment.name,
      percent: experimentPercent(experiment),
      background: active ? colorForIndex(activeIndex) : OCCUPYING_FILL,
      status: experiment.status,
      muted: !active,
    });
    if (active) activeIndex += 1;
    cursor = experiment.rangeEnd;
  });

  if (cursor < BUCKET_COUNT) {
    segments.push(freeSegment(cursor, BUCKET_COUNT));
  }
  return segments;
}

function formatPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return `${rounded}%`;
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
      return "neutral";
    case "archived":
      return "neutral";
  }
}

function openLayerDialog(): void {
  if (!canWrite.value) return;
  layerForm.name = "";
  layerForm.description = "";
  formError.value = null;
  dialog.value = "layer";
}

function defaultVariant(
  key: string,
  name: string,
  isControl: boolean,
): VariantDraft {
  return {
    key,
    name,
    share: "50",
    payload: "{}",
    is_control: isControl,
  };
}

function openExperimentDialog(layer: Layer): void {
  if (!canWrite.value) return;
  selectedLayer.value = layer;
  experimentForm.name = "";
  experimentForm.trafficShare = 20;
  experimentForm.variants = [
    defaultVariant("control", t("page.layers.controlName"), true),
    defaultVariant("treatment", t("page.layers.treatmentName"), false),
  ];
  formError.value = null;
  dialog.value = "experiment";
}

function closeDialog(): void {
  if (pending.value) return;
  dialog.value = null;
  selectedLayer.value = null;
  formError.value = null;
}

async function submitLayer(): Promise<void> {
  if (pending.value) return;
  const name = layerForm.name.trim();
  if (name === "") {
    formError.value = t("page.layers.nameRequired");
    return;
  }

  pending.value = true;
  formError.value = null;
  try {
    const created = await api<CreatedLayer>("/api/actions/layer.create", {
      method: "POST",
      body: JSON.stringify({
        name,
        description: layerForm.description.trim() || undefined,
      }),
    });
    dialog.value = null;
    salt.value = {
      title: t("page.layers.createdTitle"),
      description: t("page.layers.createdDescription", { name: created.name }),
      label: t("page.layers.saltLabel"),
      value: created.salt,
    };
    await loadLayers();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

const variantShareTotal = computed(() =>
  experimentForm.variants.reduce((total, variant) => {
    const share = Number.parseFloat(variant.share);
    return total + (Number.isFinite(share) ? share : 0);
  }, 0),
);

const variantShareInvalid = computed(
  () => Math.abs(variantShareTotal.value - 100) > 0.01,
);

function addVariant(): void {
  if (experimentForm.variants.length >= MAX_VARIANTS) return;
  experimentForm.variants.push({
    key: "",
    name: "",
    share: "0",
    payload: "{}",
    is_control: false,
  });
}

function removeVariant(index: number): void {
  if (experimentForm.variants.length <= 2) return;
  const [removed] = experimentForm.variants.splice(index, 1);
  if (removed?.is_control) {
    const first = experimentForm.variants[0];
    if (first !== undefined) first.is_control = true;
  }
}

function setControl(index: number): void {
  experimentForm.variants.forEach((variant, variantIndex) => {
    variant.is_control = variantIndex === index;
  });
}

/** Validate and convert the editor drafts into the action input shape. */
function buildVariants(): VariantPayload[] | null {
  const seen = new Set<string>();
  const built: VariantPayload[] = [];

  for (const [index, draft] of experimentForm.variants.entries()) {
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
      formError.value = t("page.layers.invalidVariants");
      return null;
    }
    seen.add(key);

    let payload: unknown = null;
    if (draft.payload.trim() !== "") {
      try {
        payload = JSON.parse(draft.payload) as unknown;
      } catch {
        formError.value = t("page.layers.invalidPayload", {
          key: key === "" ? String(index + 1) : key,
        });
        return null;
      }
    }

    built.push({ key, name, share: share / 100, payload, is_control: draft.is_control });
  }

  if (built.filter((variant) => variant.is_control).length !== 1) {
    formError.value = t("page.layers.invalidControl");
    return null;
  }
  if (variantShareInvalid.value) {
    formError.value = t("page.layers.shareInvalid");
    return null;
  }
  return built;
}

async function submitExperiment(): Promise<void> {
  if (pending.value || selectedLayer.value === null) return;

  const name = experimentForm.name.trim();
  if (name === "") {
    formError.value = t("page.layers.expNameRequired");
    return;
  }

  const trafficShare = Number(experimentForm.trafficShare);
  if (!Number.isFinite(trafficShare) || trafficShare <= 0 || trafficShare > 100) {
    formError.value = t("page.layers.trafficShareInvalid");
    return;
  }

  const variants = buildVariants();
  if (variants === null) return;

  pending.value = true;
  formError.value = null;
  try {
    await api<{
      id: string;
      rangeStart: number;
      rangeEnd: number;
      configVersion: number;
    }>("/api/actions/experiment.create", {
      method: "POST",
      body: JSON.stringify({
        layer_id: selectedLayer.value.id,
        name,
        traffic_share: trafficShare / 100,
        variants,
      }),
    });
    dialog.value = null;
    selectedLayer.value = null;
    await loadLayers();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

onMounted(loadLayers);
</script>

<template>
  <section class="layers-page">
    <header class="layers-header">
      <div>
        <h1 class="layers-title">{{ t("page.layers.title") }}</h1>
        <p class="layers-description">{{ t("page.layers.description") }}</p>
      </div>
      <UiButton v-if="canWrite" variant="primary" @click="openLayerDialog">
        {{ t("page.layers.create") }}
      </UiButton>
    </header>

    <p v-if="loadError" class="layers-error" role="alert">{{ loadError }}</p>

    <p v-if="loading" class="layers-state">{{ t("common.loading") }}</p>

    <UiCard v-else-if="!loadError && layers.length === 0">
      <p class="layers-empty">{{ t("page.layers.empty") }}</p>
    </UiCard>

    <div v-else class="layers-list">
      <UiCard
        v-for="layer in layers"
        :key="layer.id"
        padding="none"
      >
        <template #header>
          <div class="layer-heading">
            <h2 class="layer-heading__name">{{ layer.name }}</h2>
            <p class="layer-heading__description">
              {{ layer.description || t("page.layers.noDescription") }}
            </p>
          </div>
        </template>
        <template #actions>
          <UiButton
            v-if="canWrite"
            size="sm"
            variant="primary"
            @click="openExperimentDialog(layer)"
          >
            {{ t("page.layers.newExperiment") }}
          </UiButton>
        </template>

        <div class="layer-body">
          <div class="layer-meta">
            <span>
              {{ t("page.layers.saltLabel") }}
              <code class="layer-meta__salt">{{ layer.salt }}</code>
            </span>
            <span>{{ formatDateTime(layer.createdAt) }}</span>
          </div>

          <div
            class="layer-bar"
            role="img"
            :aria-label="t('page.layers.distributionAria', { name: layer.name })"
          >
            <div
              v-for="segment in distributionOf(layer)"
              :key="segment.key"
              class="layer-bar__segment"
              :class="{ 'layer-bar__segment--occupied': segment.muted }"
              :style="{ width: `${segment.percent}%`, background: segment.background }"
              :title="segment.label"
            />
          </div>

          <div class="layer-legend">
            <span
              v-for="experiment in occupiedExperiments(layer)"
              :key="experiment.id"
              class="layer-legend__item"
            >
              <span
                class="layer-legend__dot"
                :style="{ background: colorForExperiment(layer, experiment) }"
              />
              <span class="layer-legend__name">{{ experiment.name }}</span>
              <UiBadge :variant="statusVariant(experiment.status)">
                {{ statusLabel(experiment.status) }}
              </UiBadge>
              <span class="layer-legend__percent">
                {{ formatPercent(experimentPercent(experiment)) }}
              </span>
            </span>
            <span class="layer-legend__item">
              <span class="layer-legend__dot layer-legend__dot--free" />
              <span class="layer-legend__name">{{ t("page.layers.free") }}</span>
              <span class="layer-legend__percent">
                {{ formatPercent(freePercent(layer)) }}
              </span>
            </span>
          </div>

          <p
            v-if="activeExperiments(layer).length === 0"
            class="layer-note"
          >
            {{ t("page.layers.noActiveExperiments") }}
          </p>
        </div>
      </UiCard>
    </div>

    <AdminModal
      v-if="canWrite && dialog === 'layer'"
      :title="t('page.layers.createTitle')"
      :description="t('page.layers.createDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form id="create-layer-form" class="layers-form" @submit.prevent="submitLayer">
        <UiInput
          v-model="layerForm.name"
          :label="t('page.layers.name')"
          :placeholder="t('page.layers.namePlaceholder')"
          maxlength="64"
          :disabled="pending"
          required
        />
        <UiInput
          v-model="layerForm.description"
          :label="t('page.layers.descriptionLabel')"
          :placeholder="t('page.layers.descriptionPlaceholder')"
          maxlength="256"
          :disabled="pending"
        />
        <p v-if="formError" class="layers-error" role="alert">{{ formError }}</p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="create-layer-form"
          variant="primary"
          :loading="pending"
        >
          {{
            pending ? t("page.layers.creating") : t("page.layers.createSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="canWrite && dialog === 'experiment'"
      :title="t('page.layers.expTitle')"
      :description="t('page.layers.expDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form
        id="create-experiment-form"
        class="layers-form"
        @submit.prevent="submitExperiment"
      >
        <UiInput
          v-model="experimentForm.name"
          :label="t('page.layers.expName')"
          :placeholder="t('page.layers.expNamePlaceholder')"
          maxlength="128"
          :disabled="pending"
          required
        />

        <label class="layers-field">
          <span class="layers-field__label">
            {{ t("page.layers.trafficShare") }}
            <strong class="layers-field__value">
              {{
                t("page.layers.trafficShareValue", {
                  value: experimentForm.trafficShare,
                })
              }}
            </strong>
          </span>
          <input
            v-model.number="experimentForm.trafficShare"
            class="layers-range"
            type="range"
            min="1"
            max="100"
            step="1"
            :disabled="pending"
          />
          <span class="layers-hint">{{ t("page.layers.trafficShareHint") }}</span>
        </label>

        <div class="layers-variants">
          <div class="layers-variants__head">
            <span class="layers-field__label">{{ t("page.layers.variants") }}</span>
            <span
              class="layers-variants__total"
              :class="{ 'layers-variants__total--invalid': variantShareInvalid }"
            >
              {{
                t("page.layers.shareTotal", {
                  total: Math.round(variantShareTotal * 100) / 100,
                })
              }}
            </span>
          </div>

          <div
            v-for="(variant, index) in experimentForm.variants"
            :key="index"
            class="variant-card"
          >
            <div class="variant-card__head">
              <span class="variant-card__index">
                {{ t("page.layers.variantIndex", { index: index + 1 }) }}
              </span>
              <UiButton
                size="sm"
                variant="ghost"
                :disabled="pending || experimentForm.variants.length <= 2"
                @click="removeVariant(index)"
              >
                {{ t("page.layers.removeVariant") }}
              </UiButton>
            </div>

            <div class="variant-card__grid">
              <UiInput
                v-model="variant.key"
                :label="t('page.layers.variantKey')"
                :placeholder="t('page.layers.variantKeyPlaceholder')"
                maxlength="32"
                :disabled="pending"
                required
              />
              <UiInput
                v-model="variant.name"
                :label="t('page.layers.variantName')"
                :placeholder="t('page.layers.variantNamePlaceholder')"
                maxlength="64"
                :disabled="pending"
                required
              />
              <UiInput
                v-model="variant.share"
                type="number"
                min="0"
                max="100"
                step="1"
                :label="t('page.layers.variantShare')"
                :disabled="pending"
                required
              />
              <label class="variant-card__control">
                <input
                  type="radio"
                  name="variant-control"
                  :checked="variant.is_control"
                  :disabled="pending"
                  @change="setControl(index)"
                />
                <span>{{ t("page.layers.variantControl") }}</span>
              </label>
            </div>

            <label class="layers-field">
              <span class="layers-field__label">
                {{ t("page.layers.variantPayload") }}
              </span>
              <textarea
                v-model="variant.payload"
                class="layers-textarea layers-textarea--code"
                rows="2"
                spellcheck="false"
                :disabled="pending"
              />
              <span class="layers-hint">
                {{ t("page.layers.variantPayloadHint") }}
              </span>
            </label>
          </div>

          <UiButton
            size="sm"
            variant="ghost"
            :disabled="pending || experimentForm.variants.length >= MAX_VARIANTS"
            @click="addVariant"
          >
            {{ t("page.layers.addVariant") }}
          </UiButton>
        </div>

        <p v-if="formError" class="layers-error" role="alert">{{ formError }}</p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="create-experiment-form"
          variant="primary"
          :loading="pending"
        >
          {{
            pending
              ? t("page.layers.expSubmitting")
              : t("page.layers.expSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>

    <SecretReveal
      v-if="salt"
      :title="salt.title"
      :description="salt.description"
      :label="salt.label"
      :secret="salt.value"
      @close="salt = null"
    />
  </section>
</template>

<style scoped>
.layers-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
}

.layers-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.layers-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.layers-description {
  margin: var(--space-1) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.layers-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}

.layers-state,
.layers-empty {
  margin: 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.layers-state {
  padding: var(--space-4) 0;
}

.layers-empty {
  padding: var(--space-4);
  text-align: center;
}

.layers-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.layer-heading__name {
  margin: 0;
  color: var(--fg);
  font-size: 15px;
  font-weight: 600;
}

.layer-heading__description {
  margin: var(--space-1) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.layer-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-6);
}

.layer-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  color: var(--fg-subtle);
  font-size: 12px;
}

.layer-meta__salt {
  color: var(--fg-muted);
  font-family: var(--font-mono);
  font-size: 12px;
}

.layer-bar {
  display: flex;
  width: 100%;
  height: 12px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  background: var(--bg-subtle);
}

.layer-bar__segment {
  height: 100%;
  transition: width var(--transition);
}

.layer-bar__segment--occupied {
  opacity: 0.9;
}

.layer-bar__segment + .layer-bar__segment {
  box-shadow: inset 1px 0 0 var(--bg);
}

.layer-legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-4);
}

.layer-legend__item {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
  color: var(--fg-muted);
  font-size: 12px;
}

.layer-legend__dot {
  width: 8px;
  height: 8px;
  flex-shrink: 0;
  border-radius: var(--radius-pill);
}

.layer-legend__dot--free {
  background: var(--bg-hover);
  border: 1px solid var(--border-strong);
}

.layer-legend__name {
  overflow: hidden;
  max-width: 180px;
  color: var(--fg);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.layer-legend__percent {
  color: var(--fg-subtle);
  font-variant-numeric: tabular-nums;
}

.layer-note {
  margin: 0;
  color: var(--fg-subtle);
  font-size: 12px;
}

.layers-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.layers-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.layers-field__label {
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
}

.layers-field__value {
  margin-left: var(--space-1);
  color: var(--fg);
  font-variant-numeric: tabular-nums;
}

.layers-hint {
  color: var(--fg-subtle);
  font-size: 12px;
  line-height: 1.4;
}

.layers-range {
  width: 100%;
  accent-color: var(--accent);
}

.layers-textarea {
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

.layers-textarea:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}

.layers-textarea--code {
  font-family: var(--font-mono);
  font-size: 12px;
}

.layers-variants {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.layers-variants__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.layers-variants__total {
  color: var(--fg-subtle);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.layers-variants__total--invalid {
  color: var(--danger);
}

.variant-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-subtle);
}

.variant-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.variant-card__index {
  color: var(--fg);
  font-size: 12px;
  font-weight: 600;
}

.variant-card__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
  align-items: end;
}

.variant-card__control {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 36px;
  color: var(--fg-muted);
  font-size: 13px;
  cursor: pointer;
}

.variant-card__control input {
  accent-color: var(--accent);
}

@media (max-width: 720px) {
  .variant-card__grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
