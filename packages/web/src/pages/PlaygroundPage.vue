<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { api } from "../api/client";
import { apiErrorMessage } from "../api/error-message";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiTable from "../ui/UiTable.vue";
import type { UiTableColumn } from "../ui/types";

interface LayerSummary {
  id: string;
  name: string;
}

interface Assignment {
  unit_id: string;
  bucket: number;
  experiment_id: string | null;
  experiment_name: string | null;
  config_version: number | null;
  variant_key: string | null;
  payload: unknown | null;
  is_control: boolean | null;
}

interface AssignmentResponse {
  assignments: Assignment[];
}

/** Must match the worker's per-request batch cap. */
const MAX_UNITS = 500;

const { t, te } = useI18n();

const layers = ref<LayerSummary[]>([]);
const layersLoading = ref(false);
const loadError = ref<string | null>(null);

const selectedLayerId = ref("");
const unitsText = ref("");
const assignments = ref<Assignment[]>([]);
const pending = ref(false);
const downloading = ref(false);
const formError = ref<string | null>(null);

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

async function loadLayers(): Promise<void> {
  layersLoading.value = true;
  loadError.value = null;
  try {
    layers.value = await api<LayerSummary[]>("/api/actions/layer.list", {
      method: "POST",
      body: "{}",
    });
    if (selectedLayerId.value === "" && layers.value.length > 0) {
      selectedLayerId.value = layers.value[0]!.id;
    }
  } catch (cause) {
    loadError.value = messageFor(cause);
  } finally {
    layersLoading.value = false;
  }
}

const unitIds = computed(() =>
  unitsText.value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== ""),
);

const unitCount = computed(() => unitIds.value.length);
const overLimit = computed(() => unitCount.value > MAX_UNITS);

watch(selectedLayerId, () => {
  assignments.value = [];
  formError.value = null;
});

const columns = computed<UiTableColumn<Assignment>[]>(() => [
  { key: "unit_id", label: t("page.playground.columns.unit") },
  {
    key: "bucket",
    label: t("page.playground.columns.bucket"),
    width: "90px",
    align: "right",
  },
  {
    key: "experiment_name",
    label: t("page.playground.columns.experiment"),
    formatter: (row) =>
      row.experiment_name ?? t("page.playground.noExperiment"),
  },
  {
    key: "variant_key",
    label: t("page.playground.columns.variant"),
    formatter: (row) => row.variant_key ?? t("page.playground.notAssigned"),
  },
  {
    key: "is_control",
    label: t("page.playground.columns.control"),
    width: "110px",
  },
  { key: "payload", label: t("page.playground.columns.payload") },
]);

function rowKeyOf(row: Assignment, index: number): string {
  return `${row.unit_id}:${index}`;
}

function rawPayload(payload: unknown): string {
  if (payload === null || payload === undefined) return "";
  try {
    return JSON.stringify(payload) ?? "";
  } catch {
    return String(payload);
  }
}

function previewPayload(payload: unknown): string {
  const raw = rawPayload(payload);
  if (raw === "") return t("page.playground.noPayload");
  return raw.length > 80 ? `${raw.slice(0, 79)}…` : raw;
}

async function runAssignments(): Promise<void> {
  if (pending.value) return;

  formError.value = null;
  if (selectedLayerId.value === "") {
    formError.value = t("page.playground.noLayer");
    return;
  }
  if (unitIds.value.length === 0) {
    formError.value = t("page.playground.noUnits");
    return;
  }
  if (overLimit.value) {
    formError.value = t("page.playground.tooManyUnits", { max: MAX_UNITS });
    return;
  }

  pending.value = true;
  try {
    const result = await api<AssignmentResponse>(
      "/api/actions/assignment.assign",
      {
        method: "POST",
        body: JSON.stringify({
          layer_id: selectedLayerId.value,
          unit_ids: unitIds.value,
        }),
      },
    );
    assignments.value = result.assignments;
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

/** Save a JSON payload as a file without leaving the page. */
function downloadJson(content: string, filename: string): void {
  const url = URL.createObjectURL(
    new Blob([content], { type: "application/json;charset=utf-8" }),
  );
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

/** Layer name reduced to a safe filename fragment; keeps non-ASCII names. */
function layerFileSuffix(): string {
  const layer = layers.value.find((item) => item.id === selectedLayerId.value);
  const raw = layer?.name ?? selectedLayerId.value;
  const safe = raw.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
  return safe === "" ? "layer" : safe;
}

/**
 * Download the layer's self-contained bucketing config bundle so a team can
 * implement its own splitter and validate it against the frozen vectors.
 */
async function downloadConfig(): Promise<void> {
  const layerId = selectedLayerId.value;
  if (layerId === "" || downloading.value) return;

  formError.value = null;
  downloading.value = true;
  try {
    const payload = await api<unknown>("/api/actions/assignment.export", {
      method: "POST",
      body: JSON.stringify({ layer_id: layerId }),
    });
    downloadJson(
      JSON.stringify(payload, null, 2),
      `trafficlab-bucketing-${layerFileSuffix()}.json`,
    );
  } catch (cause) {
    // Navigating to another layer mid-export must not show a stale error.
    if (selectedLayerId.value === layerId) formError.value = messageFor(cause);
  } finally {
    downloading.value = false;
  }
}

onMounted(loadLayers);
</script>

<template>
  <section class="playground-page">
    <header class="playground-header">
      <div>
        <h1 class="playground-title">{{ t("page.playground.title") }}</h1>
        <p class="playground-description">
          {{ t("page.playground.description") }}
        </p>
      </div>
    </header>

    <p v-if="loadError" class="playground-error" role="alert">
      {{ loadError }}
    </p>

    <UiCard
      :title="t('page.playground.formTitle')"
      :description="t('page.playground.formDescription')"
    >
      <form class="playground-form" @submit.prevent="runAssignments">
        <div class="playground-toolbar">
          <label class="playground-field playground-field--layer">
            <span class="playground-field__label">
              {{ t("page.playground.layer") }}
            </span>
            <select
              v-model="selectedLayerId"
              class="playground-select"
              :disabled="layersLoading || pending"
            >
              <option value="" disabled>
                {{ t("page.playground.layerPlaceholder") }}
              </option>
              <option v-for="layer in layers" :key="layer.id" :value="layer.id">
                {{ layer.name }}
              </option>
            </select>
          </label>

          <UiButton
            variant="secondary"
            :loading="downloading"
            :disabled="
              layersLoading ||
              pending ||
              downloading ||
              layers.length === 0 ||
              selectedLayerId === ''
            "
            :title="t('page.playground.downloadHint')"
            @click="downloadConfig"
          >
            {{
              downloading
                ? t("page.playground.downloadingConfig")
                : t("page.playground.downloadConfig")
            }}
          </UiButton>

          <span
            class="playground-count"
            :class="{ 'playground-count--invalid': overLimit }"
          >
            {{
              t("page.playground.unitCount", {
                count: unitCount,
                max: MAX_UNITS,
              })
            }}
            <span v-if="overLimit" class="playground-count__limit">
              {{ t("page.playground.tooManyUnits", { max: MAX_UNITS }) }}
            </span>
          </span>

          <UiButton
            type="submit"
            variant="primary"
            :loading="pending"
            :disabled="layersLoading || layers.length === 0 || overLimit"
          >
            {{
              pending ? t("page.playground.running") : t("page.playground.run")
            }}
          </UiButton>
        </div>

        <p
          v-if="!layersLoading && !loadError && layers.length === 0"
          class="playground-note"
        >
          {{ t("page.playground.noLayers") }}
          <RouterLink to="/layers">{{ t("page.layers.create") }}</RouterLink>
        </p>

        <label class="playground-field">
          <span class="playground-field__label">
            {{ t("page.playground.units") }}
          </span>
          <textarea
            v-model="unitsText"
            class="playground-textarea"
            rows="10"
            spellcheck="false"
            :placeholder="t('page.playground.unitsPlaceholder')"
            :disabled="pending"
          />
          <span class="playground-hint">
            {{ t("page.playground.unitsHint", { max: MAX_UNITS }) }}
          </span>
        </label>

        <p v-if="formError" class="playground-error" role="alert">
          {{ formError }}
        </p>
      </form>
    </UiCard>

    <UiCard
      v-if="assignments.length > 0"
      :title="t('page.playground.resultTitle')"
      :description="
        t('page.playground.resultDescription', { count: assignments.length })
      "
    >
      <UiTable
        :columns="columns"
        :rows="assignments"
        :row-key="rowKeyOf"
        :loading="pending"
        :empty-text="t('page.playground.empty')"
      >
        <template #cell-is_control="{ row }">
          <UiBadge
            v-if="row.is_control !== null"
            :variant="row.is_control ? 'neutral' : 'accent'"
          >
            {{
              row.is_control
                ? t("page.playground.controlYes")
                : t("page.playground.controlNo")
            }}
          </UiBadge>
          <span v-else class="playground-muted">
            {{ t("page.playground.notAssigned") }}
          </span>
        </template>
        <template #cell-payload="{ row }">
          <code class="playground-payload" :title="rawPayload(row.payload)">
            {{ previewPayload(row.payload) }}
          </code>
        </template>
      </UiTable>
    </UiCard>

    <UiCard v-else-if="assignments.length === 0 && !pending && !loadError">
      <p class="playground-empty">{{ t("page.playground.empty") }}</p>
    </UiCard>
  </section>
</template>

<style scoped>
.playground-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
}

.playground-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.playground-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.playground-description {
  margin: var(--space-1) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.playground-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}

.playground-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.playground-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--space-3);
}

.playground-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.playground-field--layer {
  width: 240px;
  max-width: 100%;
}

.playground-field__label {
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
}

.playground-select {
  width: 100%;
  min-height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
}

.playground-select:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}

.playground-select:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.playground-count {
  margin-left: auto;
  color: var(--fg-subtle);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.playground-count__limit {
  display: block;
  margin-top: 2px;
  color: var(--danger);
}

.playground-count--invalid {
  color: var(--danger);
}

.playground-note {
  margin: 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.playground-textarea {
  width: 100%;
  min-height: 180px;
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 12px;
  resize: vertical;
  transition:
    border-color var(--transition),
    box-shadow var(--transition);
}

.playground-textarea::placeholder {
  color: var(--fg-subtle);
  font-family: var(--font-mono);
}

.playground-textarea:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}

.playground-textarea:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.playground-hint {
  color: var(--fg-subtle);
  font-size: 12px;
  line-height: 1.4;
}

.playground-empty {
  margin: 0;
  padding: var(--space-4);
  color: var(--fg-muted);
  font-size: 13px;
  text-align: center;
}

.playground-muted {
  color: var(--fg-subtle);
}

.playground-payload {
  display: block;
  max-width: 320px;
  overflow: hidden;
  color: var(--fg-muted);
  font-family: var(--font-mono);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
