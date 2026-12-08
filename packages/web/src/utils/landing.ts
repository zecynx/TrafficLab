export type LandingCta = "console" | "demo" | "setup" | "login";

export interface LandingInput {
  loggedIn: boolean;
  demo: boolean;
  needsSetup: boolean;
}

/**
 * Pick the primary landing action in priority order: a signed-in visitor goes
 * straight to the console, a demo deployment offers its fixed accounts, a
 * brand-new workspace goes to setup, and everything else asks for a login.
 */
export function landingCta(input: LandingInput): LandingCta {
  if (input.loggedIn) return "console";
  if (input.demo) return "demo";
  if (input.needsSetup) return "setup";
  return "login";
}
