// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { initTheme, setTheme } from "./theme/vue";

const uiCss = readFileSync(resolve(process.cwd(), "src/ui/ui.css"), "utf8");

beforeEach(() => {
  localStorage.clear();
  document.documentElement.classList.remove("dark");
});

describe("shared theme integration", () => {
  it("initializes the shared singleton and persists a manual choice", () => {
    initTheme();
    setTheme("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(localStorage.getItem("tl-theme")).toBe("dark");
  });

  it("no longer owns canonical color tokens in the product css", () => {
    expect(uiCss).not.toMatch(/--bg:\s*#/);
    expect(uiCss).not.toMatch(/--accent:\s*#/);
    expect(uiCss).not.toMatch(/--surface:\s*#/);
  });
});
