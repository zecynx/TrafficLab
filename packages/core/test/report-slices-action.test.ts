import { describe, expect, it } from "vitest";
import { dispatchAction, listActions, type Actor } from "../src/actions";
import type {
  CoreConfig,
  EventIngestMessage,
  JobQueue,
  PasswordHasher,
  SessionStore,
} from "../src/ports";
import type { ReportPayload } from "../src/reports/compute";
import type { SliceReport } from "../src/reports/slices";
import { openTestDb } from "./support/sqlite";
import { seedSliceFixture } from "./support/slice-fixture";

/** In-memory stand-ins: report reads should never touch them. */
const sessions: SessionStore = {
  async get() {
    return null;
  },
  async put() {},
  async delete() {},
};

const eventsQueue: JobQueue<EventIngestMessage> = {
  async send() {},
  async sendBatch() {},
};

const passwords: PasswordHasher = {
  async hash() {
    return "";
  },
  async verify() {
    return false;
  },
};

const config: CoreConfig = {
  demoMode: false,
  secureCookies: false,
};

function viewer(tenantId: string): Actor {
  return {
    type: "user",
    userId: "u-viewer",
    tenantId,
    role: "viewer",
    authMethod: "session",
  };
}

describe("report.slices", () => {
  it("is registered in the shared action catalog as a member-readable read", () => {
    const def = listActions().find((action) => action.name === "report.slices");

    expect(def).toBeDefined();
    expect(def?.permission).toEqual({
      kind: "role",
      roles: ["tenant_admin", "experimenter", "viewer"],
    });
    expect(def?.trustDefault).toBe("auto");
  });

  it("is readable by a viewer, tenant-scoped, with zod defaults applied", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedSliceFixture(db);
      const base = { db, sessions, eventsQueue, passwords, config };

      // `include_unknown` and `limit` are omitted: the defaults must still
      // return every fixture value (mobile, tablet, __unknown__).
      const result = (await dispatchAction(
        base,
        viewer(fixture.tenantId),
        "report.slices",
        {
          experiment_id: fixture.experimentId,
          dimension: "device",
        },
      )) as SliceReport;

      expect(result.experiment_id).toBe(fixture.experimentId);
      expect(result.dimension).toBe("device");
      expect(result.values.map((value) => value.value)).toContain("mobile");
      expect(result.values.map((value) => value.value)).toContain("__unknown__");
      expect(result.values.length).toBeGreaterThan(2);

      await expect(
        dispatchAction(base, viewer("other-tenant"), "report.slices", {
          experiment_id: fixture.experimentId,
          dimension: "device",
        }),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
    } finally {
      close();
    }
  });

  it("rejects an unknown dimension as invalid_params", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedSliceFixture(db);
      const base = { db, sessions, eventsQueue, passwords, config };

      await expect(
        dispatchAction(base, viewer(fixture.tenantId), "report.slices", {
          experiment_id: fixture.experimentId,
          dimension: "query",
        }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    } finally {
      close();
    }
  });

  it("leaves report.get unchanged on the same fixture", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedSliceFixture(db);
      const base = { db, sessions, eventsQueue, passwords, config };

      const report = (await dispatchAction(
        base,
        viewer(fixture.tenantId),
        "report.get",
        { experiment_id: fixture.experimentId },
      )) as ReportPayload;

      // Pin the stable report shape that the slice work must not disturb.
      expect(report.experiment_id).toBe(fixture.experimentId);
      expect(report.primary_metric_id).toBe(fixture.metricId);
      expect(report.variants).toHaveLength(2);
      expect(report.variants.map((variant) => variant.key).sort()).toEqual([
        "control",
        "treatment",
      ]);
    } finally {
      close();
    }
  });
});
