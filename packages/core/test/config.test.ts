import { copyFile, mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deepMergeConfig, loadAppConfig, workspaceById } from "../src/config.js";

describe("workspaceById", () => {
  it("resolves the chat-first root workspace, configured workspaces, and throws otherwise", async () => {
    const config = await loadAppConfig("ai-dev-team.example.yaml");
    // Regression: follow-ups on a root-scoped chat job used to throw "unknown workspace: root"
    // because the root lives in config.workspaceRoot, not config.workspaces.
    expect(workspaceById(config, "root")).toMatchObject({ id: "root", path: config.workspaceRoot.path });
    if (config.workspaces[0]) {
      expect(workspaceById(config, config.workspaces[0].id).id).toBe(config.workspaces[0].id);
    }
    expect(() => workspaceById(config, "does-not-exist")).toThrow("unknown workspace");
  });
});

describe("loadAppConfig", () => {
  it("loads the bundled example config", async () => {
    const config = await loadAppConfig("ai-dev-team.example.yaml");

    expect(config.pipeline).toEqual(["planner", "orchestrator", "reviewer"]);
    expect(config.workflow.planning?.primary).toBe("planner");
    expect(config.workflow.build?.mode).toBe("off");
    expect(config.workflow.build?.candidateRoles).toEqual([]);
    expect(config.workflow.review?.partner).toBeUndefined();
    expect(config.workflow.chat).toBe("chat");
    expect(config.workspaceRoot).toMatchObject({ id: "root", path: "/workspaces" });
    expect(config.workspaces).toEqual([expect.objectContaining({ id: "sample", path: "/workspaces/sample" })]);
    expect(config.workflow.planning?.enabled).toBe(true);
    expect(config.workflow.planning?.finalGate).toBeUndefined();
    expect(config.workflow.review?.finalGate).toBeUndefined();
    expect(config.workflow.reviewer).toBe("reviewer");
    expect(config.workflow.visualVerification).toMatchObject({
      enabled: false,
      artifactsRoot: "/workspaces/.ai-dev-team/visual"
    });
    expect(Object.keys(config.roles)).toEqual(["chat", "planner", "orchestrator", "reviewer"]);
    expect(config.roles.chat).toMatchObject({
      provider: "openai",
      model: "gpt-5.4-mini",
      kind: "orchestrator",
      tools: ["read", "grep", "find", "ls"]
    });
    expect(config.roles.chat.tools).not.toEqual(expect.arrayContaining(["bash", "edit", "write"]));
    expect(config.roles.orchestrator).toMatchObject({
      provider: "openai",
      model: "gpt-5.4-mini",
      apiKeyEnv: "OPENAI_API_KEY",
      thinkingLevel: "high"
    });
    expect(config.workflowProfiles.defaultProfile).toBe("default");
    expect(config.workflowProfiles.enabled).toBe(false);
    expect(Object.keys(config.workflowProfiles.profiles)).toEqual(["default"]);
    expect(config.workflowProfiles.profiles.default.tandemBuild).toBe("off");
    expect(config.workflowProfiles.profiles.default.tandemPlanning).toBe(false);
    expect(config.workflowProfiles.profiles.default.frontierGate).toBe("off");
    expect(config.workflowProfiles.profiles.default.hardCapUsd).toBe(5);
    expect(config.budget).toEqual({ jobSoftCapUsd: 2, jobHardCapUsd: 5 });
    expect(config.loopEngineering.enabled).toBe(false);
    expect(config.loopEngineering.github.allowedRepos).toEqual([]);
    expect(config.loopEngineering.defaults.humanGate).toBe("before-dev");
    expect(config.github.enabled).toBe(false);
    expect(config.mcp.servers).toEqual({});
    expect(config.toolPolicy).toBe("warn");
    expect(config.benchmark).toMatchObject({
      enabled: false,
      disableProductSurfaces: true,
      persistentCrossTaskMemory: false,
      toolPolicy: "strict",
      maxWallTimeMinutes: null,
      outputDirectory: ".ai-dev-team/bench",
      totalBudgetUsd: null,
      profiles: []
    });
  });

  it("loads the research-informed DSv4/Qwen config after the documented root copy", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-research-informed-config-"));
    await mkdir(join(dir, "config", "prompts"), { recursive: true });
    for (const prompt of ["chat.md", "planner.md", "orchestrator.md", "reviewer.md"]) {
      await copyFile(join("config", "prompts", prompt), join(dir, "config", "prompts", prompt));
    }
    const copiedConfig = join(dir, "ai-dev-team.yaml");
    await copyFile("examples/config/research-informed-dsv4-qwen.yaml", copiedConfig);

    const config = await loadAppConfig(copiedConfig);

    expect(config.pipeline).toEqual(["planner-deepseek", "orchestrator-deepseek", "review-qwen"]);
    expect(Object.keys(config.roles)).toEqual(["chat-deepseek", "planner-deepseek", "orchestrator-deepseek", "review-qwen"]);
    expect(config.workflow).toMatchObject({
      planner: "planner-deepseek",
      orchestrator: "orchestrator-deepseek",
      reviewer: "review-qwen",
      chat: "chat-deepseek",
      delegateAgents: []
    });
    expect(config.roles["chat-deepseek"].tools).toEqual(["read", "grep", "find", "ls"]);
    expect(config.roles["chat-deepseek"].tools).not.toEqual(expect.arrayContaining(["bash", "edit", "write", "delegate"]));
    expect(config.workflow.review?.partner).toBeUndefined();
    expect(config.workflowProfiles.defaultProfile).toBe("research-informed");
    expect(config.workflowProfiles.enabled).toBe(false);
    expect(config.workflowProfiles.profiles["research-informed"].tandemReview).toBe(false);
    expect(config.workflow.planning?.enabled).toBe(true);
    expect(config.workflow.visualVerification).toMatchObject({
      enabled: false,
      artifactsRoot: "/workspaces/.ai-dev-team/visual"
    });
    expect(config.roles["review-qwen"]).toMatchObject({
      provider: "openrouter",
      model: "qwen/qwen3.7-plus",
      apiKeyEnv: "OPENROUTER_API_KEY"
    });
    expect(config.roles["orchestrator-deepseek"].tools).not.toContain("delegate");
    expect(config.workflow.delegateAgents).toEqual([]);
    expect(Object.values(config.roles).some((role) => role.provider === "xiaomi")).toBe(false);
  });

  it("loads workspaces, role prompts, and pipeline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-"));
    await mkdir(join(dir, "prompts"));
    for (const role of ["planner", "orchestrator", "local-worker", "reviewer", "tester"]) {
      await writeFile(join(dir, "prompts", `${role}.md`), `${role} prompt`);
    }
    const configPath = join(dir, "config.yaml");
    await writeFile(
      configPath,
      `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
    isolation:
      mode: worktree
      root: /tmp/trees
    verification:
      - label: pytest
        command: python
        args: ["-m", "pytest", "tests/unit"]
        timeoutMs: 120000
      - command: make
pipeline: [planner, orchestrator, reviewer, tester]
workflow:
  planner: planner
  orchestrator: orchestrator
  reviewer: reviewer
  tester: tester
  delegateAgents: [local-worker]
  maxReviewIterations: 2
  finalSmokeTest: true
  scout:
    enabled: true
    agents: [local-worker]
    maxAgents: 1
    synthesisRole: reviewer
    synthesisMaxChars: 5000
  planning:
    enabled: true
    primary: planner
    partner: local-worker
    maxIterations: 1
    finalGate: reviewer
    finalGateMaxRetries: 1
  build:
    mode: policy_triggered
    candidateExecution: prompt_only
    tandemRole: local-worker
    policyPromptIncludes: [migration, security]
    policyMinPromptChars: 500
  review:
    partner: local-worker
    partnerMode: advisory
    finalGate: reviewer
    finalGateMaxRetries: 0
memory:
  instructionFiles: [AGENTS.md]
  failurePatterns:
    - Prefer runner-observed validation.
hooks:
  pipeline.completed:
    - command: echo done
mcp:
  servers:
    docs:
      command: node
      args: [server.js]
    web_research:
      url: http://web-research-mcp.example.invalid:3000/mcp
      timeoutSeconds: 12
slashCommands:
  fix-ci:
    description: Fix CI
    prompt: Fix CI using {{args}}
routing:
  rules:
    - role: local-worker
      match:
        maxPromptChars: 1000
      provider: local
      model: tiny
github:
  enabled: true
  defaultWorkspaceId: demo
loopEngineering:
  enabled: true
  github:
    organization: Borge-Labs
    projectNumber: 1
    allowedRepos: [Borge-Labs/ai-team]
  defaults:
    specLevel: full
    executor: mock
    agentProfile: cheap
    humanGate: before-dev
    costCapUsd: 0.75
  executors:
    externalCommand:
      enabled: true
      command: node
      args: ["scripts/run-loop.js"]
  context:
    provider: both
    mfs:
      enabled: true
      serverUrl: http://mfs.local
budget:
  jobSoftCapUsd: 0.5
  jobHardCapUsd: 2
workflowProfiles:
  enabled: true
  defaultProfile: small
  profiles:
    small:
      priority: 1
      match:
        promptIncludes: [docs]
      tandemPlanning: false
      tandemReview: false
      tandemBuild: off
      frontierGate: off
      humanApprovalRequired: false
      maxReviewIterations: 1
      hardCapUsd: 0.25
      finalSmokeTest: false
      riskLabels: []
    tournament:
      priority: 2
      match:
        promptIncludes: [hard]
      tandemPlanning: false
      tandemReview: true
      tandemBuild: patch_tournament
      frontierGate: off
      humanApprovalRequired: false
      maxReviewIterations: 2
      hardCapUsd: 1.5
      finalSmokeTest: false
      riskLabels: []
    protected:
      priority: 3
      match:
        promptIncludes: [portfolio]
      tandemPlanning: false
      tandemReview: true
      tandemBuild: protected_patch_tournament
      frontierGate: off
      humanApprovalRequired: false
      maxReviewIterations: 2
      hardCapUsd: 1.5
      finalSmokeTest: false
      riskLabels: []
    live_portfolio:
      priority: 4
      match:
        promptIncludes: [frontier]
      tandemPlanning: false
      tandemReview: true
      tandemBuild: portfolio_tournament
      frontierGate: off
      humanApprovalRequired: false
      maxReviewIterations: 2
      hardCapUsd: 1.5
      finalSmokeTest: false
      riskLabels: []
benchmark:
  enabled: true
  disableProductSurfaces: true
  persistentCrossTaskMemory: false
  maxWallTimeMinutes: 15
  toolPolicy: warn
  outputDirectory: /tmp/bench
  totalBudgetUsd: 8
  maxContextTokensPerStep: 40000
  maxOutputTokensPerStep: 6000
  sampleSize: 12
  profiles: [single_deepseek, tandem_plan_review]
  frontierGates: true
  budgets:
    smallJobHardCapUsd: 0.25
    standardJobHardCapUsd: 0.75
    hardJobHardCapUsd: 1.25
    frontierGateCapUsd: 0.2
    maxRepairLoops: 1
    maxTandemBuildTriggerRate: 0.1
    stopProfileIfAvgCostExceedsUsd: 0.9
    wallTimeRepairGraceMinutes: 10
    retryNonCompleted: 1
  disabledForMicroEval:
    tandemBuild: false
    frontierGates: false
    broadWebAccess: true
    longHorizonRetries: false
  artifacts:
    costLogging: true
    eventLogging: false
    patchExport: true
    contextPackExport: false
    officialEvalOutput: true
roles:
  planner: { kind: planner, provider: local, model: local-ai, systemPromptPath: prompts/planner.md }
  orchestrator: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts/orchestrator.md }
  local-worker: { kind: worker, provider: local, model: local-ai, systemPromptPath: prompts/local-worker.md }
  reviewer: { kind: reviewer, provider: local, model: local-ai, systemPromptPath: prompts/reviewer.md }
  tester: { kind: tester, provider: local, model: local-ai, systemPromptPath: prompts/tester.md }
`
    );

    const config = await loadAppConfig(configPath);

    expect(config.workspaces[0]).toEqual({
      id: "demo",
      label: "Demo",
      path: "/repo/demo",
      isolation: { mode: "worktree", root: "/tmp/trees", cleanup: "never", subagents: "worktree" },
      verification: [
        { label: "pytest", command: "python", args: ["-m", "pytest", "tests/unit"], timeoutMs: 120000 },
        { label: "make", command: "make", args: [], timeoutMs: 600000 }
      ]
    });
    expect(config.pipeline).toEqual(["planner", "orchestrator", "reviewer", "tester"]);
    expect(config.workflow.delegateAgents).toEqual(["local-worker"]);
    expect(config.workflow.maxReviewIterations).toBe(2);
    expect(config.workflow.finalSmokeTest).toBe(true);
    expect(config.workflow.scout).toEqual({ enabled: true, agents: ["local-worker"], maxAgents: 1, synthesisRole: "reviewer", synthesisMaxChars: 5000 });
    expect(config.workflow.planning?.partner).toBe("local-worker");
    expect(config.workflow.planning?.finalGate).toBe("reviewer");
    expect(config.workflow.build?.tandemRole).toBe("local-worker");
    expect(config.workflow.build?.candidateRoles).toEqual(["local-worker"]);
    expect(config.workflow.build?.mode).toBe("policy_triggered");
    expect(config.workflow.build?.candidateExecution).toBe("prompt_only");
    expect(config.workflow.build?.policyPromptIncludes).toEqual(["migration", "security"]);
    expect(config.workflow.build?.policyMinPromptChars).toBe(500);
    expect(config.workflow.review?.finalGate).toBe("reviewer");
    expect(config.workflow.review?.partnerMode).toBe("advisory");
    expect(config.budget).toEqual({ jobSoftCapUsd: 0.5, jobHardCapUsd: 2 });
    expect(config.memory).toEqual({ enabled: true, instructionFiles: ["AGENTS.md"], maxBytes: 65536, failurePatterns: ["Prefer runner-observed validation."] });
    expect(config.workflowProfiles.defaultProfile).toBe("small");
    expect(config.workflowProfiles.profiles.small).toMatchObject({
      tandemPlanning: false,
      tandemReview: false,
      tandemBuild: "off",
      hardCapUsd: 0.25
    });
    expect(config.workflowProfiles.profiles.tournament.tandemBuild).toBe("patch_tournament");
    expect(config.workflowProfiles.profiles.protected.tandemBuild).toBe("protected_patch_tournament");
    expect(config.workflowProfiles.profiles.live_portfolio.tandemBuild).toBe("portfolio_tournament");
    expect(config.loopEngineering).toMatchObject({
      enabled: true,
      github: { organization: "Borge-Labs", projectNumber: 1, allowedRepos: ["Borge-Labs/ai-team"] },
      defaults: { specLevel: "full", executor: "mock", agentProfile: "cheap", humanGate: "before-dev", costCapUsd: 0.75 },
      executors: { externalCommand: { enabled: true, command: "node", args: ["scripts/run-loop.js"] } },
      context: { provider: "both", mfs: { enabled: true, serverUrl: "http://mfs.local" } }
    });
    expect(config.toolPolicy).toBe("warn");
    expect(config.benchmark).toEqual({
      enabled: true,
      disableProductSurfaces: true,
      toolPolicy: "warn",
      persistentCrossTaskMemory: false,
      maxWallTimeMinutes: 15,
      outputDirectory: "/tmp/bench",
      totalBudgetUsd: 8,
      maxContextTokensPerStep: 40000,
      maxOutputTokensPerStep: 6000,
      sampleSize: 12,
      profiles: ["single_deepseek", "tandem_plan_review"],
      frontierGates: true,
      budgets: {
        smallJobHardCapUsd: 0.25,
        standardJobHardCapUsd: 0.75,
        hardJobHardCapUsd: 1.25,
        frontierGateCapUsd: 0.2,
        maxRepairLoops: 1,
        maxTandemBuildTriggerRate: 0.1,
        stopProfileIfAvgCostExceedsUsd: 0.9,
        wallTimeRepairGraceMinutes: 10,
        retryNonCompleted: 1
      },
      disabledForMicroEval: {
        tandemBuild: false,
        frontierGates: false,
        broadWebAccess: true,
        longHorizonRetries: false
      },
      artifacts: {
        costLogging: true,
        eventLogging: false,
        patchExport: true,
        contextPackExport: false,
        officialEvalOutput: true
      }
    });
    expect(config.roles.orchestrator.systemPrompt).toContain("orchestrator prompt");
    expect(config.hooks["pipeline.completed"][0].command).toBe("echo done");
    expect(config.mcp.servers.docs.command).toBe("node");
    expect(config.mcp.servers.web_research.url).toBe("http://web-research-mcp.example.invalid:3000/mcp");
    expect(config.mcp.servers.web_research.timeoutSeconds).toBe(12);
    expect(config.slashCommands[0]).toEqual({ name: "fix-ci", description: "Fix CI", prompt: "Fix CI using {{args}}" });
    expect(config.routing.rules[0].model).toBe("tiny");
    expect(config.github.enabled).toBe(true);
  });

  it("rejects reserved and duplicate workspace ids", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-workspace-ids-"));
    await mkdir(join(dir, "prompts"));
    await writeFile(join(dir, "prompts", "orchestrator.md"), "Build safely.");
    const configPath = join(dir, "config.yaml");
    const configWith = (workspaces: string) => `
workspaceRoot:
  path: /workspaces
workspaces:
${workspaces}
pipeline: [orchestrator]
roles:
  orchestrator:
    kind: orchestrator
    provider: mock
    model: mock
    systemPromptPath: prompts/orchestrator.md
`;

    for (const reservedId of ["root", "auto", "__auto__", "github:owner/repo", "multi:session-1"]) {
      await writeFile(configPath, configWith(`  - id: ${reservedId}\n    label: Collision\n    path: /tmp/collision`));
      await expect(loadAppConfig(configPath)).rejects.toThrow(
        `config.workspaces[0].id "${reservedId}" is reserved for internal workspace routing`
      );
    }

    await writeFile(configPath, configWith("  - id: demo\n    label: One\n    path: /tmp/one\n  - id: demo\n    label: Two\n    path: /tmp/two"));
    await expect(loadAppConfig(configPath)).rejects.toThrow("config.workspaces[1].id duplicates workspace id: demo");
  });

  it("uses a safe provider-neutral linear profile when workflowProfiles is omitted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-default-profile-"));
    await mkdir(join(dir, "prompts"));
    for (const role of ["planner", "orchestrator", "reviewer"]) {
      await writeFile(join(dir, "prompts", `${role}.md`), `${role} safely.`);
    }
    const configPath = join(dir, "config.yaml");
    await writeFile(configPath, `
pipeline: [planner, orchestrator, reviewer]
workflow:
  planner: planner
  orchestrator: orchestrator
  reviewer: reviewer
  planning:
    enabled: true
    primary: planner
roles:
  planner:
    kind: planner
    provider: example
    model: planner
    systemPromptPath: prompts/planner.md
  orchestrator:
    kind: orchestrator
    provider: example
    model: builder
    systemPromptPath: prompts/orchestrator.md
  reviewer:
    kind: reviewer
    provider: example
    model: reviewer
    systemPromptPath: prompts/reviewer.md
`);

    const config = await loadAppConfig(configPath);

    expect(config.workflowProfiles).toMatchObject({ enabled: false, defaultProfile: "default" });
    expect(config.workflowProfiles.profiles.default).toMatchObject({
      tandemPlanning: false,
      tandemReview: false,
      tandemBuild: "off",
      frontierGate: "off",
      hardCapUsd: null
    });
    expect(config.workflow.planning?.enabled).toBe(true);
  });

  it("defaults model-triggered build candidate execution to adaptive", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-defaults-"));
    await mkdir(join(dir, "prompts"));
    for (const name of ["planner", "orchestrator", "candidate", "reviewer"]) {
      await writeFile(join(dir, "prompts", `${name}.md`), `${name} prompt`);
    }
    const configPath = join(dir, "config.yaml");
    await writeFile(
      configPath,
      `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
pipeline: [planner, orchestrator, reviewer]
workflow:
  planner: planner
  orchestrator: orchestrator
  reviewer: reviewer
  build:
    mode: model_triggered
    tandemRole: candidate
roles:
  planner: { kind: planner, provider: local, model: local-ai, systemPromptPath: prompts/planner.md }
  orchestrator: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts/orchestrator.md }
  candidate: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts/candidate.md }
  reviewer: { kind: reviewer, provider: local, model: local-ai, systemPromptPath: prompts/reviewer.md }
`
    );

    const config = await loadAppConfig(configPath);

    expect(config.workflow.build?.candidateExecution).toBe("adaptive");
  });

  it("accepts protected patch tournament build mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-protected-tournament-"));
    await mkdir(join(dir, "prompts"));
    for (const name of ["planner", "orchestrator", "candidate", "reviewer"]) {
      await writeFile(join(dir, "prompts", `${name}.md`), `${name} prompt`);
    }
    const configPath = join(dir, "config.yaml");
    await writeFile(
      configPath,
      `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
pipeline: [planner, orchestrator, reviewer]
workflow:
  planner: planner
  orchestrator: orchestrator
  reviewer: reviewer
  build:
    mode: protected_patch_tournament
    tandemRole: candidate
roles:
  planner: { kind: planner, provider: local, model: local-ai, systemPromptPath: prompts/planner.md }
  orchestrator: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts/orchestrator.md }
  candidate: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts/candidate.md }
  reviewer: { kind: reviewer, provider: local, model: local-ai, systemPromptPath: prompts/reviewer.md }
`
    );

    const config = await loadAppConfig(configPath);

    expect(config.workflow.build?.mode).toBe("protected_patch_tournament");
    expect(config.workflow.build?.candidateExecution).toBe("enabled");
  });

  it("accepts portfolio tournament build mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-portfolio-tournament-"));
    await mkdir(join(dir, "prompts"));
    for (const name of ["planner", "orchestrator", "candidate", "reviewer"]) {
      await writeFile(join(dir, "prompts", `${name}.md`), `${name} prompt`);
    }
    const configPath = join(dir, "config.yaml");
    await writeFile(
      configPath,
      `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
pipeline: [planner, orchestrator, reviewer]
workflow:
  planner: planner
  orchestrator: orchestrator
  reviewer: reviewer
  build:
    mode: portfolio_tournament
    tandemRole: candidate
roles:
  planner: { kind: planner, provider: local, model: local-ai, systemPromptPath: prompts/planner.md }
  orchestrator: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts/orchestrator.md }
  candidate: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts/candidate.md }
  reviewer: { kind: reviewer, provider: local, model: local-ai, systemPromptPath: prompts/reviewer.md }
`
    );

    const config = await loadAppConfig(configPath);

    expect(config.workflow.build?.mode).toBe("portfolio_tournament");
    expect(config.workflow.build?.candidateExecution).toBe("enabled");
  });

  it("lets environment variables override role and routing base URLs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-env-"));
    await mkdir(join(dir, "prompts"));
    for (const role of ["planner", "orchestrator", "reviewer"]) {
      await writeFile(join(dir, "prompts", `${role}.md`), `${role} prompt`);
    }
    const configPath = join(dir, "config.yaml");
    await writeFile(
      configPath,
      `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
pipeline: [planner, orchestrator, reviewer]
routing:
  rules:
    - role: reviewer
      provider: local
      model: local-ai
      baseUrl: http://route-localhost/v1
      baseUrlEnv: AI_DEV_TEAM_TEST_ROUTE_BASE_URL
roles:
  planner:
    kind: planner
    provider: local
    model: local-ai
    baseUrl: http://localhost:8080/v1
    baseUrlEnv: AI_DEV_TEAM_TEST_LOCAL_BASE_URL
    systemPromptPath: prompts/planner.md
  orchestrator:
    kind: orchestrator
    provider: local
    model: local-ai
    baseUrl: http://localhost:8080/v1
    baseUrlEnv: AI_DEV_TEAM_TEST_MISSING_BASE_URL
    systemPromptPath: prompts/orchestrator.md
  reviewer:
    kind: reviewer
    provider: local
    model: local-ai
    baseUrl: http://localhost:8080/v1
    systemPromptPath: prompts/reviewer.md
`
    );
    const previousRole = process.env.AI_DEV_TEAM_TEST_LOCAL_BASE_URL;
    const previousRoute = process.env.AI_DEV_TEAM_TEST_ROUTE_BASE_URL;
    const previousMissing = process.env.AI_DEV_TEAM_TEST_MISSING_BASE_URL;
    process.env.AI_DEV_TEAM_TEST_LOCAL_BASE_URL = "http://local-ai-service:8080/v1";
    process.env.AI_DEV_TEAM_TEST_ROUTE_BASE_URL = "http://route-service:8080/v1";
    delete process.env.AI_DEV_TEAM_TEST_MISSING_BASE_URL;

    try {
      const config = await loadAppConfig(configPath);

      expect(config.roles.planner.baseUrl).toBe("http://local-ai-service:8080/v1");
      expect(config.roles.planner.baseUrlEnv).toBe("AI_DEV_TEAM_TEST_LOCAL_BASE_URL");
      expect(config.roles.orchestrator.baseUrl).toBe("http://localhost:8080/v1");
      expect(config.routing.rules[0].baseUrl).toBe("http://route-service:8080/v1");
      expect(config.routing.rules[0].baseUrlEnv).toBe("AI_DEV_TEAM_TEST_ROUTE_BASE_URL");
    } finally {
      restoreEnv("AI_DEV_TEAM_TEST_LOCAL_BASE_URL", previousRole);
      restoreEnv("AI_DEV_TEAM_TEST_ROUTE_BASE_URL", previousRoute);
      restoreEnv("AI_DEV_TEAM_TEST_MISSING_BASE_URL", previousMissing);
    }
  });

  describe("visualVerification", () => {
    it("defaults to disabled (absent key)", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-visual-"));
      await mkdir(join(dir, "prompts"));
      for (const role of ["planner", "orchestrator", "reviewer"]) {
        await writeFile(join(dir, "prompts", `${role}.md`), `${role} prompt`);
      }
      const configPath = join(dir, "config.yaml");
      await writeFile(configPath, `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
pipeline: [planner, orchestrator, reviewer]
roles:
  planner:
    kind: planner
    provider: local
    model: local-ai
    systemPromptPath: prompts/planner.md
  orchestrator:
    kind: orchestrator
    provider: local
    model: local-ai
    systemPromptPath: prompts/orchestrator.md
  reviewer:
    kind: reviewer
    provider: local
    model: local-ai
    systemPromptPath: prompts/reviewer.md
`);
      const config = await loadAppConfig(configPath);
      expect(config.workflow.visualVerification).toBeUndefined();
    });

    it("parses explicit visual config with defaults filled", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-visual-"));
      await mkdir(join(dir, "prompts"));
      for (const role of ["planner", "orchestrator", "reviewer"]) {
        await writeFile(join(dir, "prompts", `${role}.md`), `${role} prompt`);
      }
      const configPath = join(dir, "config.yaml");
      await writeFile(configPath, `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
pipeline: [planner, orchestrator, reviewer]
workflow:
  visualVerification:
    enabled: true
    mode: required
    routes: ["/", "/login"]
roles:
  planner:
    kind: planner
    provider: local
    model: local-ai
    systemPromptPath: prompts/planner.md
  orchestrator:
    kind: orchestrator
    provider: local
    model: local-ai
    systemPromptPath: prompts/orchestrator.md
  reviewer:
    kind: reviewer
    provider: local
    model: local-ai
    systemPromptPath: prompts/reviewer.md
`);
      const config = await loadAppConfig(configPath);
      expect(config.workflow.visualVerification).toBeDefined();
      expect(config.workflow.visualVerification!.enabled).toBe(true);
      expect(config.workflow.visualVerification!.mode).toBe("required");
      expect(config.workflow.visualVerification!.routes).toEqual(["/", "/login"]);
      expect(config.workflow.visualVerification!.viewports).toEqual([
        { id: "mobile", label: "Mobile", width: 390, height: 844 },
        { id: "desktop", label: "Desktop", width: 1280, height: 800 }
      ]);
      expect(config.workflow.visualVerification!.readyTimeoutMs).toBe(30_000);
      expect(config.workflow.visualVerification!.baseUrl).toBe("http://127.0.0.1");
    });

    it("rejects invalid mode", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-visual-"));
      await mkdir(join(dir, "prompts"));
      for (const role of ["planner", "orchestrator", "reviewer"]) {
        await writeFile(join(dir, "prompts", `${role}.md`), `${role} prompt`);
      }
      const configPath = join(dir, "config.yaml");
      await writeFile(configPath, `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
pipeline: [planner, orchestrator, reviewer]
workflow:
  visualVerification:
    enabled: true
    mode: invalid
roles:
  planner:
    kind: planner
    provider: local
    model: local-ai
    systemPromptPath: prompts/planner.md
  orchestrator:
    kind: orchestrator
    provider: local
    model: local-ai
    systemPromptPath: prompts/orchestrator.md
  reviewer:
    kind: reviewer
    provider: local
    model: local-ai
    systemPromptPath: prompts/reviewer.md
`);
      await expect(loadAppConfig(configPath)).rejects.toThrow("mode");
    });

    it("rejects empty routes", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-visual-"));
      await mkdir(join(dir, "prompts"));
      for (const role of ["planner", "orchestrator", "reviewer"]) {
        await writeFile(join(dir, "prompts", `${role}.md`), `${role} prompt`);
      }
      const configPath = join(dir, "config.yaml");
      await writeFile(configPath, `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
pipeline: [planner, orchestrator, reviewer]
workflow:
  visualVerification:
    enabled: true
    routes: []
roles:
  planner:
    kind: planner
    provider: local
    model: local-ai
    systemPromptPath: prompts/planner.md
  orchestrator:
    kind: orchestrator
    provider: local
    model: local-ai
    systemPromptPath: prompts/orchestrator.md
  reviewer:
    kind: reviewer
    provider: local
    model: local-ai
    systemPromptPath: prompts/reviewer.md
`);
      await expect(loadAppConfig(configPath)).rejects.toThrow("routes");
    });

    it("merges workspace override over workflow", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-visual-"));
      await mkdir(join(dir, "prompts"));
      for (const role of ["planner", "orchestrator", "reviewer"]) {
        await writeFile(join(dir, "prompts", `${role}.md`), `${role} prompt`);
      }
      const configPath = join(dir, "config.yaml");
      await writeFile(configPath, `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
    visualVerification:
      enabled: true
      routes: ["/dashboard"]
pipeline: [planner, orchestrator, reviewer]
workflow:
  visualVerification:
    enabled: false
    routes: ["/"]
roles:
  planner:
    kind: planner
    provider: local
    model: local-ai
    systemPromptPath: prompts/planner.md
  orchestrator:
    kind: orchestrator
    provider: local
    model: local-ai
    systemPromptPath: prompts/orchestrator.md
  reviewer:
    kind: reviewer
    provider: local
    model: local-ai
    systemPromptPath: prompts/reviewer.md
`);
      const config = await loadAppConfig(configPath);
      expect(config.workspaces[0].visualVerification).toBeDefined();
      expect(config.workspaces[0].visualVerification!.enabled).toBe(true);
      expect(config.workspaces[0].visualVerification!.routes).toEqual(["/dashboard"]);
    });
  });
});

describe("config overlay merge", () => {
  it("deepMergeConfig merges nested objects, replaces scalars and arrays", () => {
    const merged = deepMergeConfig(
      { workflow: { planner: "a", build: { mode: "x", roles: ["p"] } }, keep: 1 },
      { workflow: { planner: "b", build: { roles: ["q", "r"] } } }
    );
    expect(merged).toEqual({
      workflow: { planner: "b", build: { mode: "x", roles: ["q", "r"] } },
      keep: 1
    });
  });

  it("AI_DEV_TEAM_CONFIG_OVERLAY overrides only the named fields of the base", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-config-overlay-"));
    await mkdir(join(dir, "prompts"));
    for (const role of ["planner", "orchestrator", "reviewer"]) {
      await writeFile(join(dir, "prompts", `${role}.md`), `${role} prompt`);
    }
    const basePath = join(dir, "base.yaml");
    await writeFile(basePath, `
workspaces:
  - id: demo
    label: Demo
    path: /repo/demo
pipeline: [planner, orchestrator, reviewer]
workflow:
  planner: planner
  orchestrator: orchestrator
  reviewer: reviewer
  maxReviewIterations: 2
toolPolicy: strict
roles:
  planner: { kind: planner, provider: local, model: local-ai, systemPromptPath: prompts/planner.md }
  orchestrator: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts/orchestrator.md }
  reviewer: { kind: reviewer, provider: local, model: local-ai, systemPromptPath: prompts/reviewer.md }
`);
    // The bench-style overlay: change only what is strictly different.
    const overlayPath = join(dir, "bench-overlay.yaml");
    await writeFile(overlayPath, `
toolPolicy: warn
benchmark:
  enabled: true
  outputDirectory: /tmp/bench
`);
    const previous = process.env.AI_DEV_TEAM_CONFIG_OVERLAY;
    process.env.AI_DEV_TEAM_CONFIG_OVERLAY = overlayPath;
    try {
      const config = await loadAppConfig(basePath);
      // overlay-changed:
      expect(config.toolPolicy).toBe("warn");
      expect(config.benchmark.enabled).toBe(true);
      expect(config.benchmark.outputDirectory).toBe("/tmp/bench");
      // base-preserved (NOT in the overlay -> cannot drift):
      expect(config.workflow.reviewer).toBe("reviewer");
      expect(config.workflow.maxReviewIterations).toBe(2);
      expect(config.pipeline).toEqual(["planner", "orchestrator", "reviewer"]);
    } finally {
      restoreEnv("AI_DEV_TEAM_CONFIG_OVERLAY", previous);
    }
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function defaultBenchmarkBudgets() {
  return {
    smallJobHardCapUsd: 0.5,
    standardJobHardCapUsd: 1.5,
    hardJobHardCapUsd: 3,
    frontierGateCapUsd: 0.5,
    maxRepairLoops: 2,
    maxTandemBuildTriggerRate: 0.25,
    stopProfileIfAvgCostExceedsUsd: 2,
    wallTimeRepairGraceMinutes: 0,
    retryNonCompleted: 0
  };
}

function defaultBenchmarkDisabled() {
  return {
    tandemBuild: true,
    frontierGates: true,
    broadWebAccess: true,
    longHorizonRetries: true
  };
}

function defaultBenchmarkArtifacts() {
  return {
    costLogging: true,
    eventLogging: true,
    patchExport: true,
    contextPackExport: true,
    officialEvalOutput: true
  };
}
