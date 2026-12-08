/// <reference types="vitest/config" />
import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite";

const THEME_STORAGE_KEY = "tl-theme";

function renderThemeBootScript(): string {
  return `(function(){try{var k=${JSON.stringify(THEME_STORAGE_KEY)};var s=null;try{var v=localStorage.getItem(k);if(v==="light"||v==="dark"){s=v;}}catch(e){}var m=typeof window.matchMedia==="function"&&window.matchMedia("(prefers-color-scheme: dark)").matches;var dark=s?s==="dark":m;document.documentElement.classList.toggle("dark",dark);}catch(e){}})();`;
}

function themeBootPlugin(): Plugin {
  return {
    name: "theme-boot",
    transformIndexHtml(html) {
      return {
        html,
        tags: [
          {
            tag: "script",
            attrs: {},
            children: renderThemeBootScript(),
            injectTo: "head-prepend",
          },
        ],
      };
    },
  };
}

export default defineConfig({
  plugins: [vue(), themeBootPlugin()],
  server: {
    proxy: {
      "/v1": "http://localhost:8787",
      "/api": "http://localhost:8787",
    },
  },
  test: {
    testTimeout: 20_000,
    hookTimeout: 30_000,
    environment: "happy-dom",
  },
});
