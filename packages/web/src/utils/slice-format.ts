import type { SliceStatus } from "./slice-types";

/** Missing-dimension share (0.125 → "12.5%"); unknown stays explicit. */
export function formatMissingRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${Math.round(value * 1000) / 10}%`;
}

/**
 * Confidence interval with a fixed four decimal places so slice rows stay
 * comparable: `[0.1000, 0.3000]`. A missing bound makes the whole CI unknown.
 */
export function formatCi(low: number | null, high: number | null): string {
  if (
    low === null ||
    high === null ||
    !Number.isFinite(low) ||
    !Number.isFinite(high)
  ) {
    return "—";
  }
  return `[${low.toFixed(4)}, ${high.toFixed(4)}]`;
}

export function sliceStatusLabelKey(status: SliceStatus): string {
  return `page.sliceExplorer.statuses.${status}`;
}
