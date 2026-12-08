<script setup lang="ts">
import { useI18n } from "vue-i18n";
import UiCard from "../ui/UiCard.vue";

const { t } = useI18n();
</script>

<template>
  <main class="forbidden-page">
    <div class="forbidden-panel">
      <RouterLink class="forbidden-brand" to="/">
        {{ t("layout.brand") }}
      </RouterLink>
      <UiCard>
        <div class="forbidden-content">
          <p class="forbidden-code">{{ t("page.forbidden.title") }}</p>
          <h1 class="forbidden-heading">{{ t("page.forbidden.heading") }}</h1>
          <p class="forbidden-description">
            {{ t("page.forbidden.description") }}
          </p>
          <RouterLink class="forbidden-back" to="/">
            {{ t("page.forbidden.backHome") }}
          </RouterLink>
        </div>
      </UiCard>
    </div>
  </main>
</template>

<style scoped>
.forbidden-page {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  padding: var(--space-8) var(--space-4);
}

.forbidden-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  width: min(420px, 100%);
}

.forbidden-brand {
  align-self: center;
  color: var(--fg);
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.forbidden-brand:hover {
  color: var(--fg);
  text-decoration: none;
}

.forbidden-content {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  text-align: center;
}

.forbidden-code {
  margin: 0;
  color: var(--danger);
  font-family: var(--font-mono);
  font-size: 40px;
  font-weight: 600;
  line-height: 1;
}

.forbidden-heading {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
}

.forbidden-description {
  margin: 0;
  color: var(--fg-muted);
  font-size: 13px;
}

.forbidden-back {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  margin-top: var(--space-3);
  padding: 0 var(--space-4);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  color: var(--fg);
  transition:
    background var(--transition),
    border-color var(--transition);
}

.forbidden-back:hover {
  border-color: var(--border-strong);
  background: var(--bg-hover);
  color: var(--fg);
  text-decoration: none;
}
</style>
