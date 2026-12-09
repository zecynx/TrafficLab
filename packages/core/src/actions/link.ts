import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CredentialKeyMissingError,
  decryptCredential,
  encryptCredential,
} from "../security";
import type { Database } from "../db/database";
import { linkConfigs, type LinkType } from "../db/schema";
import {
  ActionError,
  defineAction,
  type ActionContext,
  type Permission,
} from "./types";

/**
 * Link configuration is tenant-wide credential material: only admins may
 * change it or exercise a stored token. Admins and experimenters may read the
 * redacted configuration so they can select a configured sister project.
 */
const linkWritePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin"],
};

const linkReadPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter"],
};

/** Abort an outbound link probe that hangs instead of pinning the request. */
const LINK_TEST_TIMEOUT_MS = 10_000;

const linkTypeSchema = z.enum(["queryjudge", "caseloop"]);

const nameSchema = z.string().trim().min(1).max(64);

const endpointSchema = z.url();

const createInputSchema = z.object({
  type: linkTypeSchema,
  name: nameSchema,
  endpoint: endpointSchema,
  token: z.string().min(1).optional(),
});

const updateInputSchema = z.object({
  id: z.string().min(1),
  name: nameSchema.optional(),
  endpoint: endpointSchema.optional(),
  // `null` (or omission) preserves the stored ciphertext: the one-way door
  // never clears an existing token, it can only be overwritten.
  token: z.string().min(1).nullable().optional(),
});

const idInputSchema = z.object({ id: z.string().min(1) });

export interface LinkView {
  id: string;
  type: LinkType;
  name: string;
  endpoint: string;
  has_token: boolean;
}

export type LinkTestResult =
  | { ok: true; status: number }
  | { ok: false; error: { code: string; message: string } };

/**
 * Credential key access. `resolveLinkToken` is the cross-task decryption
 * entry point; this module never exposes the raw secret to callers.
 */
function credentialKeyOf(ctx: ActionContext): string {
  return ctx.config.credentialKey ?? "";
}

/** `instanceof` can fail across duplicate bundles; fall back to the name. */
function isMissingCredentialKey(error: unknown): boolean {
  return (
    error instanceof CredentialKeyMissingError ||
    (error as { name?: string } | null)?.name === "CredentialKeyMissingError"
  );
}

/**
 * Encrypt a new token. A missing key maps to `503 encryption_not_configured`;
 * malformed key material and other credential failures stay generic 500s and
 * their messages are never echoed to the client.
 */
async function encryptToken(token: string, key: string): Promise<string> {
  try {
    return await encryptCredential(key, token);
  } catch (error) {
    if (isMissingCredentialKey(error)) {
      throw new ActionError(503, "encryption_not_configured");
    }
    throw error;
  }
}

/** Decrypt in memory for one outbound request; the plaintext never leaves it. */
async function decryptToken(ciphertext: string, key: string): Promise<string> {
  try {
    return await decryptCredential(key, ciphertext);
  } catch (error) {
    if (isMissingCredentialKey(error)) {
      throw new ActionError(503, "encryption_not_configured");
    }
    throw error;
  }
}

/**
 * Projection that computes `has_token` in SQL so ciphertext is never even
 * loaded into the action layer for list/get responses.
 */
const linkColumns = {
  id: linkConfigs.id,
  type: linkConfigs.type,
  name: linkConfigs.name,
  endpoint: linkConfigs.endpoint,
  hasToken: sql<number>`(${linkConfigs.tokenCiphertext} IS NOT NULL)`,
};

function toLinkView(row: {
  id: string;
  type: LinkType;
  name: string;
  endpoint: string;
  hasToken: number;
}): LinkView {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    endpoint: row.endpoint,
    has_token: Boolean(row.hasToken),
  };
}

/**
 * Whether a future experiment-link configuration references this link.
 *
 * This task ships before `experiment_links` exists. The guard introspects the
 * table at runtime and stays inert until a migration adds a `link_id` column,
 * so it never queries a table it has not confirmed. `PRAGMA table_info` on a
 * missing table yields zero rows instead of an error.
 */
async function linkIsReferenced(
  db: Database,
  linkId: string,
): Promise<boolean> {
  // The `experiment_links` table may not exist yet; a raw PRAGMA read is the
  // portable way to introspect it through the database port.
  const columns = await db.allSql<{ name: string }>(
    sql`PRAGMA table_info(experiment_links)`,
  );
  if (!columns.some((column) => column.name === "link_id")) {
    return false;
  }

  const row = await db.get<{ count: number }>(
    sql`SELECT COUNT(*) AS count FROM experiment_links WHERE link_id = ${linkId}`,
  );
  return (row?.count ?? 0) > 0;
}

export const createLink = defineAction<
  z.infer<typeof createInputSchema>,
  LinkView
>({
  name: "link.create",
  description:
    "Create a sister-project link (QueryJudge or CaseLoop) and optionally encrypt its API token.",
  input: createInputSchema,
  permission: linkWritePermission,
  trustDefault: "confirm",
  // Endpoint/token are credential material; never persist them in audit detail.
  audit: { entity: "link", entityId: (out) => out.id, mode: "summary" },
  handler: async (ctx, input) => {
    const tokenCiphertext =
      input.token === undefined ? null : await encryptToken(input.token, credentialKeyOf(ctx));
    const id = crypto.randomUUID();

    await ctx.db.insert(linkConfigs).values({
      id,
      tenantId: ctx.actor.tenantId,
      type: input.type,
      name: input.name,
      endpoint: input.endpoint,
      tokenCiphertext,
    });

    return {
      id,
      type: input.type,
      name: input.name,
      endpoint: input.endpoint,
      has_token: tokenCiphertext !== null,
    };
  },
});

export const listLinks = defineAction({
  name: "link.list",
  description:
    "List the tenant's sister-project links with a redacted has_token flag.",
  input: z.object({}),
  permission: linkReadPermission,
  trustDefault: "auto",
  audit: { entity: "link", mode: "summary" },
  handler: async (ctx) => {
    const rows = await ctx.db
      .select(linkColumns)
      .from(linkConfigs)
      .where(eq(linkConfigs.tenantId, ctx.actor.tenantId))
      .orderBy(linkConfigs.createdAt, linkConfigs.id);

    return rows.map(toLinkView);
  },
});

export const getLink = defineAction<{ id: string }, LinkView>({
  name: "link.get",
  description: "Get one sister-project link by id with its token redacted.",
  input: idInputSchema,
  permission: linkReadPermission,
  trustDefault: "auto",
  audit: { entity: "link", entityId: (out) => out.id, mode: "summary" },
  handler: async (ctx, input) => {
    // Tenant-scoped so a cross-tenant id is indistinguishable from unknown.
    const [row] = await ctx.db
      .select(linkColumns)
      .from(linkConfigs)
      .where(
        and(
          eq(linkConfigs.id, input.id),
          eq(linkConfigs.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }
    return toLinkView(row);
  },
});

export const updateLink = defineAction<
  z.infer<typeof updateInputSchema>,
  { ok: true }
>({
  name: "link.update",
  description:
    "Update a link's name/endpoint, or overwrite its token (omitted/null preserves the stored ciphertext).",
  input: updateInputSchema,
  permission: linkWritePermission,
  trustDefault: "confirm",
  audit: { entity: "link", mode: "summary" },
  handler: async (ctx, input) => {
    const [existing] = await ctx.db
      .select({ id: linkConfigs.id })
      .from(linkConfigs)
      .where(
        and(
          eq(linkConfigs.id, input.id),
          eq(linkConfigs.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (existing === undefined) {
      throw new ActionError(404, "not_found");
    }

    const updates: {
      name?: string;
      endpoint?: string;
      tokenCiphertext?: string;
    } = {};
    if (input.name !== undefined) updates.name = input.name;
    if (input.endpoint !== undefined) updates.endpoint = input.endpoint;
    // Only a non-empty string is a new token; null/undefined preserve the
    // existing ciphertext (a stored token cannot be cleared, only replaced).
    if (typeof input.token === "string") {
      updates.tokenCiphertext = await encryptToken(input.token, credentialKeyOf(ctx));
    }

    // An update carrying only a preserving `token: null` (or nothing at all)
    // is a no-op; Drizzle rejects an empty SET clause.
    if (Object.keys(updates).length === 0) {
      return { ok: true };
    }

    const updated = await ctx.db
      .update(linkConfigs)
      .set(updates)
      .where(
        and(
          eq(linkConfigs.id, input.id),
          eq(linkConfigs.tenantId, ctx.actor.tenantId),
        ),
      )
      .returning({ id: linkConfigs.id });

    // A concurrent delete between the read and write still maps to 404.
    if (updated.length === 0) {
      throw new ActionError(404, "not_found");
    }

    return { ok: true };
  },
});

export const deleteLink = defineAction<{ id: string }, { ok: true }>({
  name: "link.delete",
  description:
    "Delete a sister-project link unless an experiment link configuration references it.",
  input: idInputSchema,
  permission: linkWritePermission,
  trustDefault: "confirm",
  audit: { entity: "link", mode: "summary" },
  handler: async (ctx, input) => {
    const [existing] = await ctx.db
      .select({ id: linkConfigs.id })
      .from(linkConfigs)
      .where(
        and(
          eq(linkConfigs.id, input.id),
          eq(linkConfigs.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (existing === undefined) {
      throw new ActionError(404, "not_found");
    }

    if (await linkIsReferenced(ctx.db, input.id)) {
      throw new ActionError(409, "link_in_use");
    }

    const deleted = await ctx.db
      .delete(linkConfigs)
      .where(
        and(
          eq(linkConfigs.id, input.id),
          eq(linkConfigs.tenantId, ctx.actor.tenantId),
        ),
      )
      .returning({ id: linkConfigs.id });

    if (deleted.length === 0) {
      throw new ActionError(404, "not_found");
    }

    return { ok: true };
  },
});

export const testLink = defineAction<{ id: string }, LinkTestResult>({
  name: "link.test",
  description:
    "Probe a link's endpoint with its stored token (GET /api/auth/me) and classify the result.",
  input: idInputSchema,
  // Uses the stored credential, so it is as privileged as a credential write.
  permission: linkWritePermission,
  trustDefault: "auto",
  audit: { entity: "link", mode: "summary" },
  handler: async (ctx, input) => {
    const [link] = await ctx.db
      .select({
        endpoint: linkConfigs.endpoint,
        tokenCiphertext: linkConfigs.tokenCiphertext,
      })
      .from(linkConfigs)
      .where(
        and(
          eq(linkConfigs.id, input.id),
          eq(linkConfigs.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (link === undefined) {
      throw new ActionError(404, "not_found");
    }

    if (link.tokenCiphertext === null) {
      return {
        ok: false,
        error: { code: "no_token", message: "No token is configured for this link" },
      };
    }

    // Missing key → 503; other decryption failures stay generic 500s and their
    // messages are never surfaced (they cannot contain the plaintext).
    const token = await decryptToken(link.tokenCiphertext, credentialKeyOf(ctx));
    const url = `${link.endpoint.replace(/\/+$/, "")}/api/auth/me`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), LINK_TEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal,
      });

      if (response.status === 401) {
        return {
          ok: false,
          error: {
            code: "unauthorized",
            message: "The link endpoint rejected the token (401)",
          },
        };
      }

      if (!response.ok) {
        return {
          ok: false,
          error: {
            code: "http_error",
            message: `The link endpoint returned HTTP ${response.status}`,
          },
        };
      }

      return { ok: true, status: response.status };
    } catch {
      // The thrown error may embed the request URL or credential; never echo it.
      return {
        ok: false,
        error: {
          code: "network_error",
          message: "The link endpoint could not be reached",
        },
      };
    } finally {
      clearTimeout(timeout);
    }
  },
});

/**
 * Internal interface for Tasks 3+: resolve a link's token in memory for one
 * outbound request. Returns `null` when the link has no token; throws
 * `CredentialKeyMissingError` when the key is absent.
 *
 * `credentialKey` comes from `CoreConfig` (the action layer reads it from
 * `ctx.config`), so this module no longer reaches into the host runtime. The
 * lookup is unscoped by default for compatibility, so callers that pass only a
 * link id must authorize the link/tenant themselves. New callers should pass
 * `tenantId` so a cross-tenant id resolves to `null` instead of another
 * tenant's plaintext. Plaintext must never be persisted or logged.
 */
export async function resolveLinkToken(
  db: Database,
  linkId: string,
  credentialKey: string,
  tenantId?: string,
): Promise<string | null> {
  const scope =
    tenantId === undefined
      ? eq(linkConfigs.id, linkId)
      : and(eq(linkConfigs.id, linkId), eq(linkConfigs.tenantId, tenantId));
  const [row] = await db
    .select({ tokenCiphertext: linkConfigs.tokenCiphertext })
    .from(linkConfigs)
    .where(scope)
    .limit(1);

  if (row === undefined || row.tokenCiphertext === null) {
    return null;
  }

  return decryptCredential(credentialKey, row.tokenCiphertext);
}
