<script setup lang="ts">
withDefaults(
  defineProps<{
    modelValue?: string | number;
    label?: string;
    type?: "text" | "email" | "password" | "search" | "url" | "tel" | "number";
    placeholder?: string;
    hint?: string;
    error?: string;
    disabled?: boolean;
    invalid?: boolean;
  }>(),
  {
    modelValue: "",
    type: "text",
    disabled: false,
    invalid: false,
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
}>();

defineOptions({ inheritAttrs: false });

function onInput(event: Event): void {
  emit("update:modelValue", (event.target as HTMLInputElement).value);
}
</script>

<template>
  <label class="ui-field" :class="{ 'ui-field--invalid': invalid || Boolean(error) }">
    <span v-if="label" class="ui-field__label">{{ label }}</span>
    <input
      v-bind="$attrs"
      class="ui-input"
      :value="modelValue"
      :type="type"
      :placeholder="placeholder"
      :disabled="disabled"
      :aria-invalid="invalid || Boolean(error) || undefined"
      @input="onInput"
    />
    <span v-if="error" class="ui-field__error">{{ error }}</span>
    <span v-else-if="hint" class="ui-field__hint">{{ hint }}</span>
  </label>
</template>

<style scoped>
.ui-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.ui-field__label {
  color: var(--fg-muted);
  font-size: 13px;
  font-weight: 500;
}

.ui-input {
  width: 100%;
  min-height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  transition:
    border-color var(--transition),
    box-shadow var(--transition),
    background var(--transition);
}

.ui-input::placeholder {
  color: var(--fg-subtle);
}

.ui-input:hover:not(:disabled) {
  border-color: var(--border-strong);
}

.ui-input:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}

.ui-input:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.ui-field--invalid .ui-input {
  border-color: var(--danger);
}

.ui-field__hint,
.ui-field__error {
  font-size: 12px;
  line-height: 1.4;
}

.ui-field__hint {
  color: var(--fg-subtle);
}

.ui-field__error {
  color: var(--danger);
}
</style>
