import { describe, expect, it } from "vitest";
import { isAuthenticatedCookieHeader, sessionCookieValue, validateAuthSettings } from "./auth.js";

describe("auth middleware", () => {
  const settings = { adminPassword: "pw", sessionSecret: "secret" };

  it("rejects missing session cookies", () => {
    expect(isAuthenticatedCookieHeader("", settings)).toBe(false);
  });

  it("accepts the signed session cookie value", () => {
    const value = sessionCookieValue(settings);
    expect(isAuthenticatedCookieHeader(`ai_dev_team_session=${value}`, settings)).toBe(true);
    expect(isAuthenticatedCookieHeader(`ai_dev_team_session=${value}x`, settings)).toBe(false);
  });

  it("rejects known placeholders and short secrets", () => {
    expect(() => validateAuthSettings({
      adminPassword: "change-me",
      sessionSecret: "a".repeat(32)
    })).toThrow("placeholder");
    expect(() => validateAuthSettings({
      adminPassword: "a-secure-admin-password",
      sessionSecret: "too-short"
    })).toThrow("at least 32 characters");
  });

  it("rejects credentials padded with surrounding whitespace", () => {
    expect(() => validateAuthSettings({
      adminPassword: `${" ".repeat(12)}a`,
      sessionSecret: "a".repeat(32)
    })).toThrow("must not begin or end with whitespace");
    expect(() => validateAuthSettings({
      adminPassword: "a-secure-admin-password",
      sessionSecret: `${" ".repeat(32)}a`
    })).toThrow("must not begin or end with whitespace");
  });

  it("accepts non-placeholder credentials of the required length", () => {
    expect(() => validateAuthSettings({
      adminPassword: "a-secure-admin-password",
      sessionSecret: "a".repeat(32)
    })).not.toThrow();
  });
});
