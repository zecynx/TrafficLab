import { computed, ref } from "vue";
import { defineStore } from "pinia";
import { ApiError, api } from "../api/client";

export type UserRole = "tenant_admin" | "experimenter" | "viewer";

/**
 * Fixed demo identities. Keep these aligned with the worker's
 * `demo/gate.ts` and `demo/seed.ts`: the landing page signs visitors in with
 * exactly these accounts, and the same emails drive the guarded-action UX.
 */
export const DEMO_ADMIN_EMAIL = "demo-admin@trafficlab.dev";
export const DEMO_EXPERIMENTER_EMAIL = "demo-experimenter@trafficlab.dev";
export const DEMO_PASSWORD = "demo2026";

/**
 * Demo deployments sign visitors in as fixed accounts, and `/api/auth/me`
 * exposes no demo flag (the worker's `DEMO_MODE` is deployment-only). Mirror
 * the worker's `DEMO_ACCOUNT_EMAILS` so the UI can soften guarded actions;
 * the REST/MCP guard stays the enforcement.
 */
export const DEMO_ACCOUNT_EMAILS: ReadonlySet<string> = new Set([
  DEMO_ADMIN_EMAIL,
  DEMO_EXPERIMENTER_EMAIL,
]);

export interface AuthUser {
  id: string;
  email: string;
  name: string;
}

export interface AuthTenant {
  id: string;
  name: string;
}

export interface MeResponse {
  user: AuthUser;
  tenant: AuthTenant;
  role: UserRole;
}

interface SetupStatus {
  needsSetup: boolean;
}

export const useAuthStore = defineStore("auth", () => {
  const user = ref<AuthUser | null>(null);
  const tenant = ref<AuthTenant | null>(null);
  const role = ref<UserRole | null>(null);

  /** True once `/api/auth/me` has produced a definitive answer. */
  const meLoaded = ref(false);
  const setupNeeded = ref<boolean | null>(null);

  /**
   * Monotonic request id: only the newest `/me` response may write state, so
   * an older, slower response can never overwrite a fresher one.
   */
  let meRequestSeq = 0;
  let meRequest: Promise<MeResponse | null> | null = null;
  let setupRequest: Promise<boolean> | null = null;

  const isAuthenticated = computed(() => user.value !== null);
  /** True when the signed-in account is one of the fixed demo visitors. */
  const isDemoAccount = computed(
    () => user.value !== null && DEMO_ACCOUNT_EMAILS.has(user.value.email),
  );

  function currentMe(): MeResponse | null {
    if (user.value === null || tenant.value === null || role.value === null) {
      return null;
    }
    return { user: user.value, tenant: tenant.value, role: role.value };
  }

  function clearSession(): void {
    user.value = null;
    tenant.value = null;
    role.value = null;
  }

  async function refreshUser(): Promise<MeResponse | null> {
    const seq = ++meRequestSeq;
    try {
      const me = await api<MeResponse>("/api/auth/me");
      if (seq !== meRequestSeq) return currentMe();
      user.value = me.user;
      tenant.value = me.tenant;
      role.value = me.role;
      meLoaded.value = true;
      return me;
    } catch (error) {
      if (seq !== meRequestSeq) return currentMe();
      if (error instanceof ApiError && error.status === 401) {
        clearSession();
        meLoaded.value = true;
        return null;
      }
      throw error;
    }
  }

  /** Fetch `/me` at most once; later calls reuse the cached state. */
  async function fetchMe(): Promise<MeResponse | null> {
    if (meLoaded.value) return currentMe();
    if (meRequest !== null) return meRequest;
    meRequest = refreshUser().finally(() => {
      meRequest = null;
    });
    return meRequest;
  }

  async function login(email: string, password: string): Promise<MeResponse | null> {
    await api<{ ok: true }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    return refreshUser();
  }

  async function register(
    name: string,
    email: string,
    password: string,
  ): Promise<MeResponse | null> {
    await api<{ ok: true }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ name, email, password }),
    });
    setupNeeded.value = false;
    return refreshUser();
  }

  async function logout(): Promise<void> {
    // Invalidate any in-flight `/me` before clearing local state.
    meRequestSeq += 1;
    meRequest = null;
    try {
      await api<void>("/api/auth/logout", { method: "POST" });
    } catch {
      // Local sign-out still wins if the session is already gone.
    } finally {
      clearSession();
      meLoaded.value = false;
    }
  }

  async function needsSetup(): Promise<boolean> {
    if (setupNeeded.value !== null) return setupNeeded.value;
    if (setupRequest !== null) return setupRequest;
    setupRequest = api<SetupStatus>("/api/setup/status")
      .then((status) => {
        setupNeeded.value = status.needsSetup;
        return status.needsSetup;
      })
      .finally(() => {
        setupRequest = null;
      });
    return setupRequest;
  }

  return {
    user,
    tenant,
    role,
    meLoaded,
    setupNeeded,
    isAuthenticated,
    isDemoAccount,
    fetchMe,
    refreshUser,
    login,
    register,
    logout,
    needsSetup,
  };
});
