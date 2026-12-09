/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
import { createDb } from "../src/db/client";
import {
  auditLogs,
  configVersions,
  dimensionSets,
  eventDedup,
  eventWebhooks,
  experimentMetrics,
  experiments,
  layers,
  memberships,
  metricDefinitions,
  rollupFacts,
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
  eventName: string;
  aggregation: "rate" | "count" | "mean";
  denominatorEvent: string | null;
  valuePath: string | null;
  direction: "higher_better" | "lower_better";
  isGuardrail: boolean;
  createdAt: string;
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

function createMetric(
  cookie: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return postJson("/api/actions/metric.create", body, { cookie });
}

async function createMetricBody(
  cookie: string,
  body: Record<string, unknown>,
): Promise<MetricBody> {
  const res = await createMetric(cookie, body);
  expect(res.status).toBe(200);
  return (await res.json()) as MetricBody;
}

async function makeLayer(cookie: string, name = "checkout"): Promise<string> {
  const res = await postJson("/api/actions/layer.create", { name }, { cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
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

/** A second tenant with its own admin session. */
async function secondTenantCookie(): Promise<string> {
  const userId = crypto.randomUUID();
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "Tenant B" });
  await db.insert(users).values({
    id: userId,
    email: "b@example.com",
    name: "B",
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
  return `${SESSION_COOKIE}=${session}`;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(rollups);
  await db.delete(rollupFacts);
  await db.delete(dimensionSets);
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

describe("metric actions via HTTP bridge", () => {
  it("creates rate, count, and mean metrics with aggregation-specific defaults", async () => {
    const cookie = await register();

    const rate = await createMetricBody(cookie, {
      name: "purchase rate",
      event_name: "purchase",
      aggregation: "rate",
      direction: "higher_better",
    });
    expect(rate).toMatchObject({
      name: "purchase rate",
      eventName: "purchase",
      aggregation: "rate",
      denominatorEvent: null,
      valuePath: null,
      direction: "higher_better",
      isGuardrail: false,
    });
    expect(rate.id).toEqual(expect.any(String));
    expect(rate.createdAt).toEqual(expect.any(String));

    const count = await createMetricBody(cookie, {
      name: "clicks",
      event_name: "click",
      aggregation: "count",
      direction: "higher_better",
    });
    expect(count).toMatchObject({
      aggregation: "count",
      denominatorEvent: null,
      valuePath: null,
    });

    const mean = await createMetricBody(cookie, {
      name: "revenue",
      event_name: "purchase",
      aggregation: "mean",
      value_path: "props.amount",
      direction: "lower_better",
      is_guardrail: true,
    });
    expect(mean).toMatchObject({
      aggregation: "mean",
      denominatorEvent: null,
      valuePath: "props.amount",
      direction: "lower_better",
      isGuardrail: true,
    });

    // A mean metric without value_path defaults to props.value (stored null).
    const defaultMean = await createMetricBody(cookie, {
      name: "latency",
      event_name: "request",
      aggregation: "mean",
      direction: "lower_better",
    });
    expect(defaultMean.valuePath).toBeNull();

    // A rate metric may name an explicit denominator event.
    const explicitRate = await createMetricBody(cookie, {
      name: "add-to-cart rate",
      event_name: "add_to_cart",
      aggregation: "rate",
      denominator_event: "view_item",
      direction: "higher_better",
    });
    expect(explicitRate.denominatorEvent).toBe("view_item");
  });

  it("duplicate name in the same tenant → 409 metric_name_taken", async () => {
    const cookie = await register();
    await createMetricBody(cookie, {
      name: "purchase rate",
      event_name: "purchase",
      aggregation: "rate",
      direction: "higher_better",
    });

    const duplicate = await createMetric(cookie, {
      name: "purchase rate",
      event_name: "other",
      aggregation: "count",
      direction: "higher_better",
    });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ error: "metric_name_taken" });
  });

  it("list exposes attachedCount and get exposes attached experiments", async () => {
    const cookie = await register();
    const metric = await createMetricBody(cookie, {
      name: "purchase rate",
      event_name: "purchase",
      aggregation: "rate",
      direction: "higher_better",
    });

    const listBefore = (await (
      await postJson("/api/actions/metric.list", {}, { cookie })
    ).json()) as Array<Record<string, unknown>>;
    expect(listBefore).toHaveLength(1);
    expect(listBefore[0]).toMatchObject({
      id: metric.id,
      name: "purchase rate",
      attachedCount: 0,
    });

    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const experimentId = await seedExperiment(tenantId, userId, layerId);
    await db.insert(experimentMetrics).values({
      id: crypto.randomUUID(),
      experimentId,
      metricId: metric.id,
      isPrimary: true,
    });

    const listAfter = (await (
      await postJson("/api/actions/metric.list", {}, { cookie })
    ).json()) as Array<Record<string, unknown>>;
    expect(listAfter[0]).toMatchObject({ id: metric.id, attachedCount: 1 });

    const got = await postJson(
      "/api/actions/metric.get",
      { id: metric.id },
      { cookie },
    );
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({
      id: metric.id,
      name: "purchase rate",
      eventName: "purchase",
      aggregation: "rate",
      experiments: [
        {
          id: experimentId,
          name: "Checkout",
          status: "running",
          isPrimary: true,
        },
      ],
    });
  });

  it("update changes name/direction/is_guardrail but rejects event mapping fields", async () => {
    const cookie = await register();
    const metric = await createMetricBody(cookie, {
      name: "purchase rate",
      event_name: "purchase",
      aggregation: "rate",
      denominator_event: "exposure",
      value_path: "props.amount",
      direction: "higher_better",
      is_guardrail: false,
    });

    const updated = await postJson(
      "/api/actions/metric.update",
      {
        id: metric.id,
        name: "purchase conversion",
        direction: "lower_better",
        is_guardrail: true,
      },
      { cookie },
    );
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({ ok: true });

    const after = (await (
      await postJson("/api/actions/metric.get", { id: metric.id }, { cookie })
    ).json()) as MetricBody;
    expect(after).toMatchObject({
      name: "purchase conversion",
      direction: "lower_better",
      isGuardrail: true,
      // Event mapping is immutable.
      eventName: "purchase",
      aggregation: "rate",
      denominatorEvent: "exposure",
      valuePath: "props.amount",
    });

    for (const forbidden of [
      { event_name: "other" },
      { aggregation: "count" },
      { denominator_event: "other" },
      { value_path: "props.other" },
    ]) {
      const res = await postJson(
        "/api/actions/metric.update",
        { id: metric.id, ...forbidden },
        { cookie },
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        "invalid_params",
      );
    }

    const unchanged = (await (
      await postJson("/api/actions/metric.get", { id: metric.id }, { cookie })
    ).json()) as MetricBody;
    expect(unchanged).toMatchObject({
      eventName: "purchase",
      aggregation: "rate",
      denominatorEvent: "exposure",
      valuePath: "props.amount",
    });
  });

  it("update name to an existing metric name → 409 metric_name_taken", async () => {
    const cookie = await register();
    await createMetricBody(cookie, {
      name: "first",
      event_name: "purchase",
      aggregation: "count",
      direction: "higher_better",
    });
    const second = await createMetricBody(cookie, {
      name: "second",
      event_name: "purchase",
      aggregation: "count",
      direction: "higher_better",
    });

    const res = await postJson(
      "/api/actions/metric.update",
      { id: second.id, name: "first" },
      { cookie },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "metric_name_taken" });
  });

  it("delete referenced metric → 409 metric_in_use; unreferenced → 200", async () => {
    const cookie = await register();
    const referenced = await createMetricBody(cookie, {
      name: "referenced",
      event_name: "purchase",
      aggregation: "count",
      direction: "higher_better",
    });
    const unused = await createMetricBody(cookie, {
      name: "unused",
      event_name: "purchase",
      aggregation: "count",
      direction: "higher_better",
    });

    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const experimentId = await seedExperiment(tenantId, userId, layerId);
    await db.insert(experimentMetrics).values({
      id: crypto.randomUUID(),
      experimentId,
      metricId: referenced.id,
      isPrimary: true,
    });

    const blocked = await postJson(
      "/api/actions/metric.delete",
      { id: referenced.id },
      { cookie },
    );
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({ error: "metric_in_use" });

    const deleted = await postJson(
      "/api/actions/metric.delete",
      { id: unused.id },
      { cookie },
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });

    expect(
      await postJson("/api/actions/metric.get", { id: unused.id }, { cookie }),
    ).toMatchObject({ status: 404 });
    expect(
      await postJson(
        "/api/actions/metric.get",
        { id: referenced.id },
        { cookie },
      ),
    ).toMatchObject({ status: 200 });
  });

  it("keeps a metric referenced only by a rollup fact → 409 metric_in_use", async () => {
    const cookie = await register();
    const factOnly = await createMetricBody(cookie, {
      name: "fact only",
      event_name: "purchase",
      aggregation: "rate",
      direction: "higher_better",
    });

    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const experimentId = await seedExperiment(tenantId, userId, layerId);

    // The metric is referenced by a dimensional fact only: no experiment link
    // and no report-of-record rollup. The delete guard must still see it.
    await db.insert(dimensionSets).values({
      id: "__all__",
      dimensionsJson: "{}",
      device: "__all__",
      market: "__all__",
      categoryL1: "__all__",
      intentType: "__all__",
    });
    await db.insert(rollupFacts).values({
      id: "fact-only",
      experimentId,
      variantKey: "control",
      metricId: factOnly.id,
      day: "2024-01-01",
      source: "ingest",
      dimensionSetId: "__all__",
      numerator: 1,
      denominator: 10,
      eventCount: 10,
      exposureCount: 10,
      triggeredCount: 0,
    });

    const blocked = await postJson(
      "/api/actions/metric.delete",
      { id: factOnly.id },
      { cookie },
    );
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({ error: "metric_in_use" });

    expect(
      await postJson("/api/actions/metric.get", { id: factOnly.id }, { cookie }),
    ).toMatchObject({ status: 200 });
  });

  it("get/update/delete with a cross-tenant id → 404", async () => {
    const cookie = await register();
    const metric = await createMetricBody(cookie, {
      name: "purchase rate",
      event_name: "purchase",
      aggregation: "rate",
      direction: "higher_better",
    });

    const otherCookie = await secondTenantCookie();

    const got = await postJson(
      "/api/actions/metric.get",
      { id: metric.id },
      { cookie: otherCookie },
    );
    expect(got.status).toBe(404);
    expect(await got.json()).toEqual({ error: "not_found" });

    const updated = await postJson(
      "/api/actions/metric.update",
      { id: metric.id, name: "hijacked" },
      { cookie: otherCookie },
    );
    expect(updated.status).toBe(404);
    expect(await updated.json()).toEqual({ error: "not_found" });

    const deleted = await postJson(
      "/api/actions/metric.delete",
      { id: metric.id },
      { cookie: otherCookie },
    );
    expect(deleted.status).toBe(404);
    expect(await deleted.json()).toEqual({ error: "not_found" });

    expect(
      await (
        await postJson("/api/actions/metric.list", {}, { cookie: otherCookie })
      ).json(),
    ).toEqual([]);
  });

  it("viewers may read but not write; experimenters may write", async () => {
    const cookie = await register();
    const { tenantId } = await tenantAndUser();

    const viewerId = crypto.randomUUID();
    await db.insert(users).values({
      id: viewerId,
      email: "viewer@example.com",
      name: "Viewer",
      passwordHash: "unused",
      status: "active",
    });
    await db.insert(memberships).values({
      id: crypto.randomUUID(),
      userId: viewerId,
      tenantId,
      role: "viewer",
    });
    const viewerSession = await createSession(testEnv.SESSIONS, {
      userId: viewerId,
      tenantId,
    });
    const viewerCookie = `${SESSION_COOKIE}=${viewerSession}`;

    expect(
      (await postJson("/api/actions/metric.list", {}, { cookie: viewerCookie }))
        .status,
    ).toBe(200);
    const forbidden = await createMetric(viewerCookie, {
      name: "viewer-metric",
      event_name: "purchase",
      aggregation: "count",
      direction: "higher_better",
    });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "forbidden" });

    const experimenterId = crypto.randomUUID();
    await db.insert(users).values({
      id: experimenterId,
      email: "experimenter@example.com",
      name: "Experimenter",
      passwordHash: "unused",
      status: "active",
    });
    await db.insert(memberships).values({
      id: crypto.randomUUID(),
      userId: experimenterId,
      tenantId,
      role: "experimenter",
    });
    const experimenterSession = await createSession(testEnv.SESSIONS, {
      userId: experimenterId,
      tenantId,
    });
    const experimenterCookie = `${SESSION_COOKIE}=${experimenterSession}`;

    expect(
      (
        await createMetric(experimenterCookie, {
          name: "experimenter-metric",
          event_name: "purchase",
          aggregation: "count",
          direction: "higher_better",
        })
      ).status,
    ).toBe(200);
  });
});
