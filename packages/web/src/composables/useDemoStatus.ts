import { ref, type Ref } from "vue";
import { api } from "../api/client";

/**
 * `/api/demo/status` is public and stable for the lifetime of a tab, so the
 * answer is fetched at most once and shared by every caller. A missing route
 * (older worker) or any other failure degrades to a non-demo deployment.
 */
const demo = ref(false);
const loaded = ref(false);
let started = false;

export function useDemoStatus(): {
  demo: Ref<boolean>;
  loaded: Ref<boolean>;
} {
  if (!started) {
    started = true;
    void api<{ demo?: boolean }>("/api/demo/status")
      .then((status) => {
        demo.value = status.demo === true;
      })
      .catch(() => {
        demo.value = false;
      })
      .finally(() => {
        loaded.value = true;
      });
  }

  return { demo, loaded };
}
