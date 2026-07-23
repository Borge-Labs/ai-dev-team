import { describe, expect, it } from "vitest";
import { InMemoryJobStore, type AppConfig } from "@borge-labs/ai-dev-team-core";
import {
  runVisualVerificationStageForRuntimeIfEnabled,
} from "./pipeline.js";

/** Minimal PipelineContext for visual stage testing. */
function makeContext(overrides: Partial<{ reviewIterations: number }> = {}): Parameters<typeof runVisualVerificationStageForRuntimeIfEnabled>[5] {
  return {
    originalPrompt: "test",
    outputs: {},
    history: [],
    delegations: [],
    reviewIterations: overrides.reviewIterations ?? 1,
    lastUserMessageId: 0,
    projectMemory: "",
    repoMemory: "",
    metrics: { inputTokens: 0, outputTokens: 0, totalCostUsd: 0, stepCount: 0, usageUnavailableCount: 0, delegateCount: 0, toolEventCount: 0, messageEventCount: 0, budgetStatus: "under_soft_cap", models: {} },
    verification: null,
  };
}

/** Minimal config for visual verification pipeline stage tests. */
function visualTestConfig(overrides: {
  enabled?: boolean;
  mode?: "advisory" | "required";
  disableProductSurfaces?: boolean;
}): AppConfig {
  const enabled = overrides.enabled ?? true;
  const mode = overrides.mode ?? "advisory";
  return {
    configPath: "memory",
    workspaceRoot: { id: "root", label: "Workspace root", path: "/tmp/ai-dev-team-root", isolation: { mode: "shared", cleanup: "never", subagents: "shared" } },
    budget: { jobSoftCapUsd: null, jobHardCapUsd: null },
    toolPolicy: "strict",
    workflowProfiles: { enabled: false, defaultProfile: "default", profiles: { default: { id: "default", priority: 0, match: { promptIncludes: [] }, tandemPlanning: true, tandemReview: true, tandemBuild: "off", frontierGate: "off", humanApprovalRequired: false, maxReviewIterations: 3, hardCapUsd: null, finalSmokeTest: false, riskLabels: [] } } },
    benchmark: {
      enabled: false,
      disableProductSurfaces: overrides.disableProductSurfaces ?? false,
      toolPolicy: "strict",
      persistentCrossTaskMemory: false,
      maxWallTimeMinutes: null,
      outputDirectory: ".ai-dev-team/bench",
      totalBudgetUsd: null,
      maxContextTokensPerStep: null,
      maxOutputTokensPerStep: null,
      sampleSize: null,
      profiles: [],
      frontierGates: false,
      budgets: { smallJobHardCapUsd: null, standardJobHardCapUsd: null, hardJobHardCapUsd: null, frontierGateCapUsd: null, maxRepairLoops: 3, maxTandemBuildTriggerRate: null, stopProfileIfAvgCostExceedsUsd: null, wallTimeRepairGraceMinutes: 0, retryNonCompleted: 0 },
      disabledForMicroEval: { tandemBuild: false, frontierGates: false, broadWebAccess: false, longHorizonRetries: false },
      artifacts: { costLogging: false, eventLogging: false, patchExport: false, contextPackExport: false, officialEvalOutput: false },
    },
    workspaceIsolation: { mode: "shared", cleanup: "never", subagents: "shared" },
    hooks: {},
    memory: { enabled: false, instructionFiles: ["AGENTS.md"], maxBytes: 65536, failurePatterns: [] },
    mcp: { servers: {} },
    slashCommands: [],
    routing: { rules: [] },
    github: { enabled: false, commandPrefix: "/", apiBaseUrl: "https://api.github.com", publishPullRequests: false, requireApprovalForWebhooks: false, branchPrefix: "ai-dev-team/" },
    loopEngineering: loopEngineeringConfigForTest(),
    externalActions: { requireApproval: [], allowAutonomous: [] },
    workspaces: [{
      id: "demo", label: "Demo", path: "/tmp/demo",
      visualVerification: { enabled, mode, routes: ["/"], viewports: [{ id: "mobile", label: "Mobile", width: 390, height: 844 }, { id: "desktop", label: "Desktop", width: 1280, height: 800 }] }
    }],
    pipeline: ["planner", "orchestrator", "reviewer"],
    workflow: {
      planner: "planner",
      orchestrator: "orchestrator",
      reviewer: "reviewer",
      delegateAgents: [],
      maxDelegationsPerPass: 2,
      maxReviewIterations: 1,
    },
    roles: {
      planner: { id: "planner", kind: "planner", provider: "local", model: "local-ai", systemPromptPath: "planner.md", systemPrompt: "planner" },
      orchestrator: { id: "orchestrator", kind: "orchestrator", provider: "local", model: "local-ai", systemPromptPath: "orchestrator.md", systemPrompt: "orchestrator" },
      reviewer: { id: "reviewer", kind: "reviewer", provider: "local", model: "local-ai", systemPromptPath: "reviewer.md", systemPrompt: "reviewer" },
    },
  };
}

function loopEngineeringConfigForTest(): AppConfig["loopEngineering"] {
  return {
    enabled: false,
    github: { allowedRepos: [] },
    statuses: { claimed: "Claimed by Agent" },
    defaults: { specLevel: "mini", executor: "internal", agentProfile: "default", humanGate: "before-pr", costCapUsd: null },
    executors: {
      internal: { enabled: true },
      mock: { enabled: true },
      externalCommand: { enabled: false, args: [] },
      codexSdk: { enabled: false },
      claudeAgentSdk: { enabled: false }
    },
    repoInstructionSteward: { enabled: true, defaultMode: "import", createPullRequests: false },
    context: { provider: "builtin", mfs: { enabled: false } }
  };
}

describe("visual verification pipeline stage", () => {
  it("emits visual.skipped when disabled and returns null", async () => {
    const config = visualTestConfig({ enabled: false });
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Test", prompt: "Test" },
      config.workspaces[0],
      config.pipeline
    );

    const result = await runVisualVerificationStageForRuntimeIfEnabled(
      store, config, job.job, config.workspaces[0], null, makeContext(), 1
    );

    expect(result).toBeNull();

    const events = await store.listEvents(job.job.id);
    const skipped = events.find((e) => e.type === "visual.skipped");
    expect(skipped).toBeDefined();
    expect(skipped?.message).toContain("disabled");
    // No browser-launch events should exist
    expect(events.some((e) => e.type === "visual.started")).toBe(false);
    expect(events.some((e) => e.type === "visual.captured")).toBe(false);
    expect(events.some((e) => e.type === "visual.completed")).toBe(false);
  });

  it("returns null when benchmark product surfaces disabled", async () => {
    const config = visualTestConfig({ enabled: true, disableProductSurfaces: true });
    config.benchmark.enabled = true; // must be enabled for the check to fire
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Test", prompt: "Test" },
      config.workspaces[0],
      config.pipeline
    );

    const result = await runVisualVerificationStageForRuntimeIfEnabled(
      store, config, job.job, config.workspaces[0], null, makeContext(), 1
    );

    expect(result).toBeNull();

    const events = await store.listEvents(job.job.id);
    const skipped = events.find((e) => e.type === "visual.skipped");
    expect(skipped).toBeDefined();
    expect(skipped?.message).toContain("benchmark");
    expect(events.some((e) => e.type === "visual.started")).toBe(false);
  });

  it("returns null (does not block) on advisory mode when no web server is present", async () => {
    // When no package.json exists, detectDevServerScript returns null.
    // This causes runVisualVerificationStage to emit visual.skipped and return null.
    const config = visualTestConfig({ enabled: true, mode: "advisory" });
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Test", prompt: "Test" },
      config.workspaces[0],
      config.pipeline
    );

    const result = await runVisualVerificationStageForRuntimeIfEnabled(
      store, config, job.job, config.workspaces[0], null, makeContext(), 1
    );

    // Should return null (pipeline continues) regardless of failure
    expect(result).toBeNull();

    const events = await store.listEvents(job.job.id);
    // No dev server found, so visual.skipped should be emitted
    const skipped = events.find((e) => e.type === "visual.skipped");
    expect(skipped).toBeDefined();
    // Advisory failures never emit quality_gate.blocked
    expect(events.some((e) => e.type === "quality_gate.blocked")).toBe(false);
  });
});
