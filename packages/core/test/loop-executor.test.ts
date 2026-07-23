import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExternalCommandExecutorAdapter, MockExecutorAdapter, executorAdapterForKind, redactSecrets } from "../src/index.js";

describe("loop executor adapters", () => {
  it("selects the mock executor without external credentials", async () => {
    const adapter = executorAdapterForKind("mock");
    const result = await adapter.run({
      runId: "run-1",
      repoPath: "/tmp",
      branchName: "loop/run-1",
      prompt: "Use TOKEN=secret-value but redact it.",
      policy: {},
      env: {},
      timeoutMs: 1000
    });

    expect(adapter).toBeInstanceOf(MockExecutorAdapter);
    expect(result.status).toBe("succeeded");
    expect(result.artifacts[0]?.content).toContain("TOKEN=[REDACTED]");
  });

  it("blocks external command executor unless explicitly allowed", async () => {
    const adapter = new ExternalCommandExecutorAdapter("node", ["-e", "console.log('ok')"]);
    const result = await adapter.run({
      runId: "run-1",
      repoPath: "/tmp",
      branchName: "loop/run-1",
      prompt: "",
      policy: { allowExternalCommand: false },
      env: {},
      timeoutMs: 1000
    });

    expect(result.status).toBe("blocked");
  });

  it("runs external commands in the workspace and redacts output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loop-executor-"));
    const adapter = new ExternalCommandExecutorAdapter("node", ["-e", "console.log('API_KEY=super-secret-token-value')"]);
    const result = await adapter.run({
      runId: "run-1",
      repoPath: dir,
      branchName: "loop/run-1",
      prompt: "",
      policy: { allowExternalCommand: true },
      env: {},
      timeoutMs: 5000
    });

    expect(result.status).toBe("succeeded");
    expect(result.commandsRun[0]?.stdout).toContain("API_KEY=[REDACTED]");
  });

  it("redacts common bearer and provider tokens", () => {
    expect(redactSecrets("Authorization: Bearer abc.def.ghi")).toContain("Bearer [REDACTED]");
    expect(redactSecrets("sk-1234567890abcdefghijklmnop")).toBe("[REDACTED]");
    expect(redactSecrets(["ghp", "_", "a".repeat(36)].join(""))).toBe("[REDACTED]");
    expect(redactSecrets(["github_pat", "_", "A".repeat(82)].join(""))).toBe("[REDACTED]");
    expect(redactSecrets(["xoxb", "-", "1".repeat(24)].join(""))).toBe("[REDACTED]");
  });
});
