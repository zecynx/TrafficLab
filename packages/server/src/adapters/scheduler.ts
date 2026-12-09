import { handleScheduledCleanup } from "@trafficlab/core/cron/cleanup";
import { handleDemoReset } from "@trafficlab/core/cron/demo-reset";
import { handleQjSync } from "@trafficlab/core/cron/qj-sync";
import { handleScheduledReportRefresh } from "@trafficlab/core/cron/report-refresh";
import type { CoreConfig } from "@trafficlab/core/config";
import type { Database } from "@trafficlab/core/db/database";
import { DEMO_RESET_CRON } from "@trafficlab/core/demo/gate";
import type { PasswordHasher } from "@trafficlab/core/ports";

/** Cron literals shared with the Cloudflare adapter and wrangler triggers. */
export const REPORT_REFRESH_CRON = "13,43 * * * *";
export const QJ_SYNC_CRON = "23,53 * * * *";
export const CLEANUP_CRON = "37 3 * * *";

const MINUTE_MS = 60_000;

export interface ParsedCron {
  /** Minute-of-hour values, sorted ascending. */
  minutes: number[];
  /** Hour-of-day, or `null` for `*`. */
  hour: number | null;
}

function parseField(
  value: string,
  min: number,
  max: number,
  field: string,
): number {
  if (!/^\d{1,2}$/.test(value)) {
    throw new Error(`Invalid cron ${field}: ${JSON.stringify(value)}`);
  }
  const parsed = Number(value);
  if (parsed < min || parsed > max) {
    throw new Error(`Cron ${field} out of range: ${value}`);
  }
  return parsed;
}

/**
 * Parse the subset of cron syntax used by TrafficLab:
 *
 * - minute: `*` or a comma-separated list of values
 * - hour: `*` or a single value
 * - day-of-month, month, day-of-week: must be `*`
 *
 * Anything else throws instead of silently never firing.
 */
export function parseCron(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || fields.some((field) => field === "")) {
    throw new Error(`Expected 5 cron fields: ${JSON.stringify(expression)}`);
  }

  const [minuteField, hourField, dayField, monthField, weekdayField] = fields;

  if (dayField !== "*" || monthField !== "*" || weekdayField !== "*") {
    throw new Error(
      `Only wildcard day/month/weekday are supported: ${JSON.stringify(expression)}`,
    );
  }

  let minutes: number[];
  if (minuteField === "*") {
    minutes = Array.from({ length: 60 }, (_, index) => index);
  } else {
    const parsed = minuteField
      .split(",")
      .map((value) => parseField(value, 0, 59, "minute"));
    minutes = [...new Set(parsed)].sort((a, b) => a - b);
  }

  const hour =
    hourField === "*" ? null : parseField(hourField, 0, 23, "hour");

  return { minutes, hour };
}

/**
 * Next UTC occurrence strictly after `now`. The supported grammar always
 * fires at least once per day, so a minute-by-minute scan is both exact and
 * cheap (at most ~1441 steps per call).
 */
export function nextRun(expression: string, now: Date): Date {
  const { minutes, hour } = parseCron(expression);
  if (Number.isNaN(now.getTime())) {
    throw new Error("nextRun received an invalid date");
  }

  const start = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const last = start + 2 * 24 * 60 * MINUTE_MS;

  for (let time = start; time <= last; time += MINUTE_MS) {
    const candidate = new Date(time);
    if (hour !== null && candidate.getUTCHours() !== hour) continue;
    if (!minutes.includes(candidate.getUTCMinutes())) continue;
    return candidate;
  }

  // Unreachable for the validated grammar, but never loop forever.
  throw new Error(`Cron expression has no occurrence: ${expression}`);
}

export interface SchedulerDeps {
  db: Database;
  config: CoreConfig;
  passwords: PasswordHasher;
}

export interface SchedulerHandle {
  /** Cancel the pending timer; a currently running job is allowed to finish. */
  stop(): void;
}

interface ScheduledJob {
  cron: string;
  label: string;
  run(): Promise<void>;
}

/**
 * Start the Node cron loop. One timer is armed for the nearest of the four
 * jobs; after each run the scheduler re-arms for the next nearest trigger.
 *
 * Single-instance semantics: this scheduler is process-local. Running two
 * server replicas against the same database would execute every job twice.
 * The jobs are written to be safe to retry, but deployments that scale out
 * should run exactly one scheduler process (or move cron back to a shared
 * scheduler) rather than rely on deduplication.
 */
export function startScheduler({
  db,
  config,
  passwords,
}: SchedulerDeps): SchedulerHandle {
  const jobs: ScheduledJob[] = [
    {
      cron: REPORT_REFRESH_CRON,
      label: "report-refresh",
      run: async () => {
        await handleScheduledReportRefresh(db);
      },
    },
    {
      cron: QJ_SYNC_CRON,
      label: "qj-sync",
      run: () => handleQjSync(db, config),
    },
    {
      cron: CLEANUP_CRON,
      label: "cleanup",
      run: () => handleScheduledCleanup(db),
    },
    {
      cron: DEMO_RESET_CRON,
      label: "demo-reset",
      run: () => handleDemoReset(db, passwords, config),
    },
  ];

  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const arm = (): void => {
    if (stopped) return;

    const now = new Date();
    let nearest: { job: ScheduledJob; at: Date } | undefined;
    for (const job of jobs) {
      const at = nextRun(job.cron, now);
      if (nearest === undefined || at.getTime() < nearest.at.getTime()) {
        nearest = { job, at };
      }
    }

    const delay = Math.max(0, nearest!.at.getTime() - Date.now());
    timer = setTimeout(() => {
      timer = undefined;
      void execute(nearest!.job);
    }, delay);
  };

  const execute = async (job: ScheduledJob): Promise<void> => {
    try {
      await job.run();
    } catch (error) {
      // A failing job must not stop the scheduler from arming the next run.
      console.error(`scheduler: ${job.label} failed`, {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      arm();
    }
  };

  arm();

  return {
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
