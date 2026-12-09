import { and, eq } from "drizzle-orm";
import type { Database } from "../db/database";
import { qjRounds, type QjRoundStatus } from "../db/schema";
import { QjClientError, qjClient, type QjRound } from "./qj-client";

/** Statuses that mean "a launch is still in flight" for idempotency guards. */
export const QJ_ACTIVE_ROUND_STATUSES = ["creating", "rating"] as const;

export interface QjLaunchVariant {
  /** Variant key, used in the round name and tracking row. */
  key: string;
  resultsCsv: string;
}

export interface QjLaunchInput {
  db: Database;
  experiment: { id: string; name: string };
  /** QueryJudge base endpoint (from the link row). */
  endpoint: string;
  /** Plaintext token resolved in memory by the caller; never persisted here. */
  token: string;
  /** Shared queries CSV imported once into the project query library. */
  queriesCsv: string;
  variants: QjLaunchVariant[];
  /** Precomputed launch batch (max prior batch + 1). */
  batch: number;
}

export interface QjLaunchRoundResult {
  variant_key: string;
  /** Null only when QJ failed before returning a round id. */
  round_id: string | null;
  status: QjRoundStatus;
}

/**
 * A launch failed before any per-variant work could start (project/config
 * discovery or the shared queries import). Per-variant failures never throw;
 * they are recorded as failed tracking rows so one bad variant cannot abort the
 * rest of the batch.
 */
export class QjLaunchSetupError extends Error {
  constructor(public readonly summary: string) {
    super(summary);
    this.name = "QjLaunchSetupError";
  }
}

interface QjProject {
  id: string;
  [key: string]: unknown;
}

interface QjLlmConfig {
  id: string;
  enabled?: boolean;
  [key: string]: unknown;
}

/**
 * Minimal v1 discovery: use the first QueryJudge project and up to two of its
 * enabled LLM configs (the spike's `llm_panel` shape). TrafficLab has no
 * project/config picker in this milestone; a link is expected to point at an
 * instance where the first project is the intended one.
 */
async function discoverRoundSetup(
  client: ReturnType<typeof qjClient>,
): Promise<{ projectId: string; llmConfigIds: string[] }> {
  const projects = await client.get<{ projects?: QjProject[] }>("/api/projects");
  const project = projects.projects?.find(
    (candidate) => typeof candidate?.id === "string" && candidate.id !== "",
  );
  if (project === undefined) {
    throw new QjLaunchSetupError("no QueryJudge project is available");
  }

  const configs = await client.get<{ configs?: QjLlmConfig[] }>(
    `/api/projects/${encodeURIComponent(project.id)}/llm-configs`,
  );
  const llmConfigIds = (configs.configs ?? [])
    .filter(
      (config) =>
        typeof config?.id === "string" && config.id !== "" && config.enabled !== false,
    )
    .map((config) => config.id)
    .slice(0, 2);

  if (llmConfigIds.length === 0) {
    throw new QjLaunchSetupError(
      "no enabled QueryJudge LLM config is available for llm_panel judging",
    );
  }

  return { projectId: project.id, llmConfigIds };
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" ? (value as JsonRecord) : {};
}

/** Numeric import counter, or null when QJ did not return one. */
function countOf(record: JsonRecord, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function shown(value: number | null): string {
  return value === null ? "unknown" : String(value);
}

/**
 * Query import returns `{imported, duplicates, skipped}` (spike A). It is a
 * project-level library import, so QJ dedupes against existing rows: importing
 * identical content again legitimately returns `{imported: 0, duplicates: N}`.
 * Only a zero import with no dedupe hits is data loss. Skipped/invalid rows are
 * still fatal: silently launching a round with missing queries would produce
 * metrics for a dataset the user did not intend.
 */
function assertQueriesImport(response: unknown): void {
  const record = asRecord(response);
  const imported = countOf(record, "imported");
  const duplicates = countOf(record, "duplicates");
  const skipped = countOf(record, "skipped");
  const invalid =
    countOf(record, "invalid") ?? countOf(record, "queries_invalid");

  const hasProblem =
    (imported !== null && imported === 0 && (duplicates ?? 0) === 0) ||
    (skipped !== null && skipped > 0) ||
    (invalid !== null && invalid > 0);

  if (hasProblem) {
    throw new Error(
      "queries import reported invalid rows: " +
        [
          `imported=${shown(imported)}`,
          `duplicates=${shown(duplicates)}`,
          `skipped=${shown(skipped)}`,
          ...(invalid === null ? [] : [`invalid=${invalid}`]),
        ].join(", "),
    );
  }
}

/**
 * Results import returns `{pairs_created, queries_unmatched, invalid_rows,
 * reuse}` (spike A). Unmatched/invalid rows are fatal for this variant so the
 * review surface sees the exact counts instead of a silently partial round.
 * QJ reports invalid rows as `invalid_rows`; the older key names are kept as
 * fallbacks.
 */
function assertResultsImport(response: unknown): void {
  const record = asRecord(response);
  const pairsCreated = countOf(record, "pairs_created");
  const unmatched =
    countOf(record, "queries_unmatched") ?? countOf(record, "unmatched");
  const invalid =
    countOf(record, "invalid_rows") ??
    countOf(record, "queries_invalid") ??
    countOf(record, "invalid");

  const hasProblem =
    (pairsCreated !== null && pairsCreated === 0) ||
    (unmatched !== null && unmatched > 0) ||
    (invalid !== null && invalid > 0);

  if (hasProblem) {
    throw new Error(
      "results import reported unmatched/invalid rows: " +
        [
          `pairs_created=${shown(pairsCreated)}`,
          `queries_unmatched=${shown(unmatched)}`,
          ...(invalid === null ? [] : [`invalid_rows=${invalid}`]),
        ].join(", "),
    );
  }
}

function summarizeError(error: unknown): string {
  if (error instanceof QjClientError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "unknown error";
}

/**
 * Drive one QueryJudge round for one variant: create → import the variant's
 * results → start. The shared queries CSV is imported once per launch by
 * `launchQjRounds` (QJ's query import is project-level and dedupes against the
 * library). The tracking row is inserted as `creating` before the first
 * network call so a crash/failure cannot leave an untracked round; failures are
 * recorded on that row and never thrown (the caller continues with the
 * remaining variants).
 */
async function launchVariant(
  client: ReturnType<typeof qjClient>,
  input: QjLaunchInput,
  projectId: string,
  llmConfigIds: string[],
  variant: QjLaunchVariant,
): Promise<QjLaunchRoundResult> {
  const rowId = crypto.randomUUID();
  await input.db.insert(qjRounds).values({
    id: rowId,
    experimentId: input.experiment.id,
    variantKey: variant.key,
    batch: input.batch,
    qjProjectId: projectId,
    status: "creating",
  });

  let roundId: string | null = null;
  try {
    const created = await client.post<QjRound>(
      `/api/projects/${encodeURIComponent(projectId)}/rounds`,
      {
        name: `${input.experiment.name} · ${variant.key} · batch ${input.batch}`,
        judging: { mode: "llm_panel", llm_config_ids: llmConfigIds },
      },
    );
    roundId =
      typeof created?.round?.id === "string" && created.round.id !== ""
        ? created.round.id
        : null;
    if (roundId === null) {
      throw new Error("QueryJudge did not return a round id");
    }

    await input.db
      .update(qjRounds)
      .set({ qjRoundId: roundId })
      .where(eq(qjRounds.id, rowId));

    const resultsImport = await client.post(
      `/api/rounds/${encodeURIComponent(roundId)}/import-results`,
      { format: "csv", content: variant.resultsCsv },
    );
    assertResultsImport(resultsImport);

    await client.post(`/api/rounds/${encodeURIComponent(roundId)}/start`, {});

    await input.db
      .update(qjRounds)
      .set({ status: "rating", error: null })
      // Only advance a row that is still ours to advance. If an operator forced
      // the round failed while this launch was in flight, the terminal state
      // wins instead of being resurrected as rating.
      .where(and(eq(qjRounds.id, rowId), eq(qjRounds.status, "creating")));

    return { variant_key: variant.key, round_id: roundId, status: "rating" };
  } catch (error) {
    await input.db
      .update(qjRounds)
      .set({ status: "failed", error: summarizeError(error) })
      // A failed launch only updates a row that is still ours: an operator
      // force-fail (or any other terminal write) made while the request was in
      // flight keeps its error instead of being replaced by this summary.
      .where(and(eq(qjRounds.id, rowId), eq(qjRounds.status, "creating")));

    return { variant_key: variant.key, round_id: roundId, status: "failed" };
  }
}

/**
 * Launch one QueryJudge round per variant for the given batch.
 *
 * The shared queries CSV is imported once up front: QJ's query import is
 * project-level and dedupes against the library, so importing it inside the
 * per-variant loop would make variants 2..n (and every later batch) fail with
 * a duplicate-only response. A failed import aborts the launch before any
 * tracking row exists.
 *
 * Throws `QjLaunchSetupError`/`QjClientError` only when setup fails (before any
 * tracking row exists). Per-variant failures are isolated as described above.
 */
export async function launchQjRounds(
  input: QjLaunchInput,
): Promise<QjLaunchRoundResult[]> {
  const client = qjClient(input.endpoint, input.token);
  const { projectId, llmConfigIds } = await discoverRoundSetup(client);

  const queriesImport = await client.post(
    `/api/projects/${encodeURIComponent(projectId)}/queries/import`,
    { format: "csv", content: input.queriesCsv },
  );
  try {
    assertQueriesImport(queriesImport);
  } catch (error) {
    throw new QjLaunchSetupError(summarizeError(error));
  }

  const results: QjLaunchRoundResult[] = [];
  for (const variant of input.variants) {
    results.push(
      await launchVariant(client, input, projectId, llmConfigIds, variant),
    );
  }
  return results;
}
