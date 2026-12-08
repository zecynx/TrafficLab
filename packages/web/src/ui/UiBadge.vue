<script setup lang="ts">
withDefaults(
  defineProps<{
    variant?: "neutral" | "accent" | "success" | "warning" | "danger";
  }>(),
  {
    variant: "neutral",
  },
);
</script>

<template>
  <span class="ui-badge" :class="`ui-badge--${variant}`">
    <slot />
  </span>
</template>

<style scoped>
.ui-badge {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: 1px var(--space-2);
  border: 1px solid transparent;
  border-radius: var(--radius-pill);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  white-space: nowrap;
}

.ui-badge--neutral {
  background: var(--bg-subtle);
  border-color: var(--border);
  color: var(--fg-muted);
}

.ui-badge--accent {
  background: var(--accent-soft);
  border-color: var(--accent-soft);
  color: var(--accent-on-tint);
}

.ui-badge--success {
  background: var(--success-soft);
  border-color: var(--success-soft);
  color: var(--success-on-tint);
}

.ui-badge--warning {
  background: var(--warning-soft);
  border-color: var(--warning-soft);
  color: var(--warning-on-tint);
}

.ui-badge--danger {
  background: var(--danger-soft);
  border-color: var(--danger-soft);
  color: var(--danger-on-tint);
}
</style>
