import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  resolve(process.cwd(), "src/pages/ExperimentDetailPage.vue"),
  "utf8",
);

type NumberConstraint = { min: number; step: number | "any" };

function constraintFor(model: string): NumberConstraint {
  const block = new RegExp(`v-model="${model}"[\\s\\S]*?/>`).exec(source)?.[0] ?? "";
  expect(block).not.toBe("");

  const min = Number(/min="([^"]+)"/.exec(block)?.[1]);
  const rawStep = /step="([^"]+)"/.exec(block)?.[1] ?? "";
  expect(Number.isFinite(min)).toBe(true);

  return { min, step: rawStep === "any" ? "any" : Number(rawStep) };
}

function isOffStep(value: number, constraint: NumberConstraint): boolean {
  if (constraint.step === "any") return false;
  expect(Number.isFinite(constraint.step)).toBe(true);
  expect(constraint.step).toBeGreaterThan(0);

  const steps = (value - constraint.min) / constraint.step;
  return Math.abs(steps - Math.round(steps)) > 1e-6;
}

/**
 * Native form validation silently blocks "保存修改" when a number input is
 * off-step, so every percentage the edit dialog pre-fills must be accepted.
 */
describe("experiment edit percentage inputs", () => {
  it("traffic share accepts whole-number percentages and bucket granularity", () => {
    const constraint = constraintFor("editForm.trafficShare");

    for (const percent of [constraint.min, 1, 20, 20.01, 100]) {
      expect(isOffStep(percent, constraint), `${percent}% must be valid`).toBe(false);
    }
  });

  it("variant share accepts fractions derived from bucket split", () => {
    const constraint = constraintFor("variant.share");

    for (const percent of [0, 50, 49.975, 50.025, 33.3333, 100]) {
      expect(isOffStep(percent, constraint), `${percent}% must be valid`).toBe(false);
    }
  });
});
