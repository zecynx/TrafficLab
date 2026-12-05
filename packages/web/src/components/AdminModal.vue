<script setup lang="ts">
import { onBeforeUnmount, onMounted } from "vue";
import UiCard from "../ui/UiCard.vue";

const props = defineProps<{
  title: string;
  description?: string;
  closeLabel: string;
}>();

const emit = defineEmits<{ close: [] }>();

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") emit("close");
}

onMounted(() => document.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => document.removeEventListener("keydown", onKeydown));
</script>

<template>
  <Teleport to="body">
    <div class="admin-modal" @click.self="emit('close')">
      <div
        class="admin-modal__panel"
        role="dialog"
        aria-modal="true"
        :aria-label="props.title"
      >
        <UiCard :title="props.title" :description="props.description">
          <template #actions>
            <button
              type="button"
              class="admin-modal__close"
              :aria-label="props.closeLabel"
              @click="emit('close')"
            >
              ×
            </button>
          </template>
          <slot />
          <template #footer>
            <slot name="footer" />
          </template>
        </UiCard>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.admin-modal {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-5);
  background: var(--bg-overlay);
}

.admin-modal__panel {
  width: min(520px, 100%);
  max-height: calc(100vh - 2 * var(--space-5));
  overflow-y: auto;
  border-radius: var(--radius);
  box-shadow: var(--shadow);
}

.admin-modal__close {
  width: 28px;
  height: 28px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg-muted);
  cursor: pointer;
  font-size: 18px;
  line-height: 1;
}

.admin-modal__close:hover {
  background: var(--bg-subtle);
  color: var(--fg);
}
</style>
