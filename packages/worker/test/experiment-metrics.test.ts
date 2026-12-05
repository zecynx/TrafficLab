/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
import { createDb } from "../src/db/client";
import {
  auditLogs,
  configVersions,
  eventDedup,
  eventWebhooks,
  experimentMetrics,
  experiments,
  layers,
  memberships,
  metricDefinitions,
  rollups,
  setupState,
  tenants,
  users,
  variants,
} from "../src/db/schema";
import type { Env } from "../src/env";
import { SESSION_COOKIE } from "../src/middleware/auth";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";

interface MetricBody {
  id: string;
  name: string;
  aggregation: "rate" | "count" | "mean";
  direction: "higher_better" | "lower_better";
  isGuardrail: boolean;
}

interface ExperimentMetricsBody {
  metrics: Array<{
    metric_id: string;
    name: string;
    aggregation: "rate" | "count" | "mean";
    direction: "higher_better" | "lower_better";
    is_guardrail: boolean;
    is_primary: boolean;
  }>;
}

function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** The `tl_session=<token>` cookie pair from a response. */
function sessionCookieOf(res: Response): string {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const values = headers.getSetCookie?.() ?? [];
  const cookie = values.find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  if (cookie === undefined) {
    throw new Error("response has no session cookie");
  }
  return cookie.split(";")[0];
}

async function register(email = "a@example.com"): Promise<string> {
  const res = await postJson("/api/auth/register", {
    name: "A",
    email,
    password,
  });
  expect(res.status).toBe(200);
  return sessionCookieOf(res);
}

async function makeLayer(cookie: string, name = "checkout"): Promise<string> {
  const res = await postJson("/api/actions/layer.create", { name }, { cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function createMetricBody(
  cookie: string,
  body: Record<string, unknown>,
): Promise<MetricBody> {
  const res = await postJson("/api/actions/metric.create", body, { cookie });
  expect(res.status).toBe(200);
  return (await res.json()) as MetricBody;
}

function createMetric(
  cookie: string,
  name: string,
  overrides: Record<string, unknown> = {},
): Promise<MetricBody> {
  return createMetricBody(cookie, {
    name,
    event_name: "purchase",
    aggregation: "rate",
    direction: "higher_better",
    ...overrides,
  });
}

function attach(
  cookie: string,
  experimentId: string,
  metricId: string,
  isPrimary?: boolean,
): Promise<Response> {
  return postJson(
    "/api/actions/metric.attach",
    {
      experiment_id: experimentId,
      metric_id: metricId,
      ...(isPrimary === undefined ? {} : { is_primary: isPrimary }),
    },
    { cookie },
  );
}

function detach(
  cookie: string,
  experimentId: string,
  metricId: string,
): Promise<Response> {
  return postJson(
    "/api/actions/metric.detach",
    { experiment_id: experimentId, metric_id: metricId },
    { cookie },
  );
}

function getExperiment(cookie: string, id: string): Promise<Response> {
  return postJson("/api/actions/experiment.get", { id }, { cookie });
}

async function tenantAndUser(): Promise<{ tenantId: string; userId: string }> {
  const [tenant] = await db.select({ id: tenants.id }).from(tenants);
  const [user] = await db.select({ id: users.id }).from(users);
  if (tenant === undefined || user === undefined) {
    throw new Error("register must create a tenant and user");
  }
  return { tenantId: tenant.id, userId: user.id };
}

/** Insert an experiment directly (the metric actions do not create them). */
async function seedExperiment(
  tenantId: string,
  userId: string,
  layerId: string,
  id = "exp-1",
  name = "Checkout",
): Promise<string> {
  await db.insert(experiments).values({
    id,
    tenantId,
    layerId,
    name,
    status: "running",
    rangeStart: 0,
    rangeEnd: 1000,
    createdBy: userId,
  });
  return id;
}

interface TenantContext {
  tenantId: string;
  userId: string;
  cookie: string;
}

async function createTenantContext(email: string): Promise<TenantContext> {
  const userId = crypto.randomUUID();
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: `Tenant ${email}` });
  await db.insert(users).values({
    id: userId,
    email,
    name: email,
    passwordHash: "unused",
    status: "active",
  });
  await db.insert(memberships).values({
    id: crypto.randomUUID(),
    userId,
    tenantId,
    role: "tenant_admin",
  });
  const session = await createSession(testEnv.SESSIONS, { userId, tenantId });
  return { tenantId, userId, cookie: `${SESSION_COOKIE}=${session}` };
}

/** Primary-link rows for an experiment, for the exactly-one invariant. */
async function primaryLinks(experimentId: string) {
  return db
    .select()
    .from(experimentMetrics)
    .where(
      and(
        eq(experimentMetrics.experimentId, experimentId),
        eq(experimentMetrics.isPrimary, true),
      ),
    );
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(rollups);
  await db.delete(experimentMetrics);
  await db.delete(metricDefinitions);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(eventDedup);
  await db.delete(eventWebhooks);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("metric.attach / metric.detach", () => {
  it("forces the first attachment to primary, then swaps primary atomically", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const experimentId = await seedExperiment(tenantId, userId, layerId);
    const first = await createMetric(cookie, "purchase rate");
    const second = await createMetric(cookie, "revenue");

    // No is_primary: the first attachment is forced to primary.
    const firstAttach = await attach(cookie, experimentId, first.id);
    expect(firstAttach.status).toBe(200);
    expect(await firstAttach.json()).toEqual({ ok: true });

    let links = await db
      .select()
      .from(experimentMetrics)
      .where(eq(experimentMetrics.experimentId, experimentId));
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ metricId: first.id, isPrimary: true });

    // An explicit primary attachment demotes the old primary in one batch.
    const secondAttach = await attach(cookie, experimentId, second.id, true);
    expect(secondAttach.status).toBe(200);
    expect(await secondAttach.json()).toEqual({ ok: true });

    links = await db
      .select()
      .from(experimentMetrics)
      .where(eq(experimentMetrics.experimentId, experimentId));
    expect(links).toHaveLength(2);
    expect(links.find((link) => link.metricId === first.id)).toMatchObject({
      isPrimary: false,
    });
    expect(links.find((link) => link.metricId === second.id)).toMatchObject({
      isPrimary: true,
    });
    expect(await primaryLinks(experimentId)).toHaveLength(1);
  });

  it("rejects a duplicate attachment with 409 already_attached", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const experimentId = await seedExperiment(tenantId, userId, layerId);
    const metric = await createMetric(cookie, "purchase rate");

    expect((await attach(cookie, experimentId, metric.id)).status).toBe(200);

    const duplicate = await attach(cookie, experimentId, metric.id);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ error: "already_attached" });

    const links = await db
      .select()
      .from(experimentMetrics)
      .where(eq(experimentMetrics.experimentId, experimentId));
    expect(links).toHaveLength(1);
  });

  it("promotes an existing secondary link atomically when is_primary is true", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const experimentId = await seedExperiment(tenantId, userId, layerId);
    const oldPrimary = await createMetric(cookie, "purchase rate");
    const secondary = await createMetric(cookie, "revenue");

    await attach(cookie, experimentId, oldPrimary.id);
    await attach(cookie, experimentId, secondary.id, false);

    const promoted = await attach(cookie, experimentId, secondary.id, true);
    expect(promoted.status).toBe(200);
    expect(await promoted.json()).toEqual({ ok: true });

    const links = await db
      .select()
      .from(experimentMetrics)
      .where(eq(experimentMetrics.experimentId, experimentId));
    expect(links).toHaveLength(2);
    expect(links.find((link) => link.metricId === oldPrimary.id)).toMatchObject({
      isPrimary: false,
    });
    expect(links.find((link) => link.metricId === secondary.id)).toMatchObject({
      isPrimary: true,
    });
    expect(await primaryLinks(experimentId)).toHaveLength(1);

    // Promoting the link that is already primary is an idempotent success.
    const again = await attach(cookie, experimentId, secondary.id, true);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true });
    expect(await primaryLinks(experimentId)).toHaveLength(1);
  });

  it("blocks detaching the primary, keeps exactly one primary after a secondary detach", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const experimentId = await seedExperiment(tenantId, userId, layerId);
    const primary = await createMetric(cookie, "purchase rate");
    const secondary = await createMetric(cookie, "revenue");
    const replacement = await createMetric(cookie, "signup rate");

    await attach(cookie, experimentId, primary.id);
    await attach(cookie, experimentId, secondary.id, false);

    const blocked = await detach(cookie, experimentId, primary.id);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({ error: "primary_detach_blocked" });

    const detached = await detach(cookie, experimentId, secondary.id);
    expect(detached.status).toBe(200);
    expect(await detached.json()).toEqual({ ok: true });

    // The surviving primary is untouched; the partial unique index never sees
    // two primaries and the experiment still has exactly one.
    let primaries = await primaryLinks(experimentId);
    expect(primaries).toHaveLength(1);
    expect(primaries[0]).toMatchObject({ metricId: primary.id });

    // A later primary attach swaps cleanly after the detach.
    expect(
      (await attach(cookie, experimentId, replacement.id, true)).status,
    ).toBe(200);
    primaries = await primaryLinks(experimentId);
    expect(primaries).toHaveLength(1);
    expect(primaries[0]).toMatchObject({ metricId: replacement.id });

    // The old primary is now a secondary link and may be detached.
    expect((await detach(cookie, experimentId, primary.id)).status).toBe(200);
    primaries = await primaryLinks(experimentId);
    expect(primaries).toHaveLength(1);
    expect(primaries[0]).toMatchObject({ metricId: replacement.id });
  });

  it("returns 404 for a metric or experiment from another tenant", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const ownExperiment = await seedExperiment(
      tenantId,
      userId,
      layerId,
      "exp-a",
    );
    const ownMetric = await createMetric(cookie, "own metric");

    const other = await createTenantContext("b@example.com");
    const otherLayerId = await makeLayer(other.cookie, "other");
    const otherExperiment = await seedExperiment(
      other.tenantId,
      other.userId,
      otherLayerId,
      "exp-b",
    );
    const otherMetric = await createMetric(other.cookie, "other metric");

    // Other tenant's metric onto this tenant's experiment.
    const crossMetric = await attach(
      cookie,
      ownExperiment,
      otherMetric.id,
    );
    expect(crossMetric.status).toBe(404);
    expect(await crossMetric.json()).toEqual({ error: "not_found" });

    // This tenant's metric onto the other tenant's experiment.
    const crossExperiment = await attach(
      other.cookie,
      ownExperiment,
      ownMetric.id,
    );
    expect(crossExperiment.status).toBe(404);
    expect(await crossExperiment.json()).toEqual({ error: "not_found" });

    const crossDetach = await detach(other.cookie, ownExperiment, ownMetric.id);
    expect(crossDetach.status).toBe(404);
    expect(await crossDetach.json()).toEqual({ error: "not_found" });

    // Nothing leaked across tenants.
    expect(
      await db
        .select()
        .from(experimentMetrics)
        .where(eq(experimentMetrics.experimentId, ownExperiment)),
    ).toHaveLength(0);
  });

  it("lets experimenters attach/detach but forbids viewers", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const experimentId = await seedExperiment(tenantId, userId, layerId);
    const metric = await createMetric(cookie, "purchase rate");
    const secondary = await createMetric(cookie, "revenue");

    async function roleCookie(role: "viewer" | "experimenter", email: string) {
      const roleUserId = crypto.randomUUID();
      await db.insert(users).values({
        id: roleUserId,
        email,
        name: email,
        passwordHash: "unused",
        status: "active",
      });
      await db.insert(memberships).values({
        id: crypto.randomUUID(),
        userId: roleUserId,
        tenantId,
        role,
      });
      const session = await createSession(testEnv.SESSIONS, {
        userId: roleUserId,
        tenantId,
      });
      return `${SESSION_COOKIE}=${session}`;
    }

    const viewerCookie = await roleCookie("viewer", "viewer@example.com");
    const forbiddenAttach = await attach(viewerCookie, experimentId, metric.id);
    expect(forbiddenAttach.status).toBe(403);
    expect(await forbiddenAttach.json()).toEqual({ error: "forbidden" });

    const experimenterCookie = await roleCookie(
      "experimenter",
      "experimenter@example.com",
    );
    const allowedAttach = await attach(experimenterCookie, experimentId, metric.id);
    expect(allowedAttach.status).toBe(200);

    const allowedSecondAttach = await attach(
      experimenterCookie,
      experimentId,
      secondary.id,
      false,
    );
    expect(allowedSecondAttach.status).toBe(200);
    const allowedDetach = await detach(
      experimenterCookie,
      experimentId,
      secondary.id,
    );
    expect(allowedDetach.status).toBe(200);
  });
});

describe("experiment.get metrics block", () => {
  it("returns the pinned snake_case metric fields for the report page", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const experimentId = await seedExperiment(tenantId, userId, layerId);
    const primary = await createMetric(cookie, "purchase rate", {
      aggregation: "rate",
      direction: "higher_better",
      is_guardrail: false,
    });
    const guardrail = await createMetric(cookie, "error rate", {
      aggregation: "count",
      direction: "lower_better",
      is_guardrail: true,
    });

    // No metrics attached yet: the block is present and empty.
    const empty = (await (
      await getExperiment(cookie, experimentId)
    ).json()) as ExperimentMetricsBody;
    expect(empty.metrics).toEqual([]);

    await attach(cookie, experimentId, primary.id);
    await attach(cookie, experimentId, guardrail.id, false);

    const res = await getExperiment(cookie, experimentId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ExperimentMetricsBody;
    expect(body.metrics).toHaveLength(2);

    const primaryEntry = body.metrics.find(
      (metric) => metric.metric_id === primary.id,
    );
    expect(primaryEntry).toEqual({
      metric_id: primary.id,
      name: "purchase rate",
      aggregation: "rate",
      direction: "higher_better",
      is_guardrail: false,
      is_primary: true,
    });

    const guardrailEntry = body.metrics.find(
      (metric) => metric.metric_id === guardrail.id,
    );
    expect(guardrailEntry).toEqual({
      metric_id: guardrail.id,
      name: "error rate",
      aggregation: "count",
      direction: "lower_better",
      is_guardrail: true,
      is_primary: false,
    });
  });
});
