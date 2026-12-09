import { describe, expect, it } from "vitest";
import { formatCi, formatMissingRate, sliceStatusLabelKey } from "./slice-format";

describe("slice formatting", () => {
  it("formats missing rates and confidence intervals", () => {
    expect(formatMissingRate(null)).toBe("—");
    expect(formatMissingRate(0)).toBe("0%");
    expect(formatMissingRate(0.125)).toBe("12.5%");
    expect(formatCi(null, null)).toBe("—");
    expect(formatCi(0.1, null)).toBe("—");
    expect(formatCi(0.1, 0.3)).toBe("[0.1000, 0.3000]");
  });

  it("maps slice statuses to locale keys", () => {
    expect(sliceStatusLabelKey("ok")).toBe("page.sliceExplorer.statuses.ok");
    expect(sliceStatusLabelKey("insufficient_data")).toBe(
      "page.sliceExplorer.statuses.insufficient_data",
    );
    expect(sliceStatusLabelKey("srm_breached")).toBe(
      "page.sliceExplorer.statuses.srm_breached",
    );
  });
});
