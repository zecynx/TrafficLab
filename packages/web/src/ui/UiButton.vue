<script setup lang="ts">
withDefaults(
  defineProps<{
    variant?: "primary" | "secondary" | "ghost" | "danger";
    size?: "sm" | "md" | "lg";
    type?: "button" | "submit" | "reset";
    disabled?: boolean;
    loading?: boolean;
    block?: boolean;
  }>(),
  {
    variant: "secondary",
    size: "md",
    type: "button",
    disabled: false,
    loading: false,
    block: false,
  },
);
</script>

<template>
  <button
    class="ui-button"
    :class="[`ui-button--${variant}`, `ui-button--${size}`, { 'ui-button--block': block }]"
    :type="type"
    :disabled="disabled || loading"
    :aria-busy="loading || undefined"
  >
    <span v-if="loading" class="ui-button__spinner" aria-hidden="true" />
    <slot />
  </button>
</template>

<style scoped>
.ui-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  color: var(--fg);
  cursor: pointer;
  white-space: nowrap;
  transition:
    background var(--transition),
    border-color var(--transition),
    color var(--transition),
    box-shadow var(--transition);
}

.ui-button:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.ui-button:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.ui-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.ui-button--sm {
  min-height: 28px;
  padding: 0 var(--space-3);
  font-size: 13px;
}

.ui-button--md {
  min-height: 34px;
  padding: 0 var(--space-4);
}

.ui-button--lg {
  min-height: 42px;
  padding: 0 var(--space-6);
  font-size: 15px;
}

.ui-button--primary {
  background: var(--accent-fill);
  border-color: var(--accent-fill);
  color: var(--on-accent);
}

.ui-button--primary:hover:not(:disabled) {
  background: var(--accent-fill-hover);
  border-color: var(--accent-fill-hover);
}

.ui-button--ghost {
  background: transparent;
  border-color: transparent;
  color: var(--fg-muted);
}

.ui-button--ghost:hover:not(:disabled) {
  background: var(--bg-subtle);
  color: var(--fg);
}

.ui-button--danger {
  background: var(--danger-fill);
  border-color: var(--danger-fill);
  color: var(--on-danger);
}

.ui-button--danger:hover:not(:disabled) {
  background: var(--danger-fill-hover);
  border-color: var(--danger-fill-hover);
}

.ui-button--block {
  width: 100%;
}

.ui-button__spinner {
  width: 14px;
  height: 14px;
  border: 2px solid transparent;
  border-top-color: currentColor;
  border-radius: var(--radius-pill);
  animation: ui-button-spin 700ms linear infinite;
}

@keyframes ui-button-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
