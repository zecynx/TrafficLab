<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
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

type Aggregation = "rate" | "count" | "mean";
type Direction = "higher_better" | "lower_better";
type Dialog = "create" | "edit" | "delete" | null;

/** `metric.list` returns camelCase fields plus the attach reference count. */
interface Metric {
  id: string;
  name: string;
  eventName: string;
  aggregation: Aggregation;
  denominatorEvent: string | null;
  valuePath: string | null;
  direction: Direction;
  isGuardrail: boolean;
  createdAt: string;
  attachedCount: number;
}

const AGGREGATIONS: readonly Aggregation[] = ["rate", "count", "mean"];
const DIRECTIONS: readonly Direction[] = ["higher_better", "lower_better"];

const { t, te } = useI18n();
const auth = useAuthStore();
const canWrite = computed(
  () => auth.role === "tenant_admin" || auth.role === "experimenter",
);

const metrics = ref<Metric[]>([]);
const loading = ref(false);
const loadError = ref<string | null>(null);

const dialog = ref<Dialog>(null);
const pending = ref(false);
const formError = ref<string | null>(null);
const selected = ref<Metric | null>(null);

const createForm = reactive<{
  name: string;
  eventName: string;
  aggregation: Aggregation;
  denominatorEvent: string;
  valuePath: string;
  direction: Direction;
  isGuardrail: boolean;
}>({
  name: "",
  eventName: "",
  aggregation: "rate",
  denominatorEvent: "",
  valuePath: "",
  direction: "higher_better",
  isGuardrail: false,
});

const editForm = reactive<{
  name: string;
  direction: Direction;
  isGuardrail: boolean;
}>({ name: "", direction: "higher_better", isGuardrail: false });

function messageFor(cause: unknown): string {
  return apiErrorMessage(cause, t, te);
}

function aggregationLabel(aggregation: Aggregation): string {
  return t(`page.metrics.aggregation.${aggregation}`);
}

function directionLabel(direction: Direction): string {
  return t(`page.metrics.direction.${direction}`);
}

async function loadMetrics(): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    metrics.value = await api<Metric[]>("/api/actions/metric.list", {
      method: "POST",
      body: "{}",
    });
  } catch (cause) {
    loadError.value = messageFor(cause);
  } finally {
    loading.value = false;
  }
}

onMounted(loadMetrics);

function openCreate(): void {
  if (!canWrite.value) return;
  createForm.name = "";
  createForm.eventName = "";
  createForm.aggregation = "rate";
  createForm.denominatorEvent = "";
  createForm.valuePath = "";
  createForm.direction = "higher_better";
  createForm.isGuardrail = false;
  formError.value = null;
  dialog.value = "create";
}

function openEdit(metric: Metric): void {
  if (!canWrite.value) return;
  selected.value = metric;
  editForm.name = metric.name;
  editForm.direction = metric.direction;
  editForm.isGuardrail = metric.isGuardrail;
  formError.value = null;
  dialog.value = "edit";
}

function openDelete(metric: Metric): void {
  if (!canWrite.value) return;
  selected.value = metric;
  formError.value = null;
  dialog.value = "delete";
}

function closeDialog(): void {
  if (pending.value) return;
  dialog.value = null;
  selected.value = null;
  formError.value = null;
}

async function submitCreate(): Promise<void> {
  if (pending.value) return;

  const name = createForm.name.trim();
  const eventName = createForm.eventName.trim();
  if (name === "") {
    formError.value = t("page.metrics.nameRequired");
    return;
  }
  if (eventName === "") {
    formError.value = t("page.metrics.eventNameRequired");
    return;
  }

  const body: {
    name: string;
    event_name: string;
    aggregation: Aggregation;
    direction: Direction;
    is_guardrail: boolean;
    denominator_event?: string;
    value_path?: string;
  } = {
    name,
    event_name: eventName,
    aggregation: createForm.aggregation,
    direction: createForm.direction,
    is_guardrail: createForm.isGuardrail,
  };

  // Only the advanced field that belongs to the chosen aggregation is sent.
  if (createForm.aggregation === "mean") {
    const valuePath = createForm.valuePath.trim();
    if (valuePath !== "") body.value_path = valuePath;
  } else {
    const denominatorEvent = createForm.denominatorEvent.trim();
    if (denominatorEvent !== "") body.denominator_event = denominatorEvent;
  }

  pending.value = true;
  formError.value = null;
  try {
    await api("/api/actions/metric.create", {
      method: "POST",
      body: JSON.stringify(body),
    });
    dialog.value = null;
    await loadMetrics();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function submitEdit(): Promise<void> {
  const metric = selected.value;
  if (pending.value || metric === null) return;

  const name = editForm.name.trim();
  if (name === "") {
    formError.value = t("page.metrics.nameRequired");
    return;
  }

  pending.value = true;
  formError.value = null;
  try {
    // Event-mapping fields are immutable; the worker schema only accepts these.
    await api("/api/actions/metric.update", {
      method: "POST",
      body: JSON.stringify({
        id: metric.id,
        name,
        direction: editForm.direction,
        is_guardrail: editForm.isGuardrail,
      }),
    });
    dialog.value = null;
    selected.value = null;
    await loadMetrics();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

async function submitDelete(): Promise<void> {
  const metric = selected.value;
  if (pending.value || metric === null) return;

  pending.value = true;
  formError.value = null;
  try {
    await api("/api/actions/metric.delete", {
      method: "POST",
      body: JSON.stringify({ id: metric.id }),
    });
    dialog.value = null;
    selected.value = null;
    await loadMetrics();
  } catch (cause) {
    formError.value = messageFor(cause);
  } finally {
    pending.value = false;
  }
}

const columns = computed<UiTableColumn<Metric>[]>(() => {
  const base: UiTableColumn<Metric>[] = [
    { key: "name", label: t("page.metrics.name") },
    { key: "eventName", label: t("page.metrics.eventName") },
    {
      key: "aggregation",
      label: t("page.metrics.aggregationLabel"),
      width: "110px",
    },
    {
      key: "direction",
      label: t("page.metrics.directionLabel"),
      width: "110px",
    },
    { key: "isGuardrail", label: t("page.metrics.guardrail"), width: "90px" },
    {
      key: "attachedCount",
      label: t("page.metrics.attachedCount"),
      width: "100px",
      align: "right",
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
</script>

<template>
  <section class="metrics-page">
    <header class="metrics-header">
      <div>
        <h1 class="metrics-title">{{ t("page.metrics.title") }}</h1>
        <p class="metrics-description">
          {{ t("page.metrics.description") }}
        </p>
      </div>
      <UiButton v-if="canWrite" variant="primary" @click="openCreate">
        {{ t("page.metrics.create") }}
      </UiButton>
    </header>

    <p v-if="!canWrite" class="metrics-note">
      {{ t("page.metrics.viewerNote") }}
    </p>

    <p v-if="loadError" class="metrics-error" role="alert">{{ loadError }}</p>

    <UiCard v-if="!loadError" padding="none">
      <UiTable
        :columns="columns"
        :rows="metrics"
        row-key="id"
        :loading="loading"
        :empty-text="t('page.metrics.empty')"
      >
        <template #cell-name="{ row }">
          <span class="metrics-name">{{ row.name }}</span>
        </template>
        <template #cell-eventName="{ row }">
          <code class="metrics-event">{{ row.eventName }}</code>
        </template>
        <template #cell-aggregation="{ row }">
          {{ aggregationLabel(row.aggregation) }}
        </template>
        <template #cell-direction="{ row }">
          {{ directionLabel(row.direction) }}
        </template>
        <template #cell-isGuardrail="{ row }">
          <UiBadge :variant="row.isGuardrail ? 'warning' : 'neutral'">
            {{
              row.isGuardrail
                ? t("page.metrics.guardrailYes")
                : t("page.metrics.guardrailNo")
            }}
          </UiBadge>
        </template>
        <template #cell-attachedCount="{ row }">
          <span class="metrics-count">{{ row.attachedCount }}</span>
        </template>
        <template #cell-actions="{ row }">
          <div v-if="canWrite" class="metrics-actions">
            <UiButton size="sm" variant="ghost" @click="openEdit(row)">
              {{ t("page.metrics.edit") }}
            </UiButton>
            <UiButton size="sm" variant="danger" @click="openDelete(row)">
              {{ t("page.metrics.delete") }}
            </UiButton>
          </div>
        </template>
      </UiTable>
    </UiCard>

    <AdminModal
      v-if="canWrite && dialog === 'create'"
      :title="t('page.metrics.createTitle')"
      :description="t('page.metrics.createDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form
        id="create-metric-form"
        class="metrics-form"
        @submit.prevent="submitCreate"
      >
        <UiInput
          v-model="createForm.name"
          :label="t('page.metrics.name')"
          :placeholder="t('page.metrics.namePlaceholder')"
          maxlength="64"
          :disabled="pending"
          required
        />
        <UiInput
          v-model="createForm.eventName"
          :label="t('page.metrics.eventName')"
          :placeholder="t('page.metrics.eventNamePlaceholder')"
          maxlength="64"
          :disabled="pending"
          required
        />

        <fieldset class="metrics-fieldset">
          <legend class="metrics-field__label">
            {{ t("page.metrics.aggregationLabel") }}
          </legend>
          <label
            v-for="aggregation in AGGREGATIONS"
            :key="aggregation"
            class="metrics-option"
          >
            <input
              v-model="createForm.aggregation"
              type="radio"
              name="metric-aggregation"
              :value="aggregation"
              :disabled="pending"
            />
            <span>{{ aggregationLabel(aggregation) }}</span>
          </label>
        </fieldset>
        <p class="metrics-hint">
          {{ t(`page.metrics.aggregationHint.${createForm.aggregation}`) }}
        </p>

        <label class="metrics-field">
          <span class="metrics-field__label">
            {{ t("page.metrics.directionLabel") }}
          </span>
          <select
            v-model="createForm.direction"
            class="metrics-select"
            :disabled="pending"
          >
            <option
              v-for="direction in DIRECTIONS"
              :key="direction"
              :value="direction"
            >
              {{ directionLabel(direction) }}
            </option>
          </select>
        </label>

        <label class="metrics-check">
          <input
            v-model="createForm.isGuardrail"
            type="checkbox"
            :disabled="pending"
          />
          <span>
            {{ t("page.metrics.guardrail") }}
            <span class="metrics-hint metrics-hint--inline">
              {{ t("page.metrics.guardrailHint") }}
            </span>
          </span>
        </label>

        <details class="metrics-advanced">
          <summary class="metrics-advanced__summary">
            {{ t("page.metrics.advanced") }}
          </summary>
          <div class="metrics-advanced__body">
            <UiInput
              v-if="createForm.aggregation === 'mean'"
              v-model="createForm.valuePath"
              :label="t('page.metrics.valuePath')"
              :placeholder="t('page.metrics.valuePathPlaceholder')"
              maxlength="128"
              :hint="t('page.metrics.valuePathHint')"
              :disabled="pending"
            />
            <UiInput
              v-else
              v-model="createForm.denominatorEvent"
              :label="t('page.metrics.denominatorEvent')"
              :placeholder="t('page.metrics.denominatorEventPlaceholder')"
              maxlength="64"
              :hint="t('page.metrics.denominatorEventHint')"
              :disabled="pending"
            />
            <p class="metrics-hint">{{ t("page.metrics.advancedHint") }}</p>
          </div>
        </details>

        <p v-if="formError" class="metrics-error" role="alert">
          {{ formError }}
        </p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="create-metric-form"
          variant="primary"
          :loading="pending"
        >
          {{
            pending
              ? t("page.metrics.creating")
              : t("page.metrics.createSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="canWrite && dialog === 'edit' && selected"
      :title="t('page.metrics.editTitle')"
      :description="t('page.metrics.editDescription')"
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <form
        id="edit-metric-form"
        class="metrics-form"
        @submit.prevent="submitEdit"
      >
        <UiInput
          v-model="editForm.name"
          :label="t('page.metrics.name')"
          maxlength="64"
          :disabled="pending"
          required
        />

        <div class="metrics-readonly">
          <span class="metrics-field__label">
            {{ t("page.metrics.eventMapping") }}
          </span>
          <UiInput
            :model-value="selected.eventName"
            :label="t('page.metrics.eventName')"
            disabled
          />
          <UiInput
            :model-value="aggregationLabel(selected.aggregation)"
            :label="t('page.metrics.aggregationLabel')"
            disabled
          />
          <UiInput
            v-if="selected.aggregation === 'mean'"
            :model-value="selected.valuePath ?? ''"
            :label="t('page.metrics.valuePath')"
            :placeholder="t('page.metrics.valuePathPlaceholder')"
            disabled
          />
          <UiInput
            v-else
            :model-value="selected.denominatorEvent ?? ''"
            :label="t('page.metrics.denominatorEvent')"
            :placeholder="t('page.metrics.denominatorEventPlaceholder')"
            disabled
          />
          <p class="metrics-hint">{{ t("page.metrics.immutableHint") }}</p>
        </div>

        <label class="metrics-field">
          <span class="metrics-field__label">
            {{ t("page.metrics.directionLabel") }}
          </span>
          <select
            v-model="editForm.direction"
            class="metrics-select"
            :disabled="pending"
          >
            <option
              v-for="direction in DIRECTIONS"
              :key="direction"
              :value="direction"
            >
              {{ directionLabel(direction) }}
            </option>
          </select>
        </label>

        <label class="metrics-check">
          <input
            v-model="editForm.isGuardrail"
            type="checkbox"
            :disabled="pending"
          />
          <span>
            {{ t("page.metrics.guardrail") }}
            <span class="metrics-hint metrics-hint--inline">
              {{ t("page.metrics.guardrailHint") }}
            </span>
          </span>
        </label>

        <p v-if="formError" class="metrics-error" role="alert">
          {{ formError }}
        </p>
      </form>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton
          type="submit"
          form="edit-metric-form"
          variant="primary"
          :loading="pending"
        >
          {{ pending ? t("page.metrics.saving") : t("page.metrics.editSubmit") }}
        </UiButton>
      </template>
    </AdminModal>

    <AdminModal
      v-if="canWrite && dialog === 'delete' && selected"
      :title="t('page.metrics.deleteTitle')"
      :description="
        t('page.metrics.deleteDescription', { name: selected.name })
      "
      :close-label="t('common.close')"
      @close="closeDialog"
    >
      <p class="metrics-hint">{{ t("page.metrics.deleteWarning") }}</p>
      <p v-if="formError" class="metrics-error" role="alert">{{ formError }}</p>
      <template #footer>
        <UiButton variant="ghost" :disabled="pending" @click="closeDialog">
          {{ t("common.cancel") }}
        </UiButton>
        <UiButton variant="danger" :loading="pending" @click="submitDelete">
          {{
            pending
              ? t("page.metrics.deleting")
              : t("page.metrics.deleteSubmit")
          }}
        </UiButton>
      </template>
    </AdminModal>
  </section>
</template>

<style scoped>
.metrics-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
}

.metrics-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.metrics-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.metrics-description {
  margin: var(--space-1) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.metrics-note {
  margin: 0;
  color: var(--fg-subtle);
  font-size: 12px;
}

.metrics-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-soft);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}

.metrics-name {
  font-weight: 500;
}

.metrics-event {
  padding: 1px var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  font-family: var(--font-mono);
  font-size: 12px;
}

.metrics-count {
  font-variant-numeric: tabular-nums;
}

.metrics-actions {
  display: inline-flex;
  justify-content: flex-end;
  gap: var(--space-1);
}

.metrics-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.metrics-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.metrics-field__label {
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
}

.metrics-fieldset {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-4);
  margin: 0;
  padding: 0;
  border: none;
}

.metrics-fieldset legend {
  margin-bottom: var(--space-2);
  padding: 0;
}

.metrics-option {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--fg-muted);
  font-size: 13px;
  cursor: pointer;
}

.metrics-option input,
.metrics-check input {
  accent-color: var(--accent);
}

.metrics-select {
  width: 100%;
  min-height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
}

.metrics-select:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}

.metrics-select:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.metrics-check {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  color: var(--fg-muted);
  font-size: 13px;
  cursor: pointer;
}

.metrics-check input {
  margin-top: 3px;
}

.metrics-hint {
  margin: 0;
  color: var(--fg-subtle);
  font-size: 12px;
  line-height: 1.5;
}

.metrics-hint--inline {
  margin-left: var(--space-1);
}

.metrics-advanced {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-subtle);
}

.metrics-advanced__summary {
  padding: var(--space-2) var(--space-3);
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}

.metrics-advanced__body {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: 0 var(--space-3) var(--space-3);
}

.metrics-readonly {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-subtle);
}

.metrics-readonly :deep(.ui-input:disabled) {
  opacity: 0.7;
}
</style>
