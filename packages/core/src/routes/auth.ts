import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { ActionError } from "../actions/types";
import { createSession, destroySession } from "../auth/session";
import type { Database } from "../db/database";
import { memberships, setupState, tenants, users } from "../db/schema";
import {
  buildSessionCookie,
  clearSessionCookie,
  requireAuth,
  SESSION_COOKIE,
} from "../middleware/auth";
import type { PasswordHasher } from "../ports";
import type { AppEnv } from "../runtime/context";
import { dbFor, services } from "../runtime/services";
import { zValidator } from "../validation";

// Login stays lenient (`min(1)`) so a short password cannot leak which rule
// failed; registration enforces the real minimum.
const loginSchema = z.object({
  email: z.email(),
  password: z.string().min(1),
});

const registerSchema = z.object({
  email: z.email(),
  password: z.string().min(8),
  name: z.string().trim().min(1),
});

/**
 * The sentinel row is keyed by a constant so that two concurrent first-time
 * registrations collide on `setup_state.id` regardless of the UUIDs they
 * generate for their own tenant/user. The database's UNIQUE constraint is the
 * authority; the route's pre-check is only a fast path.
 */
const BOOTSTRAP_SENTINEL_ID = "bootstrap";

export interface BootstrapInput {
  name: string;
  email: string;
  password: string;
}

export interface BootstrapResult {
  userId: string;
  tenantId: string;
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

/**
 * True when the error (or a nested cause) is a UNIQUE violation for `target` —
 * a table (`"setup_state"`) or `table.column` (`"users.email"`). The target is
 * matched literally, not as a regular expression.
 */
function isUniqueViolation(error: unknown, target: string): boolean {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`UNIQUE constraint failed:\\s*${escaped}`, "i").test(
    errorMessages(error),
  );
}

/** Map a UNIQUE violation to its domain error; rethrow anything else. */
function rethrowMapped(error: unknown): never {
  if (isUniqueViolation(error, "setup_state")) {
    throw new ActionError(409, "bootstrap_conflict");
  }
  if (isUniqueViolation(error, "users.email")) {
    throw new ActionError(409, "email_taken");
  }
  throw error;
}

/**
 * Create the first tenant, its admin user, and the admin membership atomically.
 * `setup_state` is the single-use sentinel: exactly one bootstrap can win.
 */
export async function bootstrapTenant(
  db: Database,
  input: BootstrapInput,
  passwords: PasswordHasher,
): Promise<BootstrapResult> {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const passwordHash = await passwords.hash(input.password);

  try {
    await db.unitOfWork((tx) => [
      tx.insert(setupState).values({ id: BOOTSTRAP_SENTINEL_ID }),
      tx.insert(tenants).values({
        id: tenantId,
        name: `${input.name} 的团队`,
      }),
      tx.insert(users).values({
        id: userId,
        email: input.email,
        name: input.name,
        passwordHash,
      }),
      tx.insert(memberships).values({
        id: crypto.randomUUID(),
        userId,
        tenantId,
        role: "tenant_admin",
      }),
    ]);
  } catch (error) {
    rethrowMapped(error);
  }

  return { userId, tenantId };
}

function isActionError(error: unknown): error is ActionError {
  return (
    error instanceof ActionError ||
    (error as { name?: string } | null)?.name === "ActionError"
  );
}

export const authRoutes = new Hono<AppEnv>();

authRoutes.post("/register", zValidator("json", registerSchema), async (c) => {
  const db = dbFor(c);

  // Fast-path rejection; the setup_state UNIQUE constraint is the real guard
  // for concurrent first registrations.
  const [existing] = await db
    .select({ id: setupState.id })
    .from(setupState)
    .limit(1);
  if (existing !== undefined) {
    return c.json({ error: "registration_closed" }, 403);
  }

  const input = c.req.valid("json");
  let result;
  try {
    result = await bootstrapTenant(db, input, services(c).passwords);
  } catch (error) {
    if (isActionError(error)) {
      return c.json(
        { error: error.code },
        error.status as ContentfulStatusCode,
      );
    }
    throw error;
  }

  const token = await createSession(services(c).sessions, {
    userId: result.userId,
    tenantId: result.tenantId,
    sessionVersion: 0,
  });
  c.header(
    "Set-Cookie",
    buildSessionCookie(token, services(c).config.secureCookies),
  );
  return c.json({ ok: true });
});

authRoutes.post("/login", zValidator("json", loginSchema), async (c) => {
  const { db, passwords, config } = services(c);
  const { email, password } = c.req.valid("json");

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  // Unknown email, wrong password, disabled user, and missing membership all
  // return the same envelope so login cannot be used to enumerate accounts.
  if (user === undefined || user.status !== "active") {
    return c.json({ error: "invalid_credentials" }, 401);
  }
  if (!(await passwords.verify(user.passwordHash, password))) {
    return c.json({ error: "invalid_credentials" }, 401);
  }

  const [membership] = await db
    .select()
    .from(memberships)
    .where(eq(memberships.userId, user.id))
    .limit(1);
  if (membership === undefined) {
    return c.json({ error: "invalid_credentials" }, 401);
  }

  const token = await createSession(services(c).sessions, {
    userId: user.id,
    tenantId: membership.tenantId,
    sessionVersion: user.sessionVersion,
  });
  c.header("Set-Cookie", buildSessionCookie(token, config.secureCookies));
  return c.json({ ok: true });
});

authRoutes.post("/logout", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token !== undefined && token !== "") {
    await destroySession(services(c).sessions, token);
  }
  c.header(
    "Set-Cookie",
    clearSessionCookie(services(c).config.secureCookies),
  );
  return c.body(null, 204);
});

authRoutes.get("/me", requireAuth, async (c) => {
  const actor = c.get("actor");
  if (actor === undefined || actor.userId === null || actor.role === null) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const db = dbFor(c);
  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name })
    .from(users)
    .where(eq(users.id, actor.userId))
    .limit(1);
  const [tenant] = await db
    .select({ id: tenants.id, name: tenants.name })
    .from(tenants)
    .where(eq(tenants.id, actor.tenantId))
    .limit(1);

  if (user === undefined || tenant === undefined) {
    return c.json({ error: "unauthorized" }, 401);
  }

  return c.json({
    user: { id: user.id, email: user.email, name: user.name },
    tenant: { id: tenant.id, name: tenant.name },
    role: actor.role,
  });
});

export const setupRoutes = new Hono<AppEnv>();

setupRoutes.get("/status", async (c) => {
  const [existing] = await dbFor(c)
    .select({ id: setupState.id })
    .from(setupState)
    .limit(1);
  return c.json({ needsSetup: existing === undefined });
});
