import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { bucketFor } from "../bucketing/hash";
import {
  resolveBucket,
  type ResolvableExperiment,
  type ResolvableVariant,
} from "../bucketing/resolve";
import { BUCKETING_VECTORS_V1 } from "../bucketing/vectors";
import {
  configVersions,
  experiments,
  layers,
  variants,
  type ExperimentStatus,
  type UnallocatedMode,
} from "../db/schema";
import {
  ActionError,
  defineAction,
  type ActionContext,
  type Permission,
} from "./types";

/** Any authenticated tenant member (viewer included) may read assignments. */
const assignmentReadPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
};

/** Maximum units accepted in one stateless assign batch. */
const MAX_UNIT_IDS = 500;

export interface AssignmentConfigVariant {
  key: string;
  subStart: number;
  subEnd: number;
  payload: unknown;
  isControl: boolean;
}

export interface AssignmentConfigExperiment {
  id: string;
  name: string;
  status: ExperimentStatus;
  rangeStart: number;
  rangeEnd: number;
  unallocated: UnallocatedMode;
  configVersion: number;
  variants: AssignmentConfigVariant[];
}

export interface AssignmentConfigOutput {
  salt: string;
  experiments: AssignmentConfigExperiment[];
}

export interface AssignmentExportOutput {
  format: "trafficlab.bucketing-config/v1";
  generated_at: string;
  layer: { id: string; name: string; salt: string };
  algorithm: {
    hash: "sha256";
    separator: ":";
    bucket_count: 10000;
    spec_version: "v1";
  };
  experiments: AssignmentConfigExperiment[];
  test_vectors: typeof BUCKETING_VECTORS_V1;
}

export interface Assignment {
  unit_id: string;
  bucket: number;
  experiment_id: string | null;
  experiment_name: string | null;
  config_version: number | null;
  variant_key: string | null;
  payload: unknown | null;
  is_control: boolean | null;
}

export interface AssignmentOutput {
  assignments: Assignment[];
}

const assignmentConfigInputSchema = z.object({ layer_id: z.string() });

const assignmentAssignInputSchema = z.object({
  layer_id: z.string(),
  unit_ids: z.array(z.string()).min(1).max(MAX_UNIT_IDS),
});

type AssignmentConfigInput = z.infer<typeof assignmentConfigInputSchema>;
type AssignmentAssignInput = z.infer<typeof assignmentAssignInputSchema>;

interface RunningLayerConfig {
  layer: { id: string; name: string; salt: string };
  /** Only `running` experiments participate in resolution. */
  experiments: ResolvableExperiment[];
  variantsByExperiment: Map<string, ResolvableVariant[]>;
}

/**
 * Load everything the resolver needs for one layer: the salt, its running
 * experiments with their current config version, and their variants.
 *
 * Scoped by the actor's tenant so a cross-tenant or unknown layer id maps
 * uniformly to 404. Pure read: no writes.
 */
async function loadRunningLayerConfig(
  ctx: ActionContext,
  layerId: string,
): Promise<RunningLayerConfig> {
  const [layer] = await ctx.db
    .select({ id: layers.id, name: layers.name, salt: layers.salt })
    .from(layers)
    .where(
      and(eq(layers.id, layerId), eq(layers.tenantId, ctx.actor.tenantId)),
    )
    .limit(1);

  if (layer === undefined) {
    throw new ActionError(404, "not_found");
  }

  const experimentRows = await ctx.db
    .select({
      id: experiments.id,
      name: experiments.name,
      status: experiments.status,
      rangeStart: experiments.rangeStart,
      rangeEnd: experiments.rangeEnd,
      unallocated: experiments.unallocated,
    })
    .from(experiments)
    .where(
      and(
        eq(experiments.tenantId, ctx.actor.tenantId),
        eq(experiments.layerId, layer.id),
        eq(experiments.status, "running"),
      ),
    )
    .orderBy(experiments.rangeStart, experiments.id);

  const variantsByExperiment = new Map<string, ResolvableVariant[]>();
  if (experimentRows.length === 0) {
    return { layer, experiments: [], variantsByExperiment };
  }

  const experimentIds = experimentRows.map((row) => row.id);
  const variantRows = await ctx.db
    .select({
      experimentId: variants.experimentId,
      key: variants.key,
      subStart: variants.subStart,
      subEnd: variants.subEnd,
      payload: variants.payload,
      isControl: variants.isControl,
    })
    .from(variants)
    .where(inArray(variants.experimentId, experimentIds))
    .orderBy(variants.subStart, variants.id);

  for (const variant of variantRows) {
    const list = variantsByExperiment.get(variant.experimentId) ?? [];
    list.push({
      key: variant.key,
      subStart: variant.subStart,
      subEnd: variant.subEnd,
      payload: variant.payload,
      isControl: variant.isControl,
    });
    variantsByExperiment.set(variant.experimentId, list);
  }

  const versionRows = await ctx.db
    .select({
      experimentId: configVersions.experimentId,
      version: sql<number | null>`max(${configVersions.version})`,
    })
    .from(configVersions)
    .where(inArray(configVersions.experimentId, experimentIds))
    .groupBy(configVersions.experimentId);

  const configVersionByExperiment = new Map<string, number>();
  for (const row of versionRows) {
    configVersionByExperiment.set(row.experimentId, row.version ?? 0);
  }

  return {
    layer,
    experiments: experimentRows.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      rangeStart: row.rangeStart,
      rangeEnd: row.rangeEnd,
      unallocated: row.unallocated,
      configVersion: configVersionByExperiment.get(row.id) ?? 0,
    })),
    variantsByExperiment,
  };
}

/** Shape the loaded running config for both the SDK config and export bundle. */
function toConfigExperiments(
  config: RunningLayerConfig,
): AssignmentConfigExperiment[] {
  return config.experiments.map((experiment) => ({
    id: experiment.id,
    name: experiment.name,
    status: experiment.status as ExperimentStatus,
    rangeStart: experiment.rangeStart,
    rangeEnd: experiment.rangeEnd,
    unallocated: experiment.unallocated,
    configVersion: experiment.configVersion,
    variants: config.variantsByExperiment.get(experiment.id) ?? [],
  }));
}

/**
 * Return the layer's resolution config so an SDK can hash and resolve locally
 * after a single fetch. Only running experiments are visible.
 */
export const assignmentConfig = defineAction<
  AssignmentConfigInput,
  AssignmentConfigOutput
>({
  name: "assignment.config",
  description:
    "Get a layer's salt, running experiments, and variant ranges for local assignment resolution.",
  input: assignmentConfigInputSchema,
  permission: assignmentReadPermission,
  trustDefault: "auto",
  audit: { entity: "assignment", mode: "summary" },
  handler: async (ctx, input) => {
    const config = await loadRunningLayerConfig(ctx, input.layer_id);

    return {
      salt: config.layer.salt,
      experiments: toConfigExperiments(config),
    };
  },
});

/**
 * Download a self-contained bucketing config bundle: the layer identity and
 * salt, running experiments with variant ranges, the algorithm constants, and
 * the frozen cross-language test vectors. A team can implement its own splitter
 * from this one file and validate it against all 100 vectors. Read-only and
 * credential-free, so every authenticated role may fetch it.
 */
export const assignmentExport = defineAction<
  AssignmentConfigInput,
  AssignmentExportOutput
>({
  name: "assignment.export",
  description:
    "Export a layer's bucketing config bundle with algorithm constants and 100 frozen test vectors.",
  input: assignmentConfigInputSchema,
  permission: assignmentReadPermission,
  trustDefault: "auto",
  audit: { entity: "assignment", mode: "summary" },
  handler: async (ctx, input) => {
    const config = await loadRunningLayerConfig(ctx, input.layer_id);

    return {
      format: "trafficlab.bucketing-config/v1",
      generated_at: new Date().toISOString(),
      layer: {
        id: config.layer.id,
        name: config.layer.name,
        salt: config.layer.salt,
      },
      algorithm: {
        hash: "sha256",
        separator: ":",
        bucket_count: 10_000,
        spec_version: "v1",
      },
      experiments: toConfigExperiments(config),
      test_vectors: BUCKETING_VECTORS_V1,
    };
  },
});

/**
 * Stateless batch assignment: hash each unit into the layer's bucket space and
 * resolve it to at most one running experiment and variant. Pure read, so the
 * high-frequency audit is a summary row with no input detail.
 */
export const assignmentAssign = defineAction<
  AssignmentAssignInput,
  AssignmentOutput
>({
  name: "assignment.assign",
  description:
    "Resolve a batch of unit ids against a layer's running experiments into variants.",
  input: assignmentAssignInputSchema,
  permission: assignmentReadPermission,
  trustDefault: "auto",
  audit: { entity: "assignment", mode: "summary" },
  handler: async (ctx, input) => {
    const config = await loadRunningLayerConfig(ctx, input.layer_id);

    const assignments = await Promise.all(
      input.unit_ids.map(async (unitId): Promise<Assignment> => {
        const bucket = await bucketFor(unitId, config.layer.id, config.layer.salt);
        const resolved = resolveBucket(
          bucket,
          config.experiments,
          config.variantsByExperiment,
        );
        const variant = resolved.variant;

        return {
          unit_id: unitId,
          bucket,
          experiment_id: resolved.experiment?.id ?? null,
          experiment_name: resolved.experiment?.name ?? null,
          config_version: resolved.experiment?.configVersion ?? null,
          variant_key: variant?.key ?? null,
          payload: variant === null ? null : variant.payload,
          is_control: variant?.isControl ?? null,
        };
      }),
    );

    return { assignments };
  },
});
