import "./ui/fonts.css";
import "./ui/tokens.css";
import "./ui/base.css";
import "./ui/compat.css";
import { initTheme } from "./ui/theme/vue";
import { createPinia } from "pinia";
import { createApp } from "vue";
import App from "./App.vue";
import i18n from "./i18n";
import router from "./router";
import "./ui/ui.css";

initTheme();

createApp(App).use(createPinia()).use(router).use(i18n).mount("#app");
