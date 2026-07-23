import { describe, expect, it } from "vitest";
import { decryptSecret, decryptSecretFromStorage, encryptSecret, encryptSecretForStorage } from "../src/secrets.js";

describe("secret encryption", () => {
  it("round-trips encrypted values", () => {
    const key = "managed-service-secret-key";
    const encrypted = encryptSecret("xoxb-token", key);

    expect(encrypted).not.toBe("xoxb-token");
    expect(encrypted.startsWith("enc:v1:")).toBe(true);
    expect(decryptSecret(encrypted, key)).toBe("xoxb-token");
  });

  it("leaves values plain when no key is configured", () => {
    expect(encryptSecret("plain", "")).toBe("plain");
    expect(decryptSecret("plain", "")).toBe("plain");
  });

  it("uses local encryption for storage by default", async () => {
    const previous = process.env.AI_DEV_TEAM_SECRET_KEY;
    process.env.AI_DEV_TEAM_SECRET_KEY = "managed-service-secret-key";
    try {
      const encrypted = await encryptSecretForStorage("xoxb-token");
      expect(encrypted).not.toBe("xoxb-token");
      expect(await decryptSecretFromStorage(encrypted)).toBe("xoxb-token");
    } finally {
      if (previous === undefined) {
        delete process.env.AI_DEV_TEAM_SECRET_KEY;
      } else {
        process.env.AI_DEV_TEAM_SECRET_KEY = previous;
      }
    }
  });
});
