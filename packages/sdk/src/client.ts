import { bucketFor } from "./hash.js";

/** Default request timeout, matching the MCP client's convention. */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Shape returned to SDK callers for a unit that is in an experiment. */
export interface SdkAssignment {
  bucket: number;
  experimentId: string;
  experimentName: string;
  configVersion: number;
  variantKey: string;
  payload: unknown;
  isControl: boolean;
}

export interface InitTrafficLabOptions {
  /** Base URL of the TrafficLab service, e.g. `https://traffic.example.com`. */
  baseUrl: string;
  /** Bearer API token (`tl_...`) with at least viewer access. */
  token: string;
  /** The layer whose config is fetched and resolved locally. */
  layerId: string;
  /** Abort the config request after this many milliseconds. Default 10_000. */
  timeoutMs?: number;
}

interface ConfigVariant {
  key: string;
  subStart: number;
  subEnd: number;
  payload: unknown;
  isControl: boolean;
}

interface ConfigExperiment {
  id: string;
  name: string;
  status: string;
  rangeStart: number;
  rangeEnd: number;
  unallocated: "control" | "none";
  configVersion: number;
  variants: ConfigVariant[];
}

interface LayerConfig {
  salt: string;
  experiments: ConfigExperiment[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseLayerConfig(raw: unknown): LayerConfig {
  if (
    !isRecord(raw) ||
    typeof raw.salt !== "string" ||
    !Array.isArray(raw.experiments)
  ) {
    throw new Error("invalid_config");
  }
  return {
    salt: raw.salt,
    experiments: raw.experiments as ConfigExperiment[],
  };
}

/**
 * A local resolver for one TrafficLab layer.
 *
 * `refreshConfig()` fetches the layer's salt and running experiment ranges
 * once; `getAssignment()` then hashes and resolves entirely in-process with no
 * per-unit network call. The hash and resolution semantics mirror
 * docs/bucketing-spec.md and the Worker, but are implemented independently.
 */
export class TrafficLabClient {
  private readonly configUrl: string;
  private readonly token: string;
  private readonly layerId: string;
  private readonly timeoutMs: number;
  private config: LayerConfig | null = null;

  constructor(opts: InitTrafficLabOptions) {
    this.configUrl = `${opts.baseUrl.replace(/\/+$/, "")}/api/actions/assignment.config`;
    this.token = opts.token;
    this.layerId = opts.layerId;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Load (or reload) the layer's salt and running experiment config.
   *
   * The previous config stays active until a new response is fully parsed, so
   * a failed poll never takes assignment resolution down.
   */
  async refreshConfig(): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(this.configUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ layer_id: this.layerId }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`assignment_config_failed: HTTP ${response.status}`);
      }

      this.config = parseLayerConfig(await response.json());
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Resolve one unit locally.
   *
   * Returns `null` when the bucket is outside every running experiment, when
   * the covering experiment has `unallocated: "none"` and no variant covers
   * the bucket, or when an `unallocated: "control"` experiment has no control
   * variant. All three mean "not in an experiment" to the caller.
   */
  async getAssignment(unitId: string): Promise<SdkAssignment | null> {
    const config = this.config;
    if (config === null) {
      throw new Error("config_not_loaded");
    }

    const bucket = await bucketFor(unitId, this.layerId, config.salt);
    return resolveBucket(bucket, config);
  }

  /** Resolve a batch locally, preserving input order. */
  async getAssignments(
    unitIds: string[],
  ): Promise<(SdkAssignment | null)[]> {
    return Promise.all(unitIds.map((unitId) => this.getAssignment(unitId)));
  }
}

function resolveBucket(
  bucket: number,
  config: LayerConfig,
): SdkAssignment | null {
  for (const experiment of config.experiments) {
    if (experiment.status !== "running") {
      continue;
    }
    if (bucket < experiment.rangeStart || bucket >= experiment.rangeEnd) {
      continue;
    }

    const covering = experiment.variants.find(
      (variant) => bucket >= variant.subStart && bucket < variant.subEnd,
    );
    const variant =
      covering ??
      (experiment.unallocated === "control"
        ? experiment.variants.find((candidate) => candidate.isControl)
        : undefined);

    if (variant === undefined) {
      // `unallocated: "none"`, or a `control` experiment without a control
      // variant: the pinned SdkAssignment has no null variant fields, so the
      // whole result is null ("not in experiment").
      return null;
    }

    return {
      bucket,
      experimentId: experiment.id,
      experimentName: experiment.name,
      configVersion: experiment.configVersion,
      variantKey: variant.key,
      payload: variant.payload,
      isControl: variant.isControl,
    };
  }

  return null;
}

/** Create a local-bucketing client for one layer. */
export function initTrafficLab(
  opts: InitTrafficLabOptions,
): TrafficLabClient {
  return new TrafficLabClient(opts);
}
