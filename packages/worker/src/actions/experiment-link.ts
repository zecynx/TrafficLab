import { and, eq, notInArray } from "drizzle-orm";
import { z } from "zod";
import type { DrizzleDb } from "../db/client";
import {
  experimentLinks,
  experiments,
  linkConfigs,
  variantQjData,
  variants,
} from "../db/schema";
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
  db: DrizzleDb,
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

    await ctx.db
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
      });

    if (input.variant_data !== undefined) {
      const keys = input.variant_data.map((row) => row.variant_key);
      // Replace the variant set so a removed/renamed variant cannot leave stale
      // rows behind.
      if (keys.length === 0) {
        await ctx.db
          .delete(variantQjData)
          .where(eq(variantQjData.experimentId, experiment.id));
      } else {
        await ctx.db
          .delete(variantQjData)
          .where(
            and(
              eq(variantQjData.experimentId, experiment.id),
              notInArray(variantQjData.variantKey, keys),
            ),
          );
      }

      for (const row of input.variant_data) {
        await ctx.db
          .insert(variantQjData)
          .values({
            experimentId: experiment.id,
            variantKey: row.variant_key,
            resultsCsv: row.results_csv,
          })
          .onConflictDoUpdate({
            target: [variantQjData.experimentId, variantQjData.variantKey],
            set: { resultsCsv: row.results_csv },
          });
      }
    }

    return { ok: true };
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
