import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

describe("loadConfig", () => {
  it("uses documented defaults when env is empty", () => {
    const config = loadConfig({});

    expect(config.port).toBe(3000);
    expect(config.host).toBe("127.0.0.1");
    expect(config.databasePath).toBe("./data/trafficlab.db");
    expect(config.demoMode).toBe(false);
    expect(config.secureCookies).toBe(true);
    expect(config.credentialKey).toBeUndefined();
    expect(config.demoResetToken).toBeUndefined();
  });

  it("falls back to port 3000 for invalid or empty PORT", () => {
    for (const PORT of ["", "not-a-port", "-1", "65536", "70000"]) {
      expect(loadConfig({ PORT }).port).toBe(3000);
    }
    expect(loadConfig({ PORT: "8080" }).port).toBe(8080);
  });

  it("enables demo mode only for the literal true", () => {
    expect(loadConfig({ DEMO_MODE: "true" }).demoMode).toBe(true);
    for (const value of ["TRUE", "1", "yes", " true", "false"]) {
      expect(loadConfig({ DEMO_MODE: value }).demoMode).toBe(false);
    }
  });

  it("disables secure cookies only for the literal false", () => {
    expect(loadConfig({ COOKIE_SECURE: "false" }).secureCookies).toBe(false);
    for (const value of ["FALSE", "0", "no", "false ", "true"]) {
      expect(loadConfig({ COOKIE_SECURE: value }).secureCookies).toBe(true);
    }
  });

  it("trims optional secrets and drops blank values", () => {
    const config = loadConfig({
      CREDENTIAL_KEY: "  0123456789abcdef  ",
      DEMO_RESET_TOKEN: "   ",
    });

    expect(config.credentialKey).toBe("0123456789abcdef");
    expect(config.demoResetToken).toBeUndefined();
  });
});
