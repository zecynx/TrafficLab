import { describe, expect, it } from "vitest";
import { landingCta } from "./landing";

describe("landingCta", () => {
  it("sends signed-in visitors to the console", () => {
    expect(
      landingCta({ loggedIn: true, demo: true, needsSetup: false }),
    ).toBe("console");
  });

  it("offers demo sign-in when the deployment is a demo", () => {
    expect(
      landingCta({ loggedIn: false, demo: true, needsSetup: false }),
    ).toBe("demo");
  });

  it("offers setup before any account exists", () => {
    expect(
      landingCta({ loggedIn: false, demo: false, needsSetup: true }),
    ).toBe("setup");
  });

  it("falls back to login for a configured workspace", () => {
    expect(
      landingCta({ loggedIn: false, demo: false, needsSetup: false }),
    ).toBe("login");
  });
});
