/**
 * Two-level bucket resolution: layer bucket -> experiment -> variant.
 *
 * Pure and stateless. The caller hashes a unit into `[0, 10000)` and supplies
 * the layer's experiments plus each experiment's variants. Only `running`
 * experiments participate. Experiment ranges are disjoint by construction
 * (see `findFreeRange`), so at most one experiment can match a bucket.
 */

/** Minimal experiment shape needed by the resolver. */
export interface ResolvableExperiment {
  id: string;
  name: string;
  status: string;
  rangeStart: number;
  rangeEnd: number;
  unallocated: "control" | "none";
  configVersion: number;
}

/** Minimal variant shape needed by the resolver. */
export interface ResolvableVariant {
  key: string;
  subStart: number;
  subEnd: number;
  payload: unknown;
  isControl: boolean;
}

export interface ResolvedAssignment {
  bucket: number;
  experiment: { id: string; name: string; configVersion: number } | null;
  variant: { key: string; payload: unknown; isControl: boolean } | null;
}

/**
 * Resolve a bucket to its experiment and variant.
 *
 * - Experiments whose `status` is not `"running"` are ignored.
 * - Experiment ranges and variant sub-ranges are half-open: the start is
 *   inclusive, the end is exclusive.
 * - A bucket inside a running experiment but outside every variant sub-range
 *   falls back to the experiment's control variant when `unallocated` is
 *   `"control"`, or resolves to `variant: null` when it is `"none"`.
 * - If corrupt data overlaps two running experiments, the first in input order
 *   wins; the allocator prevents this structurally.
 */
export function resolveBucket(
  bucket: number,
  experiments: ResolvableExperiment[],
  variantsByExperiment: Map<string, ResolvableVariant[]>,
): ResolvedAssignment {
  for (const experiment of experiments) {
    if (experiment.status !== "running") {
      continue;
    }
    if (bucket < experiment.rangeStart || bucket >= experiment.rangeEnd) {
      continue;
    }

    const variants = variantsByExperiment.get(experiment.id) ?? [];
    const covering = variants.find(
      (variant) => bucket >= variant.subStart && bucket < variant.subEnd,
    );

    let variant: ResolvedAssignment["variant"] = null;
    if (covering) {
      variant = {
        key: covering.key,
        payload: covering.payload,
        isControl: covering.isControl,
      };
    } else if (experiment.unallocated === "control") {
      const control = variants.find((candidate) => candidate.isControl);
      if (control) {
        variant = {
          key: control.key,
          payload: control.payload,
          isControl: true,
        };
      }
    }

    return {
      bucket,
      experiment: {
        id: experiment.id,
        name: experiment.name,
        configVersion: experiment.configVersion,
      },
      variant,
    };
  }

  return { bucket, experiment: null, variant: null };
}
