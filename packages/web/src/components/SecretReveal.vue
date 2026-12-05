<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import AdminModal from "./AdminModal.vue";
import UiButton from "../ui/UiButton.vue";
import UiInput from "../ui/UiInput.vue";

const props = defineProps<{
  title: string;
  description: string;
  label: string;
  secret: string;
}>();

const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const copied = ref(false);

async function copySecret(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.secret);
    copied.value = true;
  } catch {
    copied.value = false;
  }
}

function selectAll(event: FocusEvent): void {
  (event.target as HTMLInputElement | null)?.select();
}
</script>

<template>
  <AdminModal
    :title="props.title"
    :description="props.description"
    :close-label="t('common.close')"
    @close="emit('close')"
  >
    <div class="secret-reveal">
      <UiInput
        :model-value="props.secret"
        :label="props.label"
        readonly
        class="secret-reveal__input"
        @focus="selectAll"
      />
      <UiButton size="sm" @click="copySecret">
        {{ copied ? t("common.copied") : t("common.copy") }}
      </UiButton>
    </div>
    <template #footer>
      <UiButton variant="primary" @click="emit('close')">
        {{ t("common.confirm") }}
      </UiButton>
    </template>
  </AdminModal>
</template>

<style scoped>
.secret-reveal {
  display: flex;
  align-items: flex-end;
  gap: var(--space-2);
}

.secret-reveal__input {
  flex: 1;
  min-width: 0;
}
</style>
