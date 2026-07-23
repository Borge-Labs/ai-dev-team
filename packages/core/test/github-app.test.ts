import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitHubAppJwt, listGitHubAppInstallations, listGitHubInstallationRepositories } from "../src/github-app.js";

const originalFetch = globalThis.fetch;

describe("createGitHubAppJwt", () => {
  it("creates a signed JWT with GitHub App issuer", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const token = createGitHubAppJwt({
      appId: "12345",
      privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
      apiBaseUrl: "https://api.github.com"
    }, 1000);

    const [header, payload, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(header, "base64url").toString("utf8"))).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))).toMatchObject({ iss: "12345", iat: 940, exp: 1540 });
    expect(signature.length).toBeGreaterThan(40);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("lists app installations and installation repositories", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const auth = {
      appId: "12345",
      privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
      apiBaseUrl: "https://api.github.test"
    };
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/app/installations")) {
        return jsonResponse([{
          id: 7,
          app_slug: "ai-dev-team",
          account: { login: "borge-labs", type: "Organization" }
        }]);
      }
      if (url.includes("/access_tokens")) {
        return jsonResponse({ token: "installation-token", expires_at: "2026-01-01T00:00:00Z" });
      }
      if (url.includes("/installation/repositories")) {
        return jsonResponse({ repositories: [{
          id: 99,
          full_name: "borge-labs/demo",
          private: true,
          default_branch: "main",
          clone_url: "https://github.com/borge-labs/demo.git",
          html_url: "https://github.com/borge-labs/demo"
        }] });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    expect(await listGitHubAppInstallations(auth)).toEqual([{ installationId: 7, accountLogin: "borge-labs", accountType: "Organization", appSlug: "ai-dev-team" }]);
    expect(await listGitHubInstallationRepositories(auth, 7)).toEqual([{ repositoryId: 99, fullName: "borge-labs/demo", private: true, defaultBranch: "main", cloneUrl: "https://github.com/borge-labs/demo.git", htmlUrl: "https://github.com/borge-labs/demo" }]);
    expect(calls).toContain("https://api.github.test/app/installations?per_page=100&page=1");
  });
});

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
}
