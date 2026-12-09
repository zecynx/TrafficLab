/**
 * Platform-neutral runtime configuration shared by the worker and Node server
 * adapters. Only values that the domain layer actually needs belong here.
 */
export interface CoreConfig {
  /**
   * 32-byte AES-256-GCM master key for sister-project link tokens (64 hex or
   * 44 base64 chars). Optional so a deployment without it still boots;
   * credential writes/reads that need it fail closed at the action layer.
   */
  credentialKey?: string;
  /** Demo instance master switch; true only for the literal `DEMO_MODE=true`. */
  demoMode: boolean;
  /** Bearer token authorizing the manual demo reseed endpoint. */
  demoResetToken?: string;
  /** Whether session cookies carry the `Secure` attribute. */
  secureCookies: boolean;
}
