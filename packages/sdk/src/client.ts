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

/** One product event to report through `track`. */
export interface TrackEvent {
  /** Experiment the event belongs to. */
  experimentId: string;
  /** Event name, e.g. `exposure`, `click`, `purchase`. */
  event: string;
  /**
   * Bucketing unit for automatic attribution. Required: `event.ingest`
   * rejects every row without a non-empty `unit_id`.
   */
  unitId: string;
  /** Custom event payload. */
  props?: Record<string, unknown>;
}

/** Row-level tolerant ingest result, passed through from `event.ingest`. */
export interface TrackResult {
  accepted: number;
  invalid: number;
  invalid_samples: unknown[];
}

export interface InitTrafficLabOptions {
  /** Base URL of the TrafficLab service, e.g. `https://traffic.example.com`. */
  baseUrl: string;
  /** Bearer API token (`tl_...`) with at least viewer access. */
  token: string;
  /** The layer whose config is fetched and resolved locally. */
  layerId: string;
  /**
   * API path prefix. Defaults to `/v1` (the formal API). Set `/api` for
   * servers older than 0.2.0, where `/api` is the only available prefix.
   * Leading and trailing slashes are normalized.
   */
  apiPrefix?: string;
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

/** Wire shape for one row posted to `POST {apiPrefix}/events`. */
interface WireTrackEvent {
  experiment_id: string;
  event_name: string;
  unit_id: string;
  variant_id?: string;
  config_version?: number;
  ts: number;
  props?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Normalizes an API path prefix to one leading slash and no trailing slash.
 *
 * Lenient by design so configuration copied from a URL or a previous client
 * version keeps working: `"api"`, `"/api/"`, and `" api/ "` all become
 * `"/api"`. Missing, empty, or bare `/` prefixes fall back to `/v1`.
 */
export function normalizeApiPrefix(raw?: string): string {
  const trimmed = (raw ?? "/v1").trim();
  if (trimmed === "" || trimmed === "/") return "/v1";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, "");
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

function parseTrackResult(raw: unknown): TrackResult {
  if (
    !isRecord(raw) ||
    typeof raw.accepted !== "number" ||
    typeof raw.invalid !== "number" ||
    !Array.isArray(raw.invalid_samples)
  ) {
    throw new Error("track_failed: invalid response body");
  }
  return {
    accepted: raw.accepted,
    invalid: raw.invalid,
    invalid_samples: raw.invalid_samples,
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
  private readonly eventsUrl: string;
  private readonly token: string;
  private readonly layerId: string;
  private readonly timeoutMs: number;
  private config: LayerConfig | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;

  constructor(opts: InitTrafficLabOptions) {
    const baseUrl = opts.baseUrl.replace(/\/+$/, "");
    const prefix = normalizeApiPrefix(opts.apiPrefix);
    this.configUrl = `${baseUrl}${prefix}/actions/assignment.config`;
    this.eventsUrl = `${baseUrl}${prefix}/events`;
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

  /**
   * Report a batch of product events to `POST {apiPrefix}/events`.
   *
   * Each event's attribution is filled in automatically from the local
   * assignment: `variant_id` carries the assignment's variant **key** and
   * `config_version` its config version, both in the snake_case wire shape.
   * Fields stay absent when the unit is outside every running experiment or
   * when the unit's assignment belongs to a different experiment than the
   * event (never borrow another experiment's variant).
   *
   * `unitId` is required because `event.ingest` rejects rows without a
   * non-empty `unit_id`. An empty batch resolves locally to an all-zero
   * result without a request, and an empty `unitId` throws `invalid_unit_id`
   * before anything is posted.
   *
   * A non-2xx response throws `track_failed: HTTP <status>`; a transport
   * failure throws `network_error`. Reading before a successful
   * `refreshConfig()` throws `config_not_loaded`.
   */
  async track(events: TrackEvent[]): Promise<TrackResult> {
    if (events.length === 0) {
      return { accepted: 0, invalid: 0, invalid_samples: [] };
    }

    if (this.config === null) {
      throw new Error("config_not_loaded");
    }

    if (
      events.some(
        (event) =>
          typeof event.unitId !== "string" || event.unitId.length === 0,
      )
    ) {
      throw new Error("invalid_unit_id");
    }

    const unitIds = [...new Set(events.map((event) => event.unitId))];
    const assignments = new Map<string, SdkAssignment | null>();
    await Promise.all(
      unitIds.map(async (unitId) => {
        assignments.set(unitId, await this.getAssignment(unitId));
      }),
    );

    const ts = Date.now();
    const payload: WireTrackEvent[] = events.map((event) => {
      const assignment = assignments.get(event.unitId) ?? null;
      const attribution =
        assignment !== null && assignment.experimentId === event.experimentId
          ? assignment
          : null;

      return {
        experiment_id: event.experimentId,
        event_name: event.event,
        unit_id: event.unitId,
        ...(attribution === null
          ? {}
          : {
              variant_id: attribution.variantKey,
              config_version: attribution.configVersion,
            }),
        ts,
        ...(event.props === undefined ? {} : { props: event.props }),
      };
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;

    try {
      response = await fetch(this.eventsUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ events: payload }),
        signal: controller.signal,
      });
    } catch {
      throw new Error("network_error");
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new Error(`track_failed: HTTP ${response.status}`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error("track_failed: invalid response body");
    }
    return parseTrackResult(body);
  }

  /**
   * Refresh the config on a fixed interval until the returned function is
   * called. A failed refresh keeps the previous config (and the next tick
   * retries), so polling never rejects or takes assignment resolution down.
   *
   * A slow refresh is never overlapped: ticks that fire while one is still in
   * flight are skipped. Calling `startPolling` again replaces the previous
   * interval instead of stacking a second one; the returned stop function only
   * stops the interval it created.
   */
  startPolling(intervalMs: number): () => void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
    }

    const timer = setInterval(() => {
      if (this.pollInFlight) {
        return;
      }
      this.pollInFlight = true;
      void this.refreshConfig()
        .catch(() => {
          // Keep the last good config; the next tick retries.
        })
        .finally(() => {
          this.pollInFlight = false;
        });
    }, intervalMs);
    this.pollTimer = timer;

    return () => {
      if (this.pollTimer !== timer) {
        // Superseded by a later `startPolling`; leave the new timer alone.
        return;
      }
      clearInterval(timer);
      this.pollTimer = null;
    };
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
