import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { githubCommandFromWebhook, isValidGithubSignature, resolveGithubWebhookSecret } from "./github.js";

describe("GitHub webhook helpers", () => {
  it("fails closed when enabled without a configured webhook secret", () => {
    expect(resolveGithubWebhookSecret({ enabled: false }, {})).toBeUndefined();
    expect(() => resolveGithubWebhookSecret({ enabled: true }, {})).toThrow("webhookSecretEnv");
    expect(() => resolveGithubWebhookSecret({ enabled: true, webhookSecretEnv: "GITHUB_WEBHOOK_SECRET" }, {}))
      .toThrow("GITHUB_WEBHOOK_SECRET is required");
    expect(resolveGithubWebhookSecret(
      { enabled: true, webhookSecretEnv: "GITHUB_WEBHOOK_SECRET" },
      { GITHUB_WEBHOOK_SECRET: "configured-secret" }
    )).toBe("configured-secret");
  });

  it("verifies sha256 signatures", () => {
    const body = Buffer.from(JSON.stringify({ ok: true }));
    const secret = "webhook-secret";
    const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

    expect(isValidGithubSignature(body, signature, secret)).toBe(true);
    expect(isValidGithubSignature(body, `${signature}x`, secret)).toBe(false);
  });

  it("extracts prefixed commands with repository metadata", () => {
    const command = githubCommandFromWebhook({
      comment: { body: "/ai-dev-team fix failing tests", id: 42 },
      installation: { id: 7 },
      repository: {
        id: 99,
        full_name: "your-org/demo",
        private: true,
        default_branch: "main",
        clone_url: "https://github.com/your-org/demo.git"
      },
      issue: { number: 5 },
      sender: { login: "octocat" }
    }, "/ai-dev-team");

    expect(command?.prompt).toBe("fix failing tests");
    expect(command?.repository.fullName).toBe("your-org/demo");
    expect(command?.issueNumber).toBe(5);
    expect(command?.sender).toBe("octocat");
  });
});
