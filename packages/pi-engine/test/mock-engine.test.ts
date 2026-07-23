import { describe, expect, it } from "vitest";
import { MockEngine } from "../src/mock-engine.js";

describe("MockEngine", () => {
  it("streams deterministic role output", async () => {
    const engine = new MockEngine();
    const events = [];
    const result = await engine.run({
      role: "planner",
      roleConfig: {
        provider: "local",
        model: "local-ai",
        systemPromptPath: "planner.md",
        systemPrompt: "Plan"
      },
      workspace: { id: "demo", label: "Demo", path: "/tmp" },
      prompt: "Fix bug",
      context: { originalPrompt: "Fix bug", outputs: {} },
      job: {
        id: "job",
        workspaceId: "demo",
        workspacePath: "/tmp",
        title: "Fix bug",
        prompt: "Fix bug",
        status: "running",
        currentStep: "planner",
        errorMessage: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      step: {
        id: "step",
        jobId: "job",
        role: "planner",
        status: "running",
        modelProvider: null,
        modelName: null,
        sessionFile: null,
        summary: null,
        errorMessage: null,
        startedAt: null,
        completedAt: null
      }
    });
    let final = await result.next();
    while (!final.done) {
      events.push(final.value.type);
      final = await result.next();
    }
    expect(events).toContain("message");
    expect(final.value.summary).toContain("Plan drafted");
  });

  it("emits a chat intent marker for chat-purpose turns", async () => {
    const plain = await runChat("How does auth work here?");
    expect(plain).toContain("AI_DEV_TEAM_INTENT: chat");

    const escalating = await runChat("Please ESCALATE_BUILD this fix");
    expect(escalating).toContain("AI_DEV_TEAM_INTENT: build");

    const naturalDemo = await runChat("Validate the sample, then run the configured workflow.");
    expect(naturalDemo).toContain("AI_DEV_TEAM_INTENT: build");
  });
});

async function runChat(prompt: string): Promise<string> {
  const result = new MockEngine().run({
    role: "chat-deepseek",
    purpose: "chat",
    roleConfig: { provider: "deepseek", model: "deepseek-v4-flash", kind: "orchestrator", systemPromptPath: "chat.md", systemPrompt: "Chat" },
    workspace: { id: "demo", label: "Demo", path: "/tmp" },
    prompt,
    context: { originalPrompt: prompt, outputs: {} } as never,
    job: { id: "job", workspaceId: "demo", workspacePath: "/tmp", title: prompt, mode: "chat", prompt, status: "running", currentStep: null, errorMessage: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as never,
    step: { id: "step", jobId: "job", role: "chat-deepseek", status: "running", modelProvider: null, modelName: null, sessionFile: null, summary: null, errorMessage: null, startedAt: null, completedAt: null } as never
  });
  let final = await result.next();
  while (!final.done) final = await result.next();
  return final.value.summary;
}
