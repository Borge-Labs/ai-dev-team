import { describe, expect, it } from "vitest";
import { createLoopRunFromTicket, findActiveLoopRun, loopSourceKey, type AppConfig, type LoopRunRequest } from "../src/index.js";
import { InMemoryJobStore } from "../src/storage.js";

describe("loop run creation", () => {
  it("binds a ready GitHub issue to one active job idempotently", async () => {
    const store = new InMemoryJobStore();
    await store.upsertGitHubRepository(githubRepo("Borge-Labs/demo"));
    const config = testConfig({ allowedRepos: ["Borge-Labs/demo"] });
    const request = readyRequest();

    const first = await createLoopRunFromTicket(store, config, request);
    const second = await createLoopRunFromTicket(store, config, request);

    expect(first.status).toBe("created");
    expect(second.status).toBe("existing");
    if (first.status !== "created" || second.status !== "existing") throw new Error("unexpected result");
    expect(second.job.job.id).toBe(first.job.job.id);
    expect(await findActiveLoopRun(store, "Borge-Labs/demo#42")).not.toBeNull();
    expect((await store.listEvents(first.job.job.id)).map((event) => event.type)).toContain("loop.source");
  });

  it("blocks high-risk tickets without an approved spec", async () => {
    const store = new InMemoryJobStore();
    const result = await createLoopRunFromTicket(store, testConfig(), {
      ...readyRequest(),
      triage: { risk: "high", specLevel: "full", readiness: "ready_for_dev" },
      spec: { specLevel: "full", status: "draft", risk: "high" }
    });

    expect(result.status).toBe("blocked");
    if (result.status !== "blocked") throw new Error("unexpected result");
    expect(result.reason).toBe("high_risk_requires_approved_spec");
    expect(await store.listJobs()).toHaveLength(0);
  });

  it("uses before-dev approval for approved high-risk specs", async () => {
    const store = new InMemoryJobStore();
    await store.upsertGitHubRepository(githubRepo("Borge-Labs/demo"));
    const result = await createLoopRunFromTicket(store, testConfig(), {
      ...readyRequest(),
      triage: { risk: "high", specLevel: "full", readiness: "ready_for_dev", humanGate: "before-dev" },
      spec: { specLevel: "full", status: "approved", risk: "high" }
    });

    expect(result.status).toBe("created");
    if (result.status !== "created") throw new Error("unexpected result");
    expect(result.job.job.status).toBe("pending_approval");
    expect(await store.getPendingApproval(result.job.job.id)).toMatchObject({ source: "api" });
  });

  it("fails closed for before-pr until that publication pause is implemented", async () => {
    const store = new InMemoryJobStore();
    await store.upsertGitHubRepository(githubRepo("Borge-Labs/demo"));

    const result = await createLoopRunFromTicket(store, testConfig(), {
      ...readyRequest(),
      triage: { ...readyRequest().triage, humanGate: "before-pr" }
    });

    expect(result).toMatchObject({ status: "blocked", reason: "human_gate_not_implemented" });
    expect(await store.listJobs()).toHaveLength(0);
  });

  it("fails closed for executor adapter boundaries that are not integrated", async () => {
    const result = await createLoopRunFromTicket(new InMemoryJobStore(), testConfig(), {
      ...readyRequest(),
      executor: "external-command"
    });

    expect(result).toMatchObject({ status: "blocked", reason: "executor_not_integrated" });
  });

  it("fails closed when the internal executor is disabled", async () => {
    const config = testConfig();
    config.loopEngineering.executors.internal.enabled = false;

    const result = await createLoopRunFromTicket(new InMemoryJobStore(), config, readyRequest());

    expect(result).toMatchObject({ status: "blocked", reason: "executor_disabled" });
  });

  it("blocks repositories outside the configured allow list", async () => {
    const result = await createLoopRunFromTicket(new InMemoryJobStore(), testConfig({ allowedRepos: ["Borge-Labs/allowed"] }), readyRequest());

    expect(result.status).toBe("blocked");
    if (result.status !== "blocked") throw new Error("unexpected result");
    expect(result.reason).toBe("repository_not_allowed");
  });

  it("blocks every repository when the configured allow list is empty", async () => {
    const result = await createLoopRunFromTicket(
      new InMemoryJobStore(),
      testConfig({ allowedRepos: [] }),
      readyRequest()
    );

    expect(result).toMatchObject({ status: "blocked", reason: "repository_not_allowed" });
  });
});

function readyRequest(): LoopRunRequest {
  return {
    source: { kind: "github_issue", owner: "Borge-Labs", repo: "demo", number: 42, url: "https://github.com/Borge-Labs/demo/issues/42" },
    ticket: {
      owner: "Borge-Labs",
      repo: "demo",
      number: 42,
      title: "Add settings banner",
      body: "Goal: add a small banner. Acceptance: visible in settings. Verification: pnpm test.",
      labels: ["feature"]
    },
    triage: {
      readiness: "ready_for_dev",
      specLevel: "mini",
      risk: "medium",
      acceptanceCriteria: ["Settings page shows the banner."],
      verification: ["pnpm test"]
    },
    spec: { specLevel: "mini", status: "approved", risk: "medium", body: "Mini spec." },
    executor: "internal",
    agentProfile: "default"
  };
}

function githubRepo(fullName: string) {
  return {
    repositoryId: 1,
    installationId: 7,
    fullName,
    private: true,
    defaultBranch: "main",
    cloneUrl: `https://github.com/${fullName}.git`,
    htmlUrl: `https://github.com/${fullName}`
  };
}

function testConfig(options: { allowedRepos?: string[] } = {}): AppConfig {
  return {
    configPath: "test",
    workspaceRoot: { id: "root", label: "Root", path: "/workspaces" },
    workspaces: [],
    pipeline: ["planner"],
    roles: {},
    workflow: {
      planner: "planner",
      orchestrator: "planner",
      reviewer: "planner",
      chat: "planner",
      delegateAgents: [],
      maxDelegationsPerPass: 1,
      maxReviewIterations: 1
    },
    workflowProfiles: { enabled: true, defaultProfile: "default", profiles: { default: profile("default") } },
    budget: { jobSoftCapUsd: null, jobHardCapUsd: null },
    workspaceIsolation: { mode: "worktree", cleanup: "never", subagents: "worktree" },
    hooks: {},
    memory: { enabled: true, instructionFiles: ["AGENTS.md"], maxBytes: 1000, failurePatterns: [] },
    mcp: { servers: {} },
    slashCommands: [],
    routing: { rules: [] },
    github: {
      enabled: true,
      commandPrefix: "/ai-dev-team",
      apiBaseUrl: "https://api.github.com",
      publishPullRequests: true,
      requireApprovalForWebhooks: true,
      branchPrefix: "ai-dev-team",
      cloneRoot: "/tmp/ai-dev-team-github"
    },
    loopEngineering: {
      enabled: true,
      github: { allowedRepos: options.allowedRepos ?? ["Borge-Labs/demo"] },
      statuses: { claimed: "Claimed by Agent" },
      defaults: { specLevel: "mini", executor: "internal", agentProfile: "default", humanGate: "before-dev", costCapUsd: 3 },
      executors: {
        internal: { enabled: true },
        mock: { enabled: true },
        externalCommand: { enabled: false, args: [] },
        codexSdk: { enabled: false },
        claudeAgentSdk: { enabled: false }
      },
      repoInstructionSteward: { enabled: true, defaultMode: "import", createPullRequests: false },
      context: { provider: "builtin", mfs: { enabled: false } }
    },
    externalActions: { allowAutonomous: ["push_branch", "open_pull_request"], requireApproval: ["merge_pull_request", "deploy"] },
    toolPolicy: "warn",
    benchmark: {
      enabled: false,
      disableProductSurfaces: true,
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
      budgets: {
        smallJobHardCapUsd: 0.5,
        standardJobHardCapUsd: 1.5,
        hardJobHardCapUsd: 3,
        frontierGateCapUsd: 0.5,
        maxRepairLoops: 2,
        maxTandemBuildTriggerRate: 0.25,
        stopProfileIfAvgCostExceedsUsd: 2,
        wallTimeRepairGraceMinutes: 0,
        retryNonCompleted: 0
      },
      disabledForMicroEval: { tandemBuild: true, frontierGates: true, broadWebAccess: true, longHorizonRetries: true },
      artifacts: { costLogging: true, eventLogging: true, patchExport: true, contextPackExport: true, officialEvalOutput: true }
    }
  };
}

function profile(id: string) {
  return {
    id,
    priority: 0,
    match: { promptIncludes: [] },
    tandemPlanning: false,
    tandemReview: false,
    tandemBuild: "off" as const,
    frontierGate: "off" as const,
    humanApprovalRequired: false,
    maxReviewIterations: 1,
    hardCapUsd: null,
    finalSmokeTest: false,
    riskLabels: []
  };
}
