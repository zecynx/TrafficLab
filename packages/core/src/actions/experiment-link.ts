import { and, eq, inArray, max, notInArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { z } from "zod";
import { CredentialKeyMissingError } from "../security";
import type { Database } from "../db/database";
import {
  experimentLinks,
  experiments,
  linkConfigs,
  qjRounds,
  variantQjData,
  variants,
} from "../db/schema";
import {
  QjLaunchSetupError,
  QJ_ACTIVE_ROUND_STATUSES,
  launchQjRounds,
  type QjLaunchRoundResult,
} from "../links/orchestrate";
import { QjClientError } from "../links/qj-client";
import { resolveLinkToken } from "./link";
import {
  ActionError,
  defineAction,
  type ActionContext,
  type Permission,
} from "./types";

/** Experimenters configure integrations; viewers may not. */
const experimentLinkWritePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter"],
};

const variantDataSchema = z.object({
  variant_key: z.string().trim().min(1),
  results_csv: z.string().min(1),
});

const configureQjInputSchema = z.object({
  experiment_id: z.string().min(1),
  enabled: z.boolean(),
  // Required when enabling; preserved on disable when omitted.
  queries_csv: z.string().min(1).optional(),
  variant_data: z.array(variantDataSchema).optional(),
});

const configureSbInputSchema = z.object({
  experiment_id: z.string().min(1),
  enabled: z.boolean(),
});

function invalidParams(
  message: string,
  path: Array<string | number> = [],
): never {
  throw new ActionError(400, "invalid_params", [
    { code: "custom", path, message },
  ]);
}

/** Tenant-scoped experiment existence check (cross-tenant ids are 404). */
async function loadExperiment(
  ctx: ActionContext,
  experimentId: string,
): Promise<{ id: string }> {
  const [experiment] = await ctx.db
    .select({ id: experiments.id })
    .from(experiments)
    .where(
      and(
        eq(experiments.id, experimentId),
        eq(experiments.tenantId, ctx.actor.tenantId),
      ),
    )
    .limit(1);

  if (experiment === undefined) {
    throw new ActionError(404, "not_found");
  }
  return experiment;
}

/** The experiment's variant keys, used to validate `variant_data` rows. */
async function variantKeysOf(
  db: Database,
  experimentId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ key: variants.key })
    .from(variants)
    .where(eq(variants.experimentId, experimentId));
  return new Set(rows.map((row) => row.key));
}

export const configureQj = defineAction<
  z.infer<typeof configureQjInputSchema>,
  { ok: true }
>({
  name: "experiment.qj.configure",
  description:
    "Configure QueryJudge for an experiment: shared queries CSV and per-variant results CSV data.",
  input: configureQjInputSchema,
  permission: experimentLinkWritePermission,
  trustDefault: "confirm",
  // CSVs can be large and contain product data; keep audit rows compact.
  audit: { entity: "experiment_link", mode: "summary" },
  handler: async (ctx, input) => {
    const experiment = await loadExperiment(ctx, input.experiment_id);
    const experimentKeys = await variantKeysOf(ctx.db, experiment.id);

    // Validate the whole payload before writing anything.
    const seen = new Set<string>();
    if (input.variant_data !== undefined) {
      input.variant_data.forEach((row, index) => {
        if (!experimentKeys.has(row.variant_key)) {
          invalidParams(
            `variant_key "${row.variant_key}" does not belong to this experiment`,
            ["variant_data", index, "variant_key"],
          );
        }
        if (seen.has(row.variant_key)) {
          invalidParams(`duplicate variant_key "${row.variant_key}"`, [
            "variant_data",
            index,
            "variant_key",
          ]);
        }
        seen.add(row.variant_key);
      });
    }

    if (input.enabled) {
      if (input.queries_csv === undefined) {
        invalidParams("queries_csv is required when enabling QueryJudge", [
          "queries_csv",
        ]);
      }
      if (input.variant_data === undefined) {
        invalidParams(
          "variant_data must include a results_csv for every experiment variant",
          ["variant_data"],
        );
      }
      for (const key of experimentKeys) {
        if (!seen.has(key)) {
          invalidParams(
            `variant_data is missing variant_key "${key}"`,
            ["variant_data"],
          );
        }
      }
    }

    const [existing] = await ctx.db
      .select({
        linkId: experimentLinks.linkId,
        qjQueriesCsv: experimentLinks.qjQueriesCsv,
      })
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experiment.id))
      .limit(1);

    // Bind the tenant's QueryJudge link while enabled so `link.delete` sees the
    // reference. Disabling releases it (the CSVs stay for a later re-enable).
    let linkId: string | null = null;
    if (input.enabled) {
      linkId = existing?.linkId ?? null;
      if (linkId === null) {
        const [qjLink] = await ctx.db
          .select({ id: linkConfigs.id })
          .from(linkConfigs)
          .where(
            and(
              eq(linkConfigs.tenantId, ctx.actor.tenantId),
              eq(linkConfigs.type, "queryjudge"),
            ),
          )
          .orderBy(linkConfigs.createdAt, linkConfigs.id)
          .limit(1);
        linkId = qjLink?.id ?? null;
      }
    }

    const queriesCsv =
      input.queries_csv ?? existing?.qjQueriesCsv ?? null;

    // The link row and all variant rows commit as one unit of work: a failure
    // anywhere leaves the previous configuration fully intact instead of a
    // half-written mix of old and new CSVs.
    await ctx.db.unitOfWork((tx) => {
      const writes: BatchItem<"sqlite">[] = [
        tx
          .insert(experimentLinks)
          .values({
            experimentId: experiment.id,
            linkId,
            qjEnabled: input.enabled,
            qjQueriesCsv: queriesCsv,
          })
          .onConflictDoUpdate({
            target: experimentLinks.experimentId,
            set: {
              linkId,
              qjEnabled: input.enabled,
              qjQueriesCsv: queriesCsv,
            },
          }),
      ];

      if (input.variant_data !== undefined) {
        const keys = input.variant_data.map((row) => row.variant_key);
        // Replace the variant set so a removed/renamed variant cannot leave
        // stale rows behind.
        writes.push(
          keys.length === 0
            ? tx
                .delete(variantQjData)
                .where(eq(variantQjData.experimentId, experiment.id))
            : tx
                .delete(variantQjData)
                .where(
                  and(
                    eq(variantQjData.experimentId, experiment.id),
                    notInArray(variantQjData.variantKey, keys),
                  ),
                ),
        );

        for (const row of input.variant_data) {
          writes.push(
            tx
              .insert(variantQjData)
              .values({
                experimentId: experiment.id,
                variantKey: row.variant_key,
                resultsCsv: row.results_csv,
              })
              .onConflictDoUpdate({
                target: [variantQjData.experimentId, variantQjData.variantKey],
                set: { resultsCsv: row.results_csv },
              }),
          );
        }
      }

      return writes;
    });

    return { ok: true };
  },
});

const launchInputSchema = z.object({
  experiment_id: z.string().min(1),
});

export interface QjLaunchOutput {
  batch: number;
  rounds: QjLaunchRoundResult[];
}

/** Missing key maps to 503; other credential failures stay generic 500s. */
function isMissingCredentialKey(error: unknown): boolean {
  return (
    error instanceof CredentialKeyMissingError ||
    (error as { name?: string } | null)?.name === "CredentialKeyMissingError"
  );
}

/** Collect messages from an error and its nested causes (D1 wraps errors). */
function errorMessages(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      messages.push(current.message);
      current = (current as { cause?: unknown }).cause;
    } else if (typeof current === "object") {
      const record = current as { message?: unknown; cause?: unknown };
      if (typeof record.message === "string") messages.push(record.message);
      current = record.cause;
    } else {
      messages.push(String(current));
      break;
    }
  }
  return messages.join(" | ");
}

/** True when the error (or a nested cause) is a D1 UNIQUE violation for `target`. */
function isUniqueViolation(error: unknown, target: string): boolean {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`UNIQUE constraint failed:\\s*${escaped}`, "i").test(
    errorMessages(error),
  );
}

/** Discovery failures happen before tracking rows exist; surface a 502. */
function qjError(message: string): never {
  throw new ActionError(502, "qj_error", [
    { code: "custom", path: [], message },
  ]);
}

export const qjLaunch = defineAction<
  z.infer<typeof launchInputSchema>,
  QjLaunchOutput
>({
  name: "link.qjLaunch",
  description:
    "Launch one QueryJudge round per variant for the next batch, importing the shared queries and each variant's results CSV.",
  input: launchInputSchema,
  permission: experimentLinkWritePermission,
  trustDefault: "confirm",
  // CSVs and QJ ids are implementation detail; the audit row stays compact.
  audit: { entity: "qj_round", mode: "summary" },
  handler: async (ctx, input) => {
    const [experiment] = await ctx.db
      .select({
        id: experiments.id,
        name: experiments.name,
        status: experiments.status,
      })
      .from(experiments)
      .where(
        and(
          eq(experiments.id, input.experiment_id),
          eq(experiments.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (experiment === undefined) {
      throw new ActionError(404, "not_found");
    }

    if (experiment.status !== "running" && experiment.status !== "paused") {
      throw new ActionError(409, "invalid_status");
    }

    const [config] = await ctx.db
      .select({
        linkId: experimentLinks.linkId,
        qjEnabled: experimentLinks.qjEnabled,
        qjQueriesCsv: experimentLinks.qjQueriesCsv,
      })
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experiment.id))
      .limit(1);

    if (
      config === undefined ||
      !config.qjEnabled ||
      config.linkId === null ||
      config.qjQueriesCsv === null ||
      config.qjQueriesCsv === ""
    ) {
      throw new ActionError(409, "qj_not_configured");
    }

    // Tenant-scoped lookup: a link bound from another tenant (or no link at
    // all) is not launchable.
    const [link] = await ctx.db
      .select({
        endpoint: linkConfigs.endpoint,
        tokenCiphertext: linkConfigs.tokenCiphertext,
      })
      .from(linkConfigs)
      .where(
        and(
          eq(linkConfigs.id, config.linkId),
          eq(linkConfigs.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (link === undefined || link.tokenCiphertext === null) {
      throw new ActionError(409, "qj_not_configured");
    }

    const variantRows = await ctx.db
      .select({ key: variants.key })
      .from(variants)
      .where(eq(variants.experimentId, experiment.id))
      .orderBy(variants.subStart, variants.key);

    const dataRows = await ctx.db
      .select({
        variantKey: variantQjData.variantKey,
        resultsCsv: variantQjData.resultsCsv,
      })
      .from(variantQjData)
      .where(eq(variantQjData.experimentId, experiment.id));
    const resultsByKey = new Map(
      dataRows.map((row) => [row.variantKey, row.resultsCsv]),
    );

    if (variantRows.length === 0) {
      throw new ActionError(409, "qj_not_configured");
    }

    const launchVariants = variantRows.map((variant) => {
      const resultsCsv = resultsByKey.get(variant.key);
      if (resultsCsv === undefined || resultsCsv === "") {
        throw new ActionError(409, "qj_not_configured");
      }
      return { key: variant.key, resultsCsv };
    });

    // Any non-terminal tracking row means a launch is still in flight.
    const [active] = await ctx.db
      .select({ id: qjRounds.id })
      .from(qjRounds)
      .where(
        and(
          eq(qjRounds.experimentId, experiment.id),
          inArray(qjRounds.status, [...QJ_ACTIVE_ROUND_STATUSES]),
        ),
      )
      .limit(1);
    if (active !== undefined) {
      throw new ActionError(409, "launch_in_progress");
    }

    const [batchRow] = await ctx.db
      .select({ batch: max(qjRounds.batch) })
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experiment.id));
    const batch = (batchRow?.batch ?? 0) + 1;

    let token: string | null;
    try {
      token = await resolveLinkToken(
        ctx.db,
        config.linkId,
        ctx.config.credentialKey ?? "",
        ctx.actor.tenantId,
      );
    } catch (error) {
      if (isMissingCredentialKey(error)) {
        throw new ActionError(503, "encryption_not_configured");
      }
      throw error;
    }
    if (token === null) {
      throw new ActionError(409, "qj_not_configured");
    }

    try {
      const rounds = await launchQjRounds({
        db: ctx.db,
        experiment: { id: experiment.id, name: experiment.name },
        endpoint: link.endpoint,
        token,
        queriesCsv: config.qjQueriesCsv,
        variants: launchVariants,
        batch,
      });
      return { batch, rounds };
    } catch (error) {
      if (isUniqueViolation(error, "qj_rounds.experiment_id")) {
        // Two launches raced past the active-row check. The unique
        // (experiment, variant, batch) index picks one winner; the loser is
        // still a launch collision, not an internal server error.
        throw new ActionError(409, "launch_in_progress");
      }
      if (error instanceof QjLaunchSetupError) {
        qjError(error.summary);
      }
      if (error instanceof QjClientError) {
        qjError(`${error.code}: ${error.message}`);
      }
      throw error;
    }
  },
});

const qjFailInputSchema = z.object({
  experiment_id: z.string().min(1),
});

export interface QjFailOutput {
  failed: number;
}

/**
 * Escape hatch for a wedged QueryJudge launch: QJ being down or its credential
 * being lost leaves tracking rows non-terminal, which blocks every future
 * launch. Force-failing them restores the launch guard without touching rows
 * that already completed.
 */
export const qjFail = defineAction<
  z.infer<typeof qjFailInputSchema>,
  QjFailOutput
>({
  name: "link.qjFail",
  description:
    "Force-fail every non-terminal (creating/rating) QueryJudge tracking row for an experiment. Terminal (done/failed) rows are untouched; a repeat call is a no-op and returns failed: 0.",
  input: qjFailInputSchema,
  permission: experimentLinkWritePermission,
  trustDefault: "confirm",
  // Rows carry QJ ids/metrics; the audit row only records the action.
  audit: { entity: "qj_round", mode: "summary" },
  handler: async (ctx, input) => {
    const experiment = await loadExperiment(ctx, input.experiment_id);

    // The predicate pins the non-terminal statuses, so a concurrent sync that
    // already completed a row cannot be overwritten back to failed.
    const failed = await ctx.db
      .update(qjRounds)
      .set({ status: "failed", error: "operator_force_fail" })
      .where(
        and(
          eq(qjRounds.experimentId, experiment.id),
          inArray(qjRounds.status, [...QJ_ACTIVE_ROUND_STATUSES]),
        ),
      )
      .returning({ id: qjRounds.id });

    return { failed: failed.length };
  },
});

export const configureSb = defineAction<
  z.infer<typeof configureSbInputSchema>,
  { ok: true }
>({
  name: "experiment.sb.configure",
  description:
    "Enable or disable the CaseLoop (SB) sister-project block for an experiment.",
  input: configureSbInputSchema,
  permission: experimentLinkWritePermission,
  trustDefault: "confirm",
  audit: { entity: "experiment_link", mode: "summary" },
  handler: async (ctx, input) => {
    const experiment = await loadExperiment(ctx, input.experiment_id);

    await ctx.db
      .insert(experimentLinks)
      .values({
        experimentId: experiment.id,
        sbEnabled: input.enabled,
      })
      .onConflictDoUpdate({
        target: experimentLinks.experimentId,
        set: { sbEnabled: input.enabled },
      });

    return { ok: true };
  },
});
