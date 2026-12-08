<script setup lang="ts">
withDefaults(
  defineProps<{
    title?: string;
    description?: string;
    padding?: "none" | "sm" | "md";
  }>(),
  {
    padding: "md",
  },
);
</script>

<template>
  <section class="ui-card">
    <header v-if="title || description || $slots.header || $slots.actions" class="ui-card__header">
      <slot name="header">
        <div class="ui-card__heading">
          <h2 v-if="title" class="ui-card__title">{{ title }}</h2>
          <p v-if="description" class="ui-card__description">{{ description }}</p>
        </div>
      </slot>
      <div v-if="$slots.actions" class="ui-card__actions">
        <slot name="actions" />
      </div>
    </header>
    <div class="ui-card__body" :class="`ui-card__body--${padding}`">
      <slot />
    </div>
    <footer v-if="$slots.footer" class="ui-card__footer">
      <slot name="footer" />
    </footer>
  </section>
</template>

<style scoped>
.ui-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-sm);
}

.ui-card__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-6);
  border-bottom: 1px solid var(--border);
}

.ui-card__heading {
  min-width: 0;
}

.ui-card__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--fg);
}

.ui-card__description {
  margin: var(--space-1) 0 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.ui-card__actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-shrink: 0;
}

.ui-card__body--none {
  padding: 0;
}

.ui-card__body--sm {
  padding: var(--space-3) var(--space-4);
}

.ui-card__body--md {
  padding: var(--space-6);
}

.ui-card__footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-6);
  border-top: 1px solid var(--border);
}
</style>
