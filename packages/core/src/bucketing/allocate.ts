/**
 * Pure bucket-range allocation for a layer's `[0, 10000)` bucket space.
 *
 * Experiment ranges are half-open `[start, end)` and must never overlap inside
 * a layer. Variants occupy contiguous sub-ranges inside their experiment's
 * range. These helpers only compute integers; callers own validation and
 * persistence.
 */

const BUCKET_COUNT = 10_000;

/**
 * Find the lowest contiguous free range of `size` buckets in `[0, 10000)`.
 *
 * `occupied` may be unsorted and may contain overlapping intervals; adjacent
 * and overlapping intervals are merged before searching. Returns the first
 * (lowest) fitting range as `[start, start + size)`, or `null` when the layer
 * has no gap large enough. `size` must be a positive integer.
 */
export function findFreeRange(
  occupied: Array<[number, number]>,
  size: number,
): [number, number] | null {
  if (!Number.isInteger(size) || size <= 0 || size > BUCKET_COUNT) {
    return null;
  }

  // Sorting by start lets a single cursor sweep merge overlaps and measure gaps.
  const sorted = [...occupied].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cursor = 0;

  for (const [start, end] of sorted) {
    if (end <= cursor) {
      // Fully behind the sweep, or a duplicate/contained interval.
      continue;
    }

    if (start > cursor && start - cursor >= size) {
      return [cursor, cursor + size];
    }

    if (end > cursor) {
      cursor = end;
    }
    if (cursor >= BUCKET_COUNT) {
      break;
    }
  }

  if (BUCKET_COUNT - cursor >= size) {
    return [cursor, cursor + size];
  }
  return null;
}

/**
 * Split `total` into contiguous sub-ranges proportional to `shares`.
 *
 * Each segment except the last gets `floor(share * length)`, and the last
 * segment absorbs the remainder, so the returned ranges always tile `total`
 * exactly with no gaps or overlaps (assuming shares are non-negative).
 * Returns `[]` for an empty share list or an empty/inverted total range.
 */
export function subRanges(
  total: [number, number],
  shares: number[],
): Array<[number, number]> {
  const [start, end] = total;
  const length = end - start;

  if (shares.length === 0 || length <= 0) {
    return [];
  }
  if (shares.length === 1) {
    return [[start, end]];
  }

  const ranges: Array<[number, number]> = [];
  let cursor = start;

  for (let i = 0; i < shares.length - 1; i++) {
    const width = Math.floor(shares[i]! * length);
    ranges.push([cursor, cursor + width]);
    cursor += width;
  }
  // Tail absorbs flooring remainders so the union is exactly [start, end).
  ranges.push([cursor, end]);

  return ranges;
}
