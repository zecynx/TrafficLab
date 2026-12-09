import { Hono } from "hono";
import { coreConfigFromEnv } from "../adapters/core-config";
import { writeAuditLog } from "../audit/log";
import { createDb } from "../db/client";
import { isDemoGuarded } from "../demo/gate";
import { buildTar } from "../export/tar";
import {
  buildTenantExport,
  exportLimits,
  TenantExportTooLargeError,
  type TenantExport,
} from "../export/tenant-export";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";

const EXPORT_FILENAME = "trafficlab-export.tar.gz";

async function gzip(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const body = new Response(data).body;
  if (body === null) throw new Error("export body is empty");
  const stream = body.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Whole-tenant snapshot for backup and portability. The archive is built in
 * memory and capped before gzip; credential material never enters it. Demo
 * visitors are refused through the shared demo guard, matching every other
 * destructive/credential-adjacent surface.
 */
export const tenantRoutes = new Hono<AppEnv>();

tenantRoutes.get(
  "/export",
  requireAuth,
  requireRole("tenant_admin"),
  async (c) => {
    const actor = c.get("actor");
    if (actor === undefined) return c.json({ error: "unauthorized" }, 401);

    if (
      await isDemoGuarded(
        coreConfigFromEnv(c.env),
        createDb(c.env),
        actor,
        "tenant.export",
      )
    ) {
      return c.json({ error: "demo_guarded" }, 403);
    }

    const db = createDb(c.env);
    let built: TenantExport;
    try {
      built = await buildTenantExport(db, actor.tenantId);
    } catch (error) {
      if (error instanceof TenantExportTooLargeError) {
        return c.json({ error: "export_too_large" }, 413);
      }
      throw error;
    }
    const { files, counts } = built;
    const tar = buildTar(files);

    // The cap is measured on the uncompressed tar so a compressible-but-huge
    // graph cannot slip past by gzipping down.
    if (tar.byteLength > exportLimits.maxBytes) {
      return c.json({ error: "export_too_large" }, 413);
    }

    const archive = await gzip(tar);

    // Written after the archive is built on purpose: the export should not
    // contain the audit row for itself. A failed audit write must not discard
    // an otherwise valid archive, matching the command layer's policy.
    try {
      await writeAuditLog(db, {
        tenantId: actor.tenantId,
        userId: actor.userId,
        action: "tenant.export",
        entity: "tenant",
        entityId: actor.tenantId,
        detail: counts,
      });
    } catch (error) {
      console.error("Failed to write tenant.export audit log", error);
    }

    return c.body(archive, 200, {
      "content-type": "application/gzip",
      "content-disposition": `attachment; filename="${EXPORT_FILENAME}"`,
      "content-length": String(archive.byteLength),
      "cache-control": "no-store",
    });
  },
);
