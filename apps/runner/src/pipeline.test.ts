import { execFile } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryJobStore, loadAppConfig, type AppConfig, type CodingEngine, type EngineEvent, type EngineRunInput, type EngineRunResult } from "@borge-labs/ai-dev-team-core";
import { MockEngine } from "@borge-labs/ai-dev-team-pi-engine";
import { acceptanceTestFocus, detectAcceptanceProfile, excludeReproPathFromGit, decisiveTournamentWinner, engineStepGuardProfile, githubFullNameFromRemote, parseAdvisoryReviewDecision, parseChatIntent, parseDelegationRequests, parseGateStatus, parsePatchTournamentDecision, parsePatchTournamentRequest, parseReviewStatus, parseScoutCoverage, parseScoutSynthesisArtifact, patchTournamentValidationCommands, portfolioTournamentGate, publicationGateOpen, renderScoutSynthesisArtifactForBuilder, runPipeline, selectWorkflowProfile, type PatchTournamentValidationReport, type PatchTournamentValidationResult } from "./pipeline.js";

const execFileAsync = promisify(execFile);

describe("runPipeline", () => {
  let origToolPolicy: string | undefined;

  beforeAll(() => {
    // Stash and clear so tests expecting default (non-sandboxed) behavior
    // are not polluted by a shell-level AI_DEV_TEAM_TOOL_POLICY=sandboxed.
    origToolPolicy = process.env.AI_DEV_TEAM_TOOL_POLICY;
    delete process.env.AI_DEV_TEAM_TOOL_POLICY;
  });

  afterAll(() => {
    if (origToolPolicy) process.env.AI_DEV_TEAM_TOOL_POLICY = origToolPolicy;
    else delete process.env.AI_DEV_TEAM_TOOL_POLICY;
  });

  it("runs orchestrator-owned sessions and records events", async () => {
    const config: AppConfig = {
      ...appConfigDefaults(),
      configPath: "memory",
      workspaces: [{ id: "demo", label: "Demo", path: "/tmp/demo" }],
      pipeline: ["planner", "orchestrator", "reviewer", "tester"],
      workflow: {
        planner: "planner",
        orchestrator: "orchestrator",
        reviewer: "reviewer",
        tester: "tester",
        delegateAgents: ["local-worker"],
        maxDelegationsPerPass: 4,
        maxReviewIterations: 3
      },
      roles: {
        planner: role("planner", "planner"),
        orchestrator: role("orchestrator", "orchestrator"),
        "local-worker": role("local-worker", "worker"),
        reviewer: role("reviewer", "reviewer"),
        tester: role("tester", "tester")
      }
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new MockEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    expect(completed?.steps.map((step) => step.status)).toEqual(["skipped", "completed", "completed", "skipped"]);
    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "session.owner.selected")?.payload.owner).toBe("orchestrator");
    expect(events.map((event) => event.type)).toContain("pipeline.completed");
    expect(events.map((event) => event.type)).toContain("tester.skipped");
    expect(events.map((event) => event.type)).toContain("verification.skipped");
    const completedRoles = events.filter((event) => event.type === "step.completed").map((event) => event.role);
    expect(completedRoles).not.toContain("tester");
    const verificationIndex = events.findIndex((event) => event.type === "verification.skipped");
    const reviewerIndex = events.findIndex((event) => event.type === "step.start" && event.role === "reviewer");
    expect(verificationIndex).toBeGreaterThan(-1);
    expect(reviewerIndex).toBeGreaterThan(verificationIndex);
  });

  it("does not run a model final-smoke tester after deterministic verification", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer", "tester"]);
    config.workflow.tester = "tester";
    config.workflow.finalSmokeTest = true;
    config.roles.tester = role("tester", "tester");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new MockEngine());

    const events = await store.listEvents(job.job.id);
    expect(events.filter((event) => event.type === "step.start" && event.role === "tester")).toHaveLength(0);
    expect(events.map((event) => event.type)).toContain("verification.final_smoke.skipped");
  });

  it("runs configured implementation scouts before the primary build pass", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-scout-"));
    await execFileAsync("git", ["init"], { cwd: dir });
    await writeFile(join(dir, "README.md"), "demo\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"], ["deepseek-flash-worker"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", root: join(dir, ".worktrees"), cleanup: "always", subagents: "shared" };
    config.workflow.scout = { enabled: true, agents: ["deepseek-flash-worker"], maxAgents: 1, synthesisMaxChars: 6000 };
    config.roles["deepseek-flash-worker"] = { ...role("deepseek-flash-worker", "worker"), provider: "deepseek", model: "deepseek-v4-flash" };
    const engine = new ImplementationScoutEngine();
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, engine);

    expect(engine.orchestratorSawScout).toBe(true);
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("implementation.scout.started");
    expect(events.map((event) => event.type)).toContain("subagent.workspace.prepared");
    const scoutIndex = events.findIndex((event) => event.type === "implementation.scout.completed");
    const implementationIndex = events.findIndex((event) => event.type === "step.start" && event.role === "orchestrator" && event.payload.purpose === "implementation");
    expect(scoutIndex).toBeGreaterThan(-1);
    expect(implementationIndex).toBeGreaterThan(scoutIndex);
  });

  it("synthesizes parallel implementation scout reports before the primary build pass", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-scout-synthesis-"));
    await execFileAsync("git", ["init"], { cwd: dir });
    await writeFile(join(dir, "README.md"), "demo\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"], ["deepseek-flash-worker", "qwen-worker"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", root: join(dir, ".worktrees"), cleanup: "always", subagents: "shared" };
    config.workflow.scout = {
      enabled: true,
      agents: ["deepseek-flash-worker", "qwen-worker"],
      maxAgents: 2,
      synthesisRole: "scout-synthesizer",
      synthesisMaxChars: 6000
    };
    config.roles["deepseek-flash-worker"] = { ...role("deepseek-flash-worker", "worker"), provider: "deepseek", model: "deepseek-v4-flash" };
    config.roles["qwen-worker"] = { ...role("qwen-worker", "worker"), provider: "openrouter", model: "qwen/qwen3.7-plus" };
    config.roles["scout-synthesizer"] = { ...role("scout-synthesizer", "reviewer"), provider: "deepseek", model: "deepseek-v4-flash" };
    const engine = new ImplementationScoutSynthesisEngine();
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, engine);

    expect(engine.synthesizerSawBothScouts).toBe(true);
    expect(engine.scoutPrompts.some((prompt) => prompt.includes("root cause, control flow"))).toBe(true);
    expect(engine.scoutPrompts.some((prompt) => prompt.includes("focused repro/test design"))).toBe(true);
    expect(engine.synthesisPrompt).toContain("Do not collapse plausible competing fixes into one winner");
    expect(engine.synthesisPrompt).toContain("SCOUT_SYNTHESIS_JSON");
    expect(engine.synthesisPrompt).toContain("hidden-test risk");
    expect(engine.orchestratorSawSynthesis).toBe(true);
    expect(engine.orchestratorPrompt).toContain("SCOUT_SYNTHESIS");
    expect(engine.orchestratorPrompt).toContain("Likely Files:");
    expect(engine.orchestratorPrompt).toContain("src/parser.ts");
    expect(engine.orchestratorPrompt).toContain("hidden offset risk");
    expect(engine.orchestratorPrompt).not.toContain("SCOUT_SYNTHESIS_JSON");
    expect(engine.orchestratorSawRawScout).toBe(false);
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("implementation.scout.synthesis.completed");
    const completed = events.find((event) => event.type === "implementation.scout.completed");
    const synthesis = completed?.payload.synthesis as { role?: string; artifactValid?: boolean } | null | undefined;
    expect(synthesis?.role).toBe("scout-synthesizer");
    expect(synthesis?.artifactValid).toBe(true);
  });

  it("runs orchestrator fixes until reviewer marks clean", async () => {
    const config: AppConfig = {
      ...appConfigDefaults(),
      configPath: "memory",
      workspaces: [{ id: "demo", label: "Demo", path: "/tmp/demo" }],
      pipeline: ["planner", "orchestrator", "reviewer"],
      workflow: {
        planner: "planner",
        orchestrator: "orchestrator",
        reviewer: "reviewer",
        delegateAgents: [],
        maxDelegationsPerPass: 4,
        maxReviewIterations: 3
      },
      roles: {
        planner: role("planner", "planner"),
        orchestrator: role("orchestrator", "orchestrator"),
        reviewer: role("reviewer", "reviewer")
      }
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new NeedsFixThenCleanEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    expect(completed?.steps.filter((step) => step.role === "orchestrator")).toHaveLength(2);
    expect(completed?.steps.filter((step) => step.role === "reviewer")).toHaveLength(2);
  });

  it("delivers best-effort (completed) when review never passes but verification is green", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflow.maxReviewIterations = 1;
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new NeedsFixThenCleanEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).not.toContain("pipeline.failed");
    const terminal = events.find((event) => event.type === "pipeline.completed");
    expect(terminal?.payload.lastReviewStatus).toBe("needs_fix");
    expect(terminal?.payload.reviewFindingsAccepted).toBe(true);
  });

  it("still hard-fails on review exhaustion when deliverBestEffortOnReviewExhaustion is disabled", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflow.maxReviewIterations = 1;
    config.workflow.deliverBestEffortOnReviewExhaustion = false;
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new NeedsFixThenCleanEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("failed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("pipeline.failed");
  });

  it("completes benchmark jobs with skipped verification and review findings", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.benchmark.enabled = true;
    config.workflow.maxReviewIterations = 1;
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Benchmark instance", prompt: "Benchmark instance: demo" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new NeedsFixThenCleanEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("verification.skipped");
    expect(events.map((event) => event.type)).not.toContain("pipeline.failed");
    const terminal = events.find((event) => event.type === "pipeline.completed");
    expect(terminal?.message).toContain("best-effort");
    expect(terminal?.payload.lastReviewStatus).toBe("needs_fix");
    expect(terminal?.payload.reviewFindingsAccepted).toBe(true);
  });

  it("completes benchmark jobs after build when repair loops are disabled", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.benchmark.enabled = true;
    config.benchmark.budgets.maxRepairLoops = 0;
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Benchmark instance", prompt: "Benchmark instance: demo" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new MockEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("verification.skipped");
    expect(events.some((event) => event.type === "step.start" && event.role === "reviewer")).toBe(false);
    const terminal = events.find((event) => event.type === "pipeline.completed");
    expect(terminal?.message).toContain("after build");
    expect(terminal?.payload.reviewSkippedForBenchmark).toBe(true);
  });

  it("delivers queued user messages into the active engine run", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );
    await store.appendEvent({ jobId: job.job.id, type: "user.message", message: "Also update the docs." });

    await runPipeline(store, config, job, new MockEngine());

    const events = await store.listEvents(job.job.id);
    expect(events.some((event) => event.type === "user.message.delivered")).toBe(true);
  });

  it("synthesizes review-only tandem reports with the orchestrator", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflow.review = { partner: "reviewer-mimo", partnerMode: "blocking", finalGateMaxRetries: 0 };
    config.roles["reviewer-mimo"] = role("reviewer-mimo", "reviewer");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Review repo", prompt: "Review repository health", mode: "review" },
      config.workspaces[0],
      config.pipeline
    );
    const engine = new ReviewSynthesisEngine();

    await runPipeline(store, config, job, engine);

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    expect(completed?.steps.find((step) => step.role === "orchestrator")?.status).toBe("completed");
    expect(completed?.steps.find((step) => step.role === "reviewer")?.status).toBe("completed");
    expect(completed?.steps.find((step) => step.role === "reviewer-mimo")?.status).toBe("completed");
    const synthesisPrompt = engine.prompts.find((prompt) => prompt.includes("review-synthesis")) ?? "";
    expect(synthesisPrompt).toContain("Do not edit files");
    expect(synthesisPrompt).toContain("external verification");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("review.synthesis.completed");
    const status = events.find((event) => event.type === "review.status");
    expect(status?.payload.summary).toContain("Synthesized report");
    expect(status?.payload.status).toBe("needs_fix");
  });

  it("lets the review orchestrator delegate bounded work before Pro reviewers", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"], ["local-worker", "deepseek-flash-worker", "mimo-cheap-worker"]);
    config.workflow.review = { partner: "reviewer-mimo", partnerMode: "blocking", finalGateMaxRetries: 0 };
    config.workflow.maxDelegationsPerPass = 2;
    config.roles["reviewer-mimo"] = role("reviewer-mimo", "reviewer");
    config.roles["deepseek-flash-worker"] = { ...role("deepseek-flash-worker", "worker"), provider: "deepseek", model: "deepseek-v4-flash" };
    config.roles["mimo-cheap-worker"] = { ...role("mimo-cheap-worker", "worker"), provider: "xiaomi", model: "mimo-v2.5" };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Review repo", prompt: "Review repository health", mode: "review" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new ReviewDelegatingSynthesisEngine());

    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("review.orchestrator.started");
    expect(events.map((event) => event.type)).toContain("review.orchestrator.completed");
    expect(events.map((event) => event.type)).not.toContain("review.scout.started");
    const subagents = events.filter((event) => event.type === "subagent.started").map((event) => event.role);
    expect(subagents).toHaveLength(2);
    expect(subagents).toContain("local-worker");
    expect(subagents).toContain("deepseek-flash-worker");
    const firstReviewerIndex = events.findIndex((event) => event.type === "step.start" && event.role === "reviewer");
    const orchestratorCompleteIndex = events.findIndex((event) => event.type === "review.orchestrator.completed");
    expect(orchestratorCompleteIndex).toBeGreaterThan(-1);
    expect(firstReviewerIndex).toBeGreaterThan(orchestratorCompleteIndex);
  });

  it("lets Pro reviewers delegate bounded evidence checks to cheap workers", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"], ["local-worker"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Review repo", prompt: "Review repository health", mode: "review" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new ReviewerDelegatingEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    const subagents = events.filter((event) => event.type === "subagent.started").map((event) => event.role);
    expect(subagents).toContain("local-worker");
    const reviewStep = events.find((event) => event.type === "step.completed" && event.role === "reviewer");
    expect(reviewStep?.payload.purpose).toBe("review-1");
    const metrics = events.find((event) => event.type === "pipeline.metrics")?.payload.metrics as Record<string, unknown> | undefined;
    expect(metrics?.delegateCount).toBe(1);
  });

  it("routes a markerless tandem review to needs_fix without a retry (orchestrator judges)", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflow.review = { partner: "reviewer-mimo", partnerMode: "blocking", finalGateMaxRetries: 0 };
    config.roles["reviewer-mimo"] = role("reviewer-mimo", "reviewer");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Review repo", prompt: "Review repository health", mode: "review" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new UnmarkedMimoReviewEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("review.output.unusable");
    // No retry: the markerless review is surfaced as needs_fix in a single call, not re-run.
    const mimoSteps = completed?.steps.filter((step) => step.role === "reviewer-mimo") ?? [];
    expect(mimoSteps).toHaveLength(1);
    const tandem = events.find((event) => event.type === "review.tandem.status");
    expect(tandem?.payload.reviews).toContainEqual(expect.objectContaining({ role: "reviewer-mimo", status: "needs_fix" }));
  });

  it("does not fail review-only jobs when an optional review delegate is blocked", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"], ["local-worker", "mimo-cheap-worker"]);
    config.workflow.review = { partner: "reviewer-mimo", partnerMode: "blocking", finalGateMaxRetries: 0 };
    config.roles["reviewer-mimo"] = role("reviewer-mimo", "reviewer");
    config.roles["mimo-cheap-worker"] = { ...role("mimo-cheap-worker", "worker"), provider: "xiaomi", model: "mimo-v2.5" };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Review repo", prompt: "Review repository health", mode: "review" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new ScoutPolicyBlockEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("tool.policy.blocked");
    expect(events.map((event) => event.type)).toContain("subagent.failed");
    expect(events.map((event) => event.type)).toContain("review.status");
  });

  it("guards looping review delegates without failing the parent review job", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"], ["mimo-cheap-worker"]);
    config.workflow.review = { partner: "reviewer-mimo", partnerMode: "blocking", finalGateMaxRetries: 0 };
    config.roles["reviewer-mimo"] = role("reviewer-mimo", "reviewer");
    config.roles["mimo-cheap-worker"] = { ...role("mimo-cheap-worker", "worker"), provider: "xiaomi", model: "mimo-v2.5" };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Review repo", prompt: "Review repository health", mode: "review" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new LoopingScoutEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("step.guard.aborted");
    expect(events.map((event) => event.type)).toContain("review.status");
  });

  it("guards looping implementation delegates without failing the parent implementation job", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"], ["mimo-cheap-worker"]);
    config.roles["mimo-cheap-worker"] = { ...role("mimo-cheap-worker", "worker"), provider: "xiaomi", model: "mimo-v2.5" };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new LoopingImplementationDelegateEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("step.guard.aborted");
    expect(events.map((event) => event.type)).toContain("subagent.failed");
    expect(events.find((event) => event.type === "step.guard.aborted")?.message).toContain("repeated-output guard");
    expect(events.map((event) => event.type)).toContain("pipeline.completed");
  });

  it("aborts a running engine step when the job is marked aborted", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    const running = runPipeline(store, config, job, new AbortAwareEngine());
    await waitForEvent(store, job.job.id, "message");
    await store.updateJobStatus(job.job.id, "aborted", { currentStep: null, errorMessage: "Aborted by user" });
    await running;

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("aborted");
    expect(completed?.steps.find((step) => step.role === "planner")?.status).toBe("skipped");
    expect(completed?.steps.find((step) => step.role === "orchestrator")?.status).toBe("aborted");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("engine.aborted");
    expect(events.map((event) => event.type)).toContain("step.aborted");
    expect(events.map((event) => event.type)).toContain("pipeline.aborted");
  });

  it("does not resurrect an abort that wins the terminal completion race", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new AbortBeforeCompletionStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new MockEngine());

    expect((await store.getJob(job.job.id))?.job.status).toBe("aborted");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("pipeline.aborted");
    expect(events.map((event) => event.type)).not.toContain("pipeline.completed");
  });

  it("closes the publication gate when status changes after the completed re-read", async () => {
    const config = testConfig(["planner"]);
    const store = new AbortDuringPublicationGateStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Publish", prompt: "Publish" },
      config.workspaces[0],
      config.pipeline
    );
    await store.transitionJobStatus(job.job.id, "queued", "running");
    await store.transitionJobStatus(job.job.id, "running", "completed");

    expect(await publicationGateOpen(store, job.job.id)).toBe(false);
    expect((await store.getJob(job.job.id))?.job.status).toBe("aborted");
  });

  it("passes a delegate runner to orchestrator engines", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"], ["local-worker"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new ToolDelegatingEngine());

    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("subagent.started");
    expect(events.map((event) => event.type)).toContain("subagent.completed");
  });

  it("runs contract delegate requests in parallel", async () => {
    const engine = new ParallelDelegatingEngine();
    const config = testConfig(["planner", "orchestrator", "reviewer"], ["local-worker", "test-worker"]);
    config.roles["test-worker"] = { ...config.roles["test-worker"], provider: "deepseek", model: "deepseek-v4-flash" };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, engine);

    expect(engine.maxActiveWorkers).toBeGreaterThan(1);
  });

  it("runs only one local delegate per orchestrator pass", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"], ["local-worker", "test-worker"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new TwoLocalDelegatesEngine());

    const events = await store.listEvents(job.job.id);
    const subagents = events.filter((event) => event.type === "subagent.started").map((event) => event.role);
    expect(subagents).toEqual(["local-worker"]);
    const skipped = events.find((event) => event.type === "delegation.skipped");
    expect(skipped?.role).toBe("test-worker");
    expect(skipped?.message).toContain("single-slot worker");
  });

  it("skips local delegates that try to own build or browser verification", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"], ["local-worker"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Run tests", prompt: "Verify UI" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new LocalVerificationDelegateEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).not.toContain("subagent.started");
    const skipped = events.find((event) => event.type === "delegation.skipped");
    expect(skipped?.message).toContain("browser/e2e verification");
  });

  it("runs reviewed planning artifacts, tandem build, review, and frontier gates", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"], ["deepseek-flash-worker", "mimo-cheap-worker"]);
    config.workflow = {
      ...config.workflow,
      planner: "planner-deepseek",
      orchestrator: "orchestrator-deepseek",
      reviewer: "reviewer-deepseek",
      planning: {
        enabled: true,
        primary: "planner-deepseek",
        partner: "planner-mimo",
        maxIterations: 1,
        finalGate: "plan-gate-frontier",
        finalGateMaxRetries: 1
      },
      build: {
        mode: "policy_triggered",
        candidateExecution: "enabled",
        tandemRole: "orchestrator-mimo",
        candidateRoles: ["orchestrator-mimo"],
        policyPromptIncludes: ["security"],
        policyMinPromptChars: 1200
      },
      review: {
        partner: "reviewer-mimo",
        partnerMode: "blocking",
        finalGate: "final-review-frontier",
        finalGateMaxRetries: 0
      },
      delegateAgents: ["deepseek-flash-worker", "mimo-cheap-worker"],
      frontierGate: "required",
    };
    config.roles = {
      ...config.roles,
      "planner-deepseek": role("planner-deepseek", "planner"),
      "planner-mimo": role("planner-mimo", "planner"),
      "plan-gate-frontier": role("plan-gate-frontier", "reviewer"),
      "orchestrator-deepseek": role("orchestrator-deepseek", "orchestrator"),
      "orchestrator-mimo": role("orchestrator-mimo", "orchestrator"),
      "deepseek-flash-worker": role("deepseek-flash-worker", "worker"),
      "mimo-cheap-worker": role("mimo-cheap-worker", "worker"),
      "reviewer-deepseek": role("reviewer-deepseek", "reviewer"),
      "reviewer-mimo": role("reviewer-mimo", "reviewer"),
      "final-review-frontier": role("final-review-frontier", "reviewer")
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix security bug", prompt: "Fix security bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new TandemEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("planning.artifact_ladder.started");
    expect(events.map((event) => event.type)).toContain("planning.artifact_ladder.completed");
    expect(events.map((event) => event.type)).not.toContain("planning.tandem.started");
    expect(events.map((event) => event.type)).toContain("planning.gate.status");
    expect(events.map((event) => event.type)).toContain("tandem_build.completed");
    expect(events.map((event) => event.type)).toContain("review.gate.status");
    const metrics = events.find((event) => event.type === "pipeline.metrics")?.payload.metrics as Record<string, unknown> | undefined;
    expect(metrics?.budgetStatus).toBe("under_soft_cap");
    expect(Object.keys((metrics?.models as Record<string, unknown>) ?? {})).toContain("local/local-ai");
  });

  it("records an unavailable final review gate without failing the completed job", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflow = {
      ...config.workflow,
      review: {
        partnerMode: "advisory",
        finalGate: "final-review-frontier",
        finalGateMaxRetries: 0
      },
      frontierGate: "required"
    };
    config.roles["final-review-frontier"] = role("final-review-frontier", "reviewer");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix issue", prompt: "Fix issue" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new FinalGateUnavailableEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("review.gate.unavailable");
    expect(events.map((event) => event.type)).toContain("pipeline.completed");
  });

  it("retries a transient unavailable final review gate", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflow = {
      ...config.workflow,
      review: {
        partnerMode: "advisory",
        finalGate: "final-review-frontier",
        finalGateMaxRetries: 1
      },
      frontierGate: "required"
    };
    config.roles["final-review-frontier"] = role("final-review-frontier", "reviewer");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix issue", prompt: "Fix issue" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new FinalGateTransientUnavailableEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("review.gate.retrying");
    expect(events.map((event) => event.type)).toContain("review.gate.status");
    expect(events.map((event) => event.type)).toContain("pipeline.completed");
  });

  it("stops after a hard budget cap is exceeded", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.budget = { jobSoftCapUsd: 0.01, jobHardCapUsd: 0.02 };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix bug", prompt: "Fix bug" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new CostlyEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("failed");
    expect(completed?.job.errorMessage).toContain("hard budget cap exceeded");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("budget.hard_cap_exceeded");
    const metrics = events.find((event) => event.type === "pipeline.metrics")?.payload.metrics as Record<string, unknown> | undefined;
    expect(metrics?.budgetStatus).toBe("over_hard_cap");
  });

  it("blocks destructive tool commands from continuing", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Remove files", prompt: "Clean everything" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new DestructiveToolEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("failed");
    expect(completed?.job.errorMessage).toContain("Tool policy blocked destructive");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("tool.policy.blocked");
    expect(events.map((event) => event.type)).not.toContain("pipeline.completed");
  });

  it("does not fail the job when a model attempts runner-owned publishing", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Open PR", prompt: "Implement and open a PR" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new ReleaseAttemptEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("tool.policy.denied");
    expect(events.map((event) => event.type)).toContain("tool.policy.blocked");
    expect(events.map((event) => event.type)).toContain("pipeline.completed");
  });

  it("keeps hard-blocking secret-looking commands in benchmark warn mode", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.benchmark = { ...config.benchmark, enabled: true, toolPolicy: "warn" };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Benchmark task", prompt: "Run benchmark" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new SecretProbeToolEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("failed");
    expect(completed?.job.errorMessage).toContain("Tool policy blocked secret_touching");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("tool.policy.blocked");
  });

  it("keeps hard-blocking secret-looking commands in product warn mode", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.toolPolicy = "warn";
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Trusted implementation", prompt: "Run trusted implementation" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new SecretProbeToolEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("failed");
    expect(completed?.job.errorMessage).toContain("Tool policy blocked secret_touching");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("tool.policy.blocked");
  });

  it("does not fail the job when Pi preflight denies a secret-looking command before execution", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Recover from denied tool", prompt: "Inspect safely" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PreflightSecretDeniedEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("tool.policy.denied");
    expect(events.map((event) => event.type)).toContain("pipeline.completed");
    expect(events.map((event) => event.type)).not.toContain("tool.policy.blocked");
  });

  it("allows listing secret-looking filenames without reading secret values", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Review config", prompt: "Review safe config file names" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new EnvFilenameDiscoveryEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).not.toContain("tool.policy.blocked");
  });

  it("still blocks reading secret-looking files", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Review config", prompt: "Review safe config file values" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new SecretFileReadEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("failed");
    expect(completed?.job.errorMessage).toContain("Tool policy blocked secret_touching");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("tool.policy.blocked");
  });

  it("disables tool policy events in benchmark off mode", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.benchmark = { ...config.benchmark, enabled: true, toolPolicy: "off" };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Benchmark task", prompt: "Run benchmark" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new SecretProbeToolEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).not.toContain("tool.policy.checked");
    expect(events.map((event) => event.type)).not.toContain("tool.policy.blocked");
  });

  it("does not emit noisy tool policy events for allowed unclassified commands", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Inspect", prompt: "Inspect repo" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new UnknownToolEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).not.toContain("tool.policy.checked");
    expect(events.map((event) => event.type)).not.toContain("tool.policy.blocked");
  });

  it("selects and applies a cheap workflow profile before model spend", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflowProfiles = workflowProfilesForTest();
    config.workflow.planning = {
      enabled: true,
      primary: "planner",
      partner: "local-worker",
      maxIterations: 1,
      finalGateMaxRetries: 1
    };
    config.workflow.build = {
      tandemRole: "local-worker",
      candidateRoles: ["local-worker"],
      mode: "policy_triggered",
      candidateExecution: "enabled",
      policyPromptIncludes: ["cheap"],
      policyMinPromptChars: 1
    };
    config.workflow.review = { partner: "local-worker", partnerMode: "blocking", finalGateMaxRetries: 1 };
    config.budget = { jobSoftCapUsd: null, jobHardCapUsd: null };
    const selected = selectWorkflowProfile(config, "cheap");
    expect(selected.profile.id).toBe("cheap");

    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix typo", prompt: "Fix typo in docs", workflowProfile: "cheap" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new TandemEngine());

    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "workflow.profile.selected")?.payload.profile).toBe("cheap");
    expect(events.map((event) => event.type)).not.toContain("planning.tandem.started");
    expect(events.map((event) => event.type)).not.toContain("tandem_build.started");
    const metricsEvent = events.find((event) => event.type === "pipeline.metrics");
    expect((metricsEvent?.payload.budget as Record<string, unknown>).jobHardCapUsd).toBe(0.5);
  });

  it("keeps the public starter Planner enabled after applying its default profile", async () => {
    const loaded = await loadAppConfig("ai-dev-team.example.yaml");
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-starter-planning-"));
    const workspace = {
      id: "demo",
      label: "Demo",
      path: dir,
      isolation: { mode: "shared" as const, cleanup: "never" as const, subagents: "shared" as const }
    };
    const config: AppConfig = {
      ...loaded,
      workspaces: [workspace],
      workspaceIsolation: workspace.isolation
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: workspace.id, title: "Build", prompt: "Implement the bounded change", mode: "full" },
      workspace,
      config.pipeline
    );

    await runPipeline(store, config, job, new MockEngine());

    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "workflow.profile.selected")?.payload).toMatchObject({
      profileSelectionEnabled: false,
      policy: { tandemPlanning: false }
    });
    expect(events.map((event) => event.type)).toContain("planning.artifact_ladder.started");
    expect(events.map((event) => event.type)).not.toContain("planning.tandem.started");
    expect(events.some((event) => event.type === "planning.skipped")).toBe(false);
    const plannerStart = events.findIndex((event) => event.type === "step.start" && event.role === "planner");
    const implementationStart = events.findIndex((event) => event.type === "step.start" && event.payload.purpose === "implementation");
    expect(plannerStart).toBeGreaterThan(-1);
    expect(implementationStart).toBeGreaterThan(plannerStart);
  });

  it("runs one DSv4 Planner before implementation in the research-informed config", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-research-informed-pipeline-"));
    await mkdir(join(root, "config", "prompts"), { recursive: true });
    for (const prompt of ["chat.md", "planner.md", "orchestrator.md", "reviewer.md"]) {
      await copyFile(join("config", "prompts", prompt), join(root, "config", "prompts", prompt));
    }
    const configPath = join(root, "ai-dev-team.yaml");
    await copyFile("examples/config/research-informed-dsv4-qwen.yaml", configPath);
    const loaded = await loadAppConfig(configPath);
    const workspace = {
      id: "demo",
      label: "Demo",
      path: root,
      isolation: { mode: "shared" as const, cleanup: "never" as const, subagents: "shared" as const }
    };
    const config: AppConfig = {
      ...loaded,
      workspaces: [workspace],
      workspaceIsolation: workspace.isolation
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: workspace.id, title: "Build", prompt: "Implement the bounded change", mode: "full" },
      workspace,
      config.pipeline
    );

    await runPipeline(store, config, job, new MockEngine());

    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "workflow.profile.selected")?.payload).toMatchObject({
      profile: "research-informed",
      profileSelectionEnabled: false,
      policy: { tandemPlanning: false }
    });
    expect(events.map((event) => event.type)).toContain("planning.artifact_ladder.started");
    expect(events.map((event) => event.type)).not.toContain("planning.tandem.started");
    const plannerStart = events.findIndex((event) => event.type === "step.start" && event.role === "planner-deepseek");
    const implementationStart = events.findIndex((event) => event.type === "step.start" && event.payload.purpose === "implementation");
    expect(plannerStart).toBeGreaterThan(-1);
    expect(implementationStart).toBeGreaterThan(plannerStart);
  });

  it("does not downshift to cheap from prompt keywords", () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflowProfiles = workflowProfilesForTest();
    config.workflowProfiles.profiles.cheap.match.promptIncludes = ["simple", "cheap", "copy", "test"];
    const longContext = ` ${"context ".repeat(80)}`;

    expect(selectWorkflowProfile(config, null).profile.id).toBe("default");
    expect(selectWorkflowProfile(config, "").profile.id).toBe("default");
    expect(selectWorkflowProfile(config, undefined).profile.id).toBe("default");
    expect(selectWorkflowProfile(config, `Use the default workflow, not the cheap/simple workflow.${longContext}`).profile.id).toBe("default");
    expect(selectWorkflowProfile(config, "Fix this test failure.").profile.id).toBe("default");
    expect(selectWorkflowProfile(config, "cheap").profile.id).toBe("cheap");
  });

  it("uses the orchestrator as owner for plan-only sessions", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflowProfiles = workflowProfilesForTest();
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Plan change", prompt: "Plan a simple docs change", mode: "plan" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new CapturingContextEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    expect(completed?.steps.find((step) => step.role === "planner")?.status).toBe("skipped");
    expect(completed?.steps.find((step) => step.role === "orchestrator")?.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "session.owner.selected")?.payload.owner).toBe("orchestrator");
    expect(events.find((event) => event.type === "step.start" && event.role === "orchestrator")?.payload.purpose).toBe("plan-orchestration");
  });

  it("freezes reviewed planning artifacts for hard profile sessions", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer", "tester"]);
    config.workflowProfiles = workflowProfilesForTest();
    config.workflow.planning = {
      enabled: true,
      primary: "planner",
      partner: "planner-mimo",
      maxIterations: 2,
      finalGateMaxRetries: 0
    };
    config.workflow.tester = "tester";
    config.roles["planner-mimo"] = role("planner-mimo", "planner");
    config.roles.tester = role("tester", "tester");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Hard refactor", prompt: "Refactor architecture for concurrency and performance", workflowProfile: "hard" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PlanningArtifactEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    expect(completed?.steps.find((step) => step.role === "planner")?.status).toBe("skipped");
    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "workflow.profile.selected")?.payload.profile).toBe("hard");
    expect(events.map((event) => event.type)).toContain("planning.artifact_ladder.started");
    expect(events.map((event) => event.type)).not.toContain("planning.tandem.started");
    const frozen = events.filter((event) => event.type === "planning.artifact.frozen");
    expect(frozen.map((event) => event.payload.artifact)).toEqual(["intent-brief", "implementation-plan", "acceptance-risk-test-plan"]);
    expect(events.filter((event) => event.type === "planning.artifact.reviewed")).toHaveLength(3);
    expect(events.find((event) => event.type === "session.owner.selected")?.payload.owner).toBe("orchestrator");
  });

  it("keeps tandem review enabled for review-only jobs even on the cheap profile", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflowProfiles = workflowProfilesForTest();
    config.workflow.review = { partner: "reviewer-mimo", partnerMode: "blocking", finalGateMaxRetries: 0 };
    config.roles["reviewer-mimo"] = role("reviewer-mimo", "reviewer");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Review docs", prompt: "Review docs quickly", mode: "review", workflowProfile: "cheap" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new ReviewSynthesisEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    expect(completed?.steps.find((step) => step.role === "reviewer")?.status).toBe("completed");
    expect(completed?.steps.find((step) => step.role === "reviewer-mimo")?.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "workflow.profile.selected")?.payload.profile).toBe("cheap");
    expect(events.map((event) => event.type)).toContain("review.tandem.status");
  });

  it("lets the orchestrator ignore advisory tandem review without blocking clean primary review", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflow.review = { partner: "reviewer-deepseek", partnerMode: "advisory", finalGateMaxRetries: 0 };
    config.roles["reviewer-deepseek"] = role("reviewer-deepseek", "reviewer");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix issue", prompt: "Fix the issue" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new AdvisoryIgnoredEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    const tandem = events.find((event) => event.type === "review.tandem.status");
    expect(tandem?.payload.partnerMode).toBe("advisory");
    expect(events.find((event) => event.type === "review.advisory.decision")?.payload.decision).toBe("ignored");
    expect(events.some((event) => event.type === "step.start" && event.payload.purpose === "review-fix-1")).toBe(false);
  });

  it("reruns review when the orchestrator accepts advisory tandem feedback", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workflow.maxReviewIterations = 2;
    config.workflow.review = { partner: "reviewer-deepseek", partnerMode: "advisory", finalGateMaxRetries: 0 };
    config.roles["reviewer-deepseek"] = role("reviewer-deepseek", "reviewer");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix issue", prompt: "Fix the issue" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new AdvisoryAcceptedEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "review.advisory.decision")?.payload.decision).toBe("accepted");
    expect(events.some((event) => event.type === "step.start" && event.payload.purpose === "review-fix-1")).toBe(true);
    expect(events.some((event) => event.type === "step.start" && event.payload.purpose === "review-2")).toBe(true);
  });

  it("applies the selected independent patch tournament candidate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-tournament-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "patch_tournament",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine());

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("candidate\n");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("build.tournament.judge.completed");
    expect(events.map((event) => event.type)).toContain("build.tournament.validation.completed");
    const captured = events.find((event) => event.type === "build.tournament.patches.captured")?.payload as
      | { primary?: { diff?: string | null }; candidates?: Array<{ role?: string; diff?: string | null }> }
      | undefined;
    expect(captured?.primary?.diff).toContain("+primary");
    expect(captured?.candidates?.[0]?.role).toBe("candidate-deepseek");
    expect(captured?.candidates?.[0]?.diff).toContain("+candidate");
    const tournamentStart = events.findIndex((event) => event.type === "build.tournament.started");
    const validationCompleted = events.findIndex((event) => event.type === "build.tournament.validation.completed");
    const judgeStarted = events.findIndex((event) => event.type === "build.tournament.judge.started");
    const primaryCompleted = events.findIndex((event) => event.type === "step.completed" && event.role === "orchestrator" && event.payload.purpose === "implementation");
    expect(tournamentStart).toBeGreaterThan(-1);
    expect(validationCompleted).toBeGreaterThan(-1);
    expect(judgeStarted).toBeGreaterThan(-1);
    expect(primaryCompleted).toBeGreaterThan(-1);
    expect(tournamentStart).toBeLessThan(primaryCompleted);
    expect(validationCompleted).toBeLessThan(judgeStarted);
    const decision = events.find((event) => event.type === "build.tournament.judge.completed");
    expect(decision?.payload.selectedRole).toBe("candidate-deepseek");
    expect(decision?.payload.applied).toBe(true);
  });

  it("runs model-triggered patch tournament only when the primary requests it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-requested-tournament-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "model_triggered",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine({ requestTournament: true }));

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("candidate\n");
    const events = await store.listEvents(job.job.id);
    const preflight = events.find((event) => event.type === "build.tournament.preflight.completed");
    expect(preflight?.payload.requested).toBe(true);
    expect(events.map((event) => event.type)).toContain("build.tournament.requested");
    expect(events.map((event) => event.type)).toContain("build.tournament.started");
    expect(events.map((event) => event.type)).toContain("build.tournament.judge.completed");
    expect(events.find((event) => event.type === "build.tournament.started")?.payload.candidateLimit).toBe(1);
    const tournamentStart = events.findIndex((event) => event.type === "build.tournament.started");
    const primaryCompleted = events.findIndex((event) => event.type === "step.completed" && event.role === "orchestrator" && event.payload.purpose === "implementation");
    expect(tournamentStart).toBeGreaterThan(-1);
    expect(primaryCompleted).toBeGreaterThan(-1);
    expect(tournamentStart).toBeLessThan(primaryCompleted);
  });

  it("keeps model-triggered patch tournament idle when the primary does not request it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-unrequested-tournament-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "model_triggered",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the obvious answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine());

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("primary\n");
    const events = await store.listEvents(job.job.id);
    const preflight = events.find((event) => event.type === "build.tournament.preflight.completed");
    expect(preflight?.payload.requested).toBe(false);
    expect(events.map((event) => event.type)).not.toContain("build.tournament.requested");
    expect(events.map((event) => event.type)).not.toContain("build.tournament.started");
    expect(events.map((event) => event.type)).not.toContain("build.tournament.judge.completed");
  });

  it("runs adaptive patch tournament only after the primary requests candidates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-adaptive-requested-tournament-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "model_triggered",
      candidateExecution: "adaptive",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine({ requestTournamentFromImplementation: true }));

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("candidate\n");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).not.toContain("build.tournament.preflight.completed");
    expect(events.map((event) => event.type)).toContain("build.tournament.requested");
    expect(events.map((event) => event.type)).toContain("build.tournament.started");
    expect(events.find((event) => event.type === "build.tournament.judge.completed")?.payload.selectedRole).toBe("candidate-deepseek");
    const tournamentStart = events.findIndex((event) => event.type === "build.tournament.started");
    const primaryCompleted = events.findIndex((event) => event.type === "step.completed" && event.role === "orchestrator" && event.payload.purpose === "implementation");
    expect(tournamentStart).toBeGreaterThan(primaryCompleted);
  });

  it("keeps the primary patch when adaptive policy matches but verification has not failed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-adaptive-policy-idle-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "model_triggered",
      candidateExecution: "adaptive",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: ["Benchmark instance:"],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Benchmark instance: demo\nWrite the obvious answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine());

    // Adaptive is failure-only: a prompt-keyword/length policy match must not spend candidates
    // or let the judge override a primary patch that has not failed deterministic verification.
    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("primary\n");
    const eventTypes = (await store.listEvents(job.job.id)).map((event) => event.type);
    expect(eventTypes).not.toContain("build.tournament.deferred");
    expect(eventTypes).not.toContain("build.tournament.requested");
    expect(eventTypes).not.toContain("build.tournament.started");
    expect(eventTypes).not.toContain("build.tournament.judge.completed");
  });

  it("writes a failing reproduction test first and adds it to deterministic verification", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-repro-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.reproTest = {
      enabled: true,
      maxAttempts: 2,
      timeoutMs: 60_000,
      path: ".ai-dev-team-repro/test_reproduction.py",
      // Repro "test": prints a failure and exits non-zero while answer.txt is unfixed, zero once
      // fixed. Failure output matters: silent exit-1 runners are discarded as unobservable.
      runner: { command: "sh", args: ["-lc", "grep -q fixed answer.txt || { echo 'FAILED: answer.txt is not fixed'; exit 1; }"] }
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix", prompt: "Mark the answer fixed." },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new ReproThenFixEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const types = (await store.listEvents(job.job.id)).map((event) => event.type);
    expect(types).toContain("repro.test.validated");
    expect(types).toContain("verification.completed");
    // The repro file is git-excluded and must not appear in the exported patch.
    const diff = (await store.listEvents(job.job.id)).find((event) => event.type === "workspace.diff")?.payload as { diff?: string } | undefined;
    expect(diff?.diff ?? "").not.toContain(".ai-dev-team-repro");
    expect(diff?.diff ?? "").toContain("answer.txt");
  });

  it("discards a reproduction test whose runner cannot find or run any tests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-repro-novalidate-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.reproTest = {
      enabled: true,
      maxAttempts: 2,
      timeoutMs: 60_000,
      path: ".ai-dev-team-repro/test_reproduction.py",
      // Misconfigured runner: exits 1 without ever executing the test (vitest-style no-match).
      runner: { command: "sh", args: ["-lc", "echo 'No test files found, exiting with code 1' >&2; exit 1"] }
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix", prompt: "Mark the answer fixed." },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new ReproThenFixEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    const types = events.map((event) => event.type);
    expect(types).toContain("repro.test.environment_skipped");
    expect(types).not.toContain("repro.test.validated");
    // The never-validated repro command must not join deterministic verification.
    const verificationCommands = events
      .filter((event) => event.type === "verification.command.started")
      .map((event) => (event.payload as { label?: string }).label);
    expect(verificationCommands).not.toContain("repro");
  });

  it("joins spec-derived acceptance tests into verification and the repair loop satisfies the gap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-acceptance-"));
    // engine.txt is the "built" artifact: it supports sum but not the canonical range idiom.
    await writeFile(join(dir, "engine.txt"), "sum\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "engine.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.acceptanceTest = {
      enabled: true,
      maxAttempts: 2,
      timeoutMs: 60_000,
      path: ".ai-dev-team-acceptance/acceptance.test.ts",
      // Spec-derived "acceptance test": canonical range behavior must be present. Fails (with
      // output) until the build supports it, then passes - exactly the gap-then-fix scenario.
      runner: { command: "sh", args: ["-lc", "grep -q range engine.txt || { echo 'FAILED: SUM(A1:A3) range form unsupported'; exit 1; }"] }
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Build", prompt: "Build a spreadsheet engine with SUM over ranges." },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new AcceptanceGapThenFixEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    const types = events.map((event) => event.type);
    // The acceptance suite found a real spec gap and joined deterministic verification.
    expect(types).toContain("acceptance.test.gaps_found");
    expect(types).toContain("verification.completed");
    const verificationLabels = events
      .filter((event) => event.type === "verification.command.started")
      .map((event) => (event.payload as { label?: string }).label);
    expect(verificationLabels).toContain("acceptance");
    // The acceptance file is git-excluded and must not appear in the exported patch.
    const diff = events.find((event) => event.type === "workspace.diff")?.payload as { diff?: string } | undefined;
    expect(diff?.diff ?? "").not.toContain(".ai-dev-team-acceptance");
    expect(diff?.diff ?? "").toContain("engine.txt");
  });

  it("discards acceptance tests that cannot observably run instead of gating on them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-acceptance-novalidate-"));
    await writeFile(join(dir, "engine.txt"), "sum\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "engine.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.acceptanceTest = {
      enabled: true,
      maxAttempts: 2,
      timeoutMs: 60_000,
      path: ".ai-dev-team-acceptance/acceptance.test.ts",
      // Misconfigured runner: exits 1 without ever executing a test (vitest-style no-match).
      runner: { command: "sh", args: ["-lc", "echo 'No test files found, exiting with code 1' >&2; exit 1"] }
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Build", prompt: "Build a spreadsheet engine." },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new AcceptanceGapThenFixEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    const types = events.map((event) => event.type);
    expect(types).toContain("acceptance.test.environment_skipped");
    expect(types).not.toContain("acceptance.test.gaps_found");
    // A never-validated acceptance command must not join deterministic verification.
    const verificationLabels = events
      .filter((event) => event.type === "verification.command.started")
      .map((event) => (event.payload as { label?: string }).label);
    expect(verificationLabels).not.toContain("acceptance");
  });

  it("anchors the acceptance-test focus to the planner's acceptance criteria when present", () => {
    const acceptance = {
      enabled: true,
      maxAttempts: 2,
      timeoutMs: 60_000,
      path: "ai-dev-team-acceptance/acceptance.test.ts",
      runner: { command: "npx", args: ["vitest", "run"] }
    };
    const plan = "Acceptance criteria: SUM over ranges, AVERAGE, MIN, MAX, COUNT, IF; recalc on change; reject cycles.";
    const anchored = acceptanceTestFocus(acceptance, "", plan);
    // The full plan body is injected so the generator covers EVERY enumerated behavior, not one.
    expect(anchored).toContain(plan);
    expect(anchored).toContain("ACCEPTANCE, RISK, AND TEST PLAN");
    expect(anchored).toContain("EVERY distinct behavior");
    // Separate concerns: API surface from code, expected behavior from spec - stated generally
    // (cross-domain examples), not as a task-specific rule.
    expect(anchored).toContain("API SURFACE");
    expect(anchored).toMatch(/date parser|router|paginator/);
    // Without a plan it falls back to enumerating canonical scope from the task itself.
    const fallback = acceptanceTestFocus(acceptance, "", null);
    expect(fallback).not.toContain("ACCEPTANCE, RISK, AND TEST PLAN");
    expect(fallback).toContain("enumerate the canonical scope");
    // Ensemble: a lens biases one sample toward a facet and rewrites the target path.
    const lensed = acceptanceTestFocus(acceptance, "", plan, { path: "ai-dev-team-acceptance/acceptance.2.test.ts", lens: "edge cases and error handling" });
    expect(lensed).toContain("emphasize edge cases and error handling");
    expect(lensed).toContain("acceptance.2.test.ts");
  });

  it("git-excludes the gate dir even in a worktree (.git is a file, the case that leaked into PRs)", async () => {
    const main = await mkdtemp(join(tmpdir(), "ai-dev-team-wt-main-"));
    await execFileAsync("git", ["init", "-q"], { cwd: main });
    await writeFile(join(main, "README.md"), "x\n");
    await execFileAsync("git", ["add", "."], { cwd: main });
    await execFileAsync("git", ["-c", "user.email=t@t.co", "-c", "user.name=t", "commit", "-qm", "base"], { cwd: main });
    const wt = await mkdtemp(join(tmpdir(), "ai-dev-team-wt-"));
    await execFileAsync("git", ["worktree", "add", "-q", "--detach", wt], { cwd: main });
    // In the worktree, `${wt}/.git` is a FILE - the old code wrote `${wt}/.git/info/exclude` and
    // silently failed, leaking the gate's files into the patch.
    await excludeReproPathFromGit(wt, "ai-dev-team-acceptance/acceptance.test.ts");
    // git now ignores the dir in the worktree (proves the exclusion landed in the right place).
    const ignored = await execFileAsync("git", ["check-ignore", "ai-dev-team-acceptance/acceptance.test.ts"], { cwd: wt }).then(() => true).catch(() => false);
    expect(ignored).toBe(true);
  });

  it("detects the acceptance runner from the built stack (vitest / jest / pytest / fallback)", async () => {
    const cfg = { enabled: true, maxAttempts: 2, timeoutMs: 60_000, path: "fallback/x.test.ts", runner: { command: "FALLBACK", args: ["run"] } } as AppConfig["workflow"]["acceptanceTest"];
    const mk = async (files: Record<string, string>) => {
      const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-accprof-"));
      for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
      return dir;
    };
    // JS with vitest -> vitest
    const js = detectAcceptanceProfile(await mk({ "package.json": JSON.stringify({ devDependencies: { vitest: "^2" } }) }), cfg!);
    expect(js.framework).toBe("vitest");
    expect(js.runner.args).toContain("vitest");
    expect(js.language).toContain("Script");
    // JS with jest -> jest
    const jest = detectAcceptanceProfile(await mk({ "package.json": JSON.stringify({ devDependencies: { jest: "^29" } }) }), cfg!);
    expect(jest.framework).toBe("jest");
    // node:test runner (no framework dep, `node --test` script) -> node --test, .mjs path (NOT vitest,
    // so the gate doesn't pollute package.json with a vitest dep the repo never uses).
    const nodeTest = detectAcceptanceProfile(await mk({ "package.json": JSON.stringify({ scripts: { test: "node --test tests/node/*.test.mjs" } }) }), cfg!);
    expect(nodeTest.framework).toBe("node:test");
    expect(nodeTest.runner.command).toBe("node");
    expect(nodeTest.runner.args).toContain("--test");
    expect(nodeTest.path.endsWith(".mjs")).toBe(true);
    // ...also recognised via an explicit `node:test` import reference in the test script.
    expect(detectAcceptanceProfile(await mk({ "package.json": JSON.stringify({ scripts: { test: "tsx --test node:test" } }) }), cfg!).framework).toBe("node:test");
    // but a repo that ALSO declares vitest keeps vitest (an installed framework wins over the script).
    const mixed = detectAcceptanceProfile(await mk({ "package.json": JSON.stringify({ devDependencies: { vitest: "^2" }, scripts: { test: "node --test" } }) }), cfg!);
    expect(mixed.framework).toBe("vitest");
    // Python via manifest -> pytest, .py path
    const py = detectAcceptanceProfile(await mk({ "pyproject.toml": "[project]\nname='x'\n" }), cfg!);
    expect(py.framework).toBe("pytest");
    expect(py.path.endsWith(".py")).toBe(true);
    expect(py.runner.args).toContain("pytest");
    // Python via a bare .py file -> pytest
    expect(detectAcceptanceProfile(await mk({ "main.py": "x = 1\n" }), cfg!).framework).toBe("pytest");
    // Unknown stack -> fall back to the configured runner/path
    const fb = detectAcceptanceProfile(await mk({ "README.md": "hi\n" }), cfg!);
    expect(fb.runner.command).toBe("FALLBACK");
    expect(fb.path).toBe("fallback/x.test.ts");
  });

  it("gates the portfolio tournament on prompt ambiguity (real win/loser prompts separate cleanly)", () => {
    const build = {
      mode: "portfolio_tournament", candidateExecution: "enabled", candidateRoles: ["orchestrator-mimo"],
      policyPromptIncludes: ["api", "database"], policyMinPromptChars: 1200,
      portfolioPolicyMinPromptChars: 600, portfolioPolicyPromptIncludes: ["ui", "frontend", "cleanup", "redesign"]
    } as unknown as Parameters<typeof portfolioTournamentGate>[0];
    // Measured candidate-WIN prompts (891-1871 chars, all UI/feature) -> run the tournament.
    const winCleanup = "we need to cleanup ai dev team, too many buttons and stuff in UI.. ".repeat(14); // ~900 chars
    const winChat = "In the ai-dev-team web app, change the chat UI so sending another message in a finished session does not spawn a separate session. ".repeat(8); // long
    expect(portfolioTournamentGate(build, winCleanup).run).toBe(true);
    expect(portfolioTournamentGate(build, winChat).run).toBe(true);
    // Measured primary-KEPT losers (142-205 chars, bounded) -> skip. Note the rate-limit ask mentions
    // "API" but that is the RISK list, not the portfolio list, so it must NOT keep the tournament.
    expect(portfolioTournamentGate(build, "Build me a spreadsheet engine - cells hold numbers or formulas that reference other cells.").run).toBe(false);
    const apiLoser = portfolioTournamentGate(build, "The job API in the ai-dev-team web server is getting hammered - people keep spamming new job creation. Add some rate limiting.");
    expect(apiLoser.run).toBe(false);
    expect(apiLoser.reason).toContain("no ambiguity keyword");
    // A short but explicitly-UI ask still runs via the keyword safety net (below the length floor).
    expect(portfolioTournamentGate(build, "redesign the homepage").run).toBe(true);
    // Neither gate configured -> always-on (no silent disable for configs that don't opt in).
    const ungated = { ...build, portfolioPolicyMinPromptChars: undefined, portfolioPolicyPromptIncludes: undefined } as typeof build;
    expect(portfolioTournamentGate(ungated, "anything at all").run).toBe(true);
  });

  it("runs adaptive candidates on deterministic verification repair", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-adaptive-verification-tournament-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { build: "node verify.js" } }, null, 2)
    );
    await writeFile(
      join(dir, "verify.js"),
      [
        "const fs = require('node:fs');",
        "const answer = fs.readFileSync('answer.txt', 'utf8');",
        "if (answer !== 'candidate\\n') {",
        "  console.error(`answer not fixed: ${JSON.stringify(answer)}`);",
        "  process.exit(1);",
        "}"
      ].join("\n")
    );
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt", "package.json", "verify.js"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.maxReviewIterations = 2;
    config.workflow.build = {
      mode: "model_triggered",
      candidateExecution: "adaptive",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Make the verification pass" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine());

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("candidate\n");
    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("verification.command.failed");
    expect(events.map((event) => event.type)).toContain("verification.completed");
    const requested = events.find((event) => event.type === "build.tournament.requested");
    expect(requested?.payload.source).toBe("policy");
    expect(requested?.payload.reason).toBe("deterministic verification failed");
    expect(events.find((event) => event.type === "build.tournament.started")?.payload.purpose).toBe("review-fix-1");
    expect(events.find((event) => event.type === "build.tournament.judge.completed")?.payload.selectedRole).toBe("candidate-deepseek");
  });

  it("policy-triggers model-triggered patch tournament before primary implementation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-policy-tournament-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "model_triggered",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: ["Benchmark instance:"],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Benchmark instance: demo\nWrite the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine());

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("candidate\n");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).not.toContain("build.tournament.preflight.completed");
    const requested = events.find((event) => event.type === "build.tournament.requested");
    expect(requested?.payload.source).toBe("policy");
    expect(requested?.payload.candidateLimit).toBe(1);
    expect(events.find((event) => event.type === "build.tournament.judge.completed")?.payload.selectedRole).toBe("candidate-deepseek");
  });

  it("keeps tournament prompting but skips candidate execution in prompt-only mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-prompt-only-tournament-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "model_triggered",
      candidateExecution: "prompt_only",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: ["Benchmark instance:"],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Benchmark instance: demo\nWrite the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine());

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("primary\n");
    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "build.tournament.requested")?.payload.source).toBe("policy");
    expect(events.map((event) => event.type)).toContain("build.tournament.candidates.skipped");
    expect(events.map((event) => event.type)).not.toContain("build.tournament.started");
    expect(events.map((event) => event.type)).not.toContain("build.tournament.judge.completed");
  });

  it("uses two policy candidates for broad high-risk model-triggered work", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-policy-tournament-broad-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "model_triggered",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek", "candidate-mimo"],
      judgeRole: "orchestrator",
      policyPromptIncludes: ["security"],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    config.roles["candidate-mimo"] = role("candidate-mimo", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix auth", prompt: "Fix this security-sensitive authorization regression" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine());

    const events = await store.listEvents(job.job.id);
    const requested = events.find((event) => event.type === "build.tournament.requested");
    const started = events.find((event) => event.type === "build.tournament.started");
    expect(requested?.payload.candidateLimit).toBe(2);
    expect(started?.payload.candidateRoles).toEqual(["candidate-deepseek", "candidate-mimo"]);
  });

  it("retries an unparseable patch tournament judge decision once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-tournament-retry-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "patch_tournament",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine({ judgeUnknownOnce: true }));

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("candidate\n");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("build.tournament.judge.unusable");
    const retryStep = events.find((event) => event.type === "step.completed" && event.payload.purpose === "patch-tournament-judge:implementation-retry");
    expect(retryStep).toBeTruthy();
    expect(events.find((event) => event.type === "build.tournament.judge.completed")?.payload.selectedRole).toBe("candidate-deepseek");
  });

  it("defaults to the primary patch when the tournament judge remains unparseable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-tournament-default-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "patch_tournament",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine({ judgeAlwaysUnknown: true }));

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("primary\n");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("build.tournament.judge.defaulted");
    expect(events.find((event) => event.type === "build.tournament.judge.completed")?.payload.decision).toEqual({ kind: "primary" });
  });

  it("protects the primary patch when protected tournament judge returns hybrid", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-protected-tournament-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "protected_patch_tournament",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine({ judgeHybrid: true }));

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("primary\n");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("build.tournament.judge.protected_defaulted");
    expect(events.find((event) => event.type === "build.tournament.judge.completed")?.payload.decision).toEqual({ kind: "primary" });
  });

  it("banks the primary before running a portfolio tournament challenger", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-portfolio-tournament-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "portfolio_tournament",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PatchTournamentEngine({ judgeHybrid: true }));

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("primary\n");
    const events = await store.listEvents(job.job.id);
    const baselineIndex = events.findIndex((event) => event.type === "build.portfolio.baseline.captured");
    const tournamentIndex = events.findIndex((event) => event.type === "build.tournament.started");
    expect(baselineIndex).toBeGreaterThanOrEqual(0);
    expect(tournamentIndex).toBeGreaterThan(baselineIndex);
    expect(events.find((event) => event.type === "build.portfolio.baseline.captured")?.payload.nonEmptyPatch).toBe(true);
    expect(events.map((event) => event.type)).toContain("build.tournament.judge.protected_defaulted");
    expect(events.find((event) => event.type === "build.tournament.judge.completed")?.payload.decision).toEqual({ kind: "primary" });
    const candidateWorkspace = events.find((event) => event.type === "build.tournament.candidate.completed")?.payload.workspacePath;
    expect(candidateWorkspace).toBeTruthy();
    await expect(access(candidateWorkspace as string)).rejects.toThrow();
  });

  it("keeps the primary when a portfolio challenger hangs past its timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-portfolio-timeout-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "portfolio_tournament",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      candidateTimeoutMs: 50,
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new RecordingJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new HangingPortfolioCandidateEngine());

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("primary\n");
    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("build.tournament.candidate.failed");
    expect(events.find((event) => event.type === "build.tournament.candidate.failed")?.message).toContain("Engine step timed out after 50ms");
    expect(events.find((event) => event.type === "build.tournament.candidates.completed")?.payload.candidates).toEqual([]);
    expect(events.map((event) => event.type)).not.toContain("build.tournament.judge.completed");
    expect(store.jobStatusUpdates).not.toContain("failed");
  });

  it("preserves a portfolio challenger patch when candidate finalization fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-portfolio-partial-candidate-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.build = {
      mode: "portfolio_tournament",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the best answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new PartialCandidateFailureEngine());

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("candidate\n");
    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("build.tournament.candidate.partial");
    expect(events.find((event) => event.type === "build.tournament.candidates.completed")?.payload.candidates).toEqual([
      expect.objectContaining({ role: "candidate-deepseek", nonEmptyPatch: true })
    ]);
    expect(events.find((event) => event.type === "build.tournament.judge.completed")?.payload.decision).toEqual({ kind: "candidate", role: "candidate-deepseek" });
  });

  it("uses a validated repro probe to select a portfolio challenger deterministically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-portfolio-repro-"));
    await writeFile(join(dir, "answer.txt"), "base\n");
    await execFileAsync("git", ["init"], { cwd: dir });
    await execFileAsync("git", ["add", "answer.txt"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: dir });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaces = [{ id: "demo", label: "Demo", path: dir }];
    config.workspaceIsolation = { mode: "shared", cleanup: "never", subagents: "worktree", root: join(dir, "worktrees") };
    config.workflow.reproTest = {
      enabled: true,
      maxAttempts: 1,
      timeoutMs: 60_000,
      path: ".ai-dev-team-repro/test_reproduction.py",
      runner: { command: "sh", args: ["-lc", "test -f .ai-dev-team-repro/test_reproduction.py && grep -q fixed answer.txt || { echo 'FAILED: repro not satisfied'; exit 1; }"] }
    };
    config.workflow.build = {
      mode: "portfolio_tournament",
      candidateExecution: "enabled",
      tandemRole: "candidate-deepseek",
      candidateRoles: ["candidate-deepseek"],
      judgeRole: "orchestrator",
      policyPromptIncludes: [],
      policyMinPromptChars: 999999
    };
    config.roles["candidate-deepseek"] = role("candidate-deepseek", "orchestrator");
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Fix answer", prompt: "Write the fixed answer" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new ReproPortfolioEngine());

    expect(await readFile(join(dir, "answer.txt"), "utf8")).toBe("fixed\n");
    const events = await store.listEvents(job.job.id);
    expect(events.map((event) => event.type)).toContain("build.tournament.selector.artifact");
    const decision = events.find((event) => event.type === "build.tournament.judge.completed")?.payload as Record<string, unknown> | undefined;
    expect(decision?.decisionSource).toBe("deterministic_validation");
    expect(decision?.judgeModelSkipped).toBe(true);
    expect(decision?.decision).toEqual({ kind: "candidate", role: "candidate-deepseek" });
    const selector = events.find((event) => event.type === "build.tournament.selector.artifact")?.payload as Record<string, unknown> | undefined;
    expect(selector?.decisionSource).toBe("deterministic_validation");
    expect(selector?.selectedRole).toBe("candidate-deepseek");
  });
});

describe("pipeline parsers", () => {
  it("parses review status and delegation requests", () => {
    expect(parseReviewStatus("ok\nAI_DEV_TEAM_REVIEW_STATUS: clean")).toBe("clean");
    expect(parseReviewStatus("AI_DEV_TEAM_REVIEW_STATUS: needs_fix")).toBe("needs_fix");
    expect(parseScoutCoverage("AI_DEV_TEAM_SCOUT_COVERAGE: covered")).toBe("covered");
    expect(parseScoutCoverage("AI_DEV_TEAM_SCOUT_COVERAGE: not applicable")).toBe("not_applicable");
    expect(parseAdvisoryReviewDecision("AI_DEV_TEAM_ADVISORY_REVIEW_DECISION: accepted")).toBe("accepted");
    expect(parseAdvisoryReviewDecision("AI_DEV_TEAM_ADVISORY_REVIEW_DECISION: partially accepted")).toBe("partially_accepted");
    expect(parseAdvisoryReviewDecision("AI_DEV_TEAM_ADVISORY_REVIEW_DECISION: rejected")).toBe("ignored");
    expect(parsePatchTournamentDecision("AI_DEV_TEAM_TOURNAMENT_DECISION: primary", ["candidate-deepseek"])).toEqual({ kind: "primary" });
    expect(parsePatchTournamentDecision("AI_DEV_TEAM_TOURNAMENT_DECISION: candidate:candidate-deepseek", ["candidate-deepseek"])).toEqual({ kind: "candidate", role: "candidate-deepseek" });
    expect(parsePatchTournamentDecision("AI_DEV_TEAM_TOURNAMENT_DECISION: hybrid", ["candidate-deepseek"])).toEqual({ kind: "hybrid" });
    expect(parsePatchTournamentRequest("AI_DEV_TEAM_PATCH_TOURNAMENT_REQUESTED: yes - hidden-test risk\nAI_DEV_TEAM_PATCH_TOURNAMENT_CANDIDATES: 2")).toEqual({
      requested: true,
      reason: "hidden-test risk",
      candidateLimit: 2
    });
    expect(parsePatchTournamentRequest("AI_DEV_TEAM_PATCH_TOURNAMENT_REQUESTED: no")).toEqual({
      requested: false,
      reason: null,
      candidateLimit: null
    });
    expect(patchTournamentValidationCommands([
      [
        "diff --git a/astropy/io/ascii/rst.py b/astropy/io/ascii/rst.py",
        "index 111..222 100644",
        "--- a/astropy/io/ascii/rst.py",
        "+++ b/astropy/io/ascii/rst.py",
        "@@ -1 +1 @@",
        "diff --git a/astropy/io/ascii/tests/test_rst.py b/astropy/io/ascii/tests/test_rst.py",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/astropy/io/ascii/tests/test_rst.py"
      ].join("\n")
    ]).map((command) => command.label)).toEqual(["py_compile", "pytest:astropy/io/ascii/tests/test_rst.py"]);
    expect(parseGateStatus("ok\nAI_DEV_TEAM_GATE_STATUS: approved")).toBe("approved");
    expect(parseGateStatus("AI_DEV_TEAM_GATE_STATUS: needs_revision")).toBe("needs_revision");
    expect(parseDelegationRequests(
      'AI_DEV_TEAM_DELEGATIONS:\n```json\n[{"agent":"local-worker","task":"check tests"},{"agent":"unknown","task":"skip"}]\n```',
      ["local-worker"],
      4
    )).toEqual([{ agent: "local-worker", task: "check tests" }]);
  });

  it("parses and renders structured scout synthesis artifacts", () => {
    const artifact = parseScoutSynthesisArtifact([
      "SCOUT_SYNTHESIS_JSON:",
      "```json",
      JSON.stringify({
        likely_files: [{ path: "src/parser.ts", symbol: "parse", reason: "Parser owns offsets.", sources: ["deepseek"] }],
        focused_tests: [{ command: "pnpm test parser.test.ts", purpose: "Covers the offset bug.", sources: ["qwen"] }],
        implementation_candidates: [{ approach: "Preserve offsets.", confidence: "medium", hidden_test_risk: "round-trip offsets", distinguishing_check: "parser regression", sources: ["deepseek", "qwen"] }]
      }),
      "```",
      "SCOUT_SYNTHESIS: legacy fallback"
    ].join("\n"));

    expect(artifact?.likely_files).toEqual([
      expect.objectContaining({ path: "src/parser.ts", symbol: "parse" })
    ]);
    const rendered = renderScoutSynthesisArtifactForBuilder(artifact ?? {});
    expect(rendered).toContain("SCOUT_SYNTHESIS:");
    expect(rendered).toContain("Likely Files:");
    expect(rendered).toContain("src/parser.ts#parse");
    expect(rendered).toContain("round-trip offsets");
  });

  it("ignores invalid scout synthesis JSON so callers can fall back to legacy text", () => {
    expect(parseScoutSynthesisArtifact("SCOUT_SYNTHESIS_JSON:\n```json\n{bad\n```\nSCOUT_SYNTHESIS: use this")).toBeNull();
  });
});

describe("decisiveTournamentWinner", () => {
  const command = (label: string) => ({ label, command: "sh", args: [label], timeoutMs: 1000 });
  const result = (label: string, status: PatchTournamentValidationResult["status"]): PatchTournamentValidationResult => (
    { label, command: label, status, stdout: "", stderr: "", durationMs: 1 }
  );
  const report = (
    primary: PatchTournamentValidationResult[],
    candidates: PatchTournamentValidationReport["candidates"],
    labels: string[] = ["py_compile"]
  ): PatchTournamentValidationReport => ({ commands: labels.map(command), primary, candidates });

  it("selects the sole candidate passing a command the primary fails", () => {
    const decision = decisiveTournamentWinner(
      report([result("py_compile", "failed")], [{ role: "candidate-a", results: [result("py_compile", "passed")] }]),
      true,
      [{ role: "candidate-a", diff: "diff --git a/x b/x" }]
    );
    expect(decision).toEqual({ kind: "candidate", role: "candidate-a", reason: expect.stringContaining("py_compile") });
  });

  it("keeps the primary when it is the sole passer", () => {
    const decision = decisiveTournamentWinner(
      report([result("py_compile", "passed")], [{ role: "candidate-a", results: [result("py_compile", "failed")] }]),
      true,
      [{ role: "candidate-a", diff: "diff --git a/x b/x" }]
    );
    expect(decision).toEqual({ kind: "primary", reason: expect.stringContaining("py_compile") });
  });

  it("returns null when everyone passes", () => {
    expect(decisiveTournamentWinner(
      report([result("py_compile", "passed")], [{ role: "candidate-a", results: [result("py_compile", "passed")] }]),
      true,
      [{ role: "candidate-a", diff: "diff --git a/x b/x" }]
    )).toBeNull();
  });

  it("returns null when everyone fails", () => {
    expect(decisiveTournamentWinner(
      report([result("py_compile", "failed")], [{ role: "candidate-a", results: [result("py_compile", "failed")] }]),
      true,
      [{ role: "candidate-a", diff: "diff --git a/x b/x" }]
    )).toBeNull();
  });

  it("returns null without validation commands", () => {
    expect(decisiveTournamentWinner(
      report([], [{ role: "candidate-a", results: [] }], []),
      true,
      [{ role: "candidate-a", diff: "diff --git a/x b/x" }]
    )).toBeNull();
  });

  it("keeps the primary when no candidate produced a patch", () => {
    const decision = decisiveTournamentWinner(
      report([result("py_compile", "passed")], [{ role: "candidate-a", results: [result("py_compile", "skipped")] }]),
      true,
      [{ role: "candidate-a", diff: "" }]
    );
    expect(decision).toEqual({ kind: "primary", reason: "no candidate produced a patch" });
  });

  it("selects the only candidate with a patch when the primary is empty", () => {
    const decision = decisiveTournamentWinner(
      report([result("py_compile", "passed")], [{ role: "candidate-a", results: [result("py_compile", "passed")] }]),
      false,
      [{ role: "candidate-a", diff: "diff --git a/x b/x" }]
    );
    expect(decision).toEqual({ kind: "candidate", role: "candidate-a", reason: "only this candidate produced a patch" });
  });

  it("returns null when a skipped contender leaves the evidence incomplete", () => {
    expect(decisiveTournamentWinner(
      report(
        [result("py_compile", "passed")],
        [
          { role: "candidate-a", results: [result("py_compile", "failed")] },
          { role: "candidate-b", results: [result("py_compile", "skipped")] }
        ]
      ),
      true,
      [
        { role: "candidate-a", diff: "diff --git a/x b/x" },
        { role: "candidate-b", diff: "diff --git a/y b/y" }
      ]
    )).toBeNull();
  });
});

function role(name: string, kind: "planner" | "orchestrator" | "worker" | "reviewer" | "tester") {
  return {
    id: name,
    kind,
    provider: "local",
    model: "local-ai",
    systemPromptPath: `${name}.md`,
    systemPrompt: `${name} prompt`
  };
}

class ReproThenFixEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ${input.purpose ?? ""}` };
    if (input.purpose === "repro-test") {
      await mkdir(join(input.workspace.path, ".ai-dev-team-repro"), { recursive: true });
      await writeFile(join(input.workspace.path, ".ai-dev-team-repro", "test_reproduction.py"), "def test_fixed():\n    assert open('answer.txt').read().strip() == 'fixed'\n");
      return { summary: "wrote reproduction test", usage: usage(0.001) };
    }
    if (input.role.includes("orchestrator") && input.purpose === "implementation") {
      await writeFile(join(input.workspace.path, "answer.txt"), "fixed\n");
    }
    if (input.role.includes("reviewer")) {
      return { summary: "Clean.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} done`, usage: usage(0.001) };
  }
}

// Build ships an engine missing the canonical range idiom; the acceptance stage writes a
// spec-derived test that fails, and the repair pass adds range support to satisfy it.
class AcceptanceGapThenFixEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ${input.purpose ?? ""}` };
    if (input.purpose === "acceptance-test" || (input.purpose ?? "").startsWith("acceptance-test-retry")) {
      await mkdir(join(input.workspace.path, ".ai-dev-team-acceptance"), { recursive: true });
      await writeFile(join(input.workspace.path, ".ai-dev-team-acceptance", "acceptance.test.ts"), "// asserts canonical SUM(A1:A3) range behavior\n");
      return { summary: "wrote acceptance tests", usage: usage(0.001) };
    }
    if ((input.purpose ?? "").startsWith("review-fix")) {
      await writeFile(join(input.workspace.path, "engine.txt"), "sum\nrange\n");
    }
    if (input.role.includes("reviewer")) {
      return { summary: "Clean.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} done`, usage: usage(0.001) };
  }
}

class ReproPortfolioEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ${input.purpose ?? ""}` };
    if (input.purpose === "repro-test") {
      await mkdir(join(input.workspace.path, ".ai-dev-team-repro"), { recursive: true });
      await writeFile(join(input.workspace.path, ".ai-dev-team-repro", "test_reproduction.py"), "probe\n");
      return { summary: "wrote reproduction probe", usage: usage(0.001) };
    }
    if (input.purpose === "implementation") {
      await writeFile(join(input.workspace.path, "answer.txt"), "primary\n");
      return { summary: "Primary wrote a plausible but wrong patch.", usage: usage(0.001) };
    }
    if (input.purpose?.startsWith("candidate-build:")) {
      await writeFile(join(input.workspace.path, "answer.txt"), "fixed\n");
      return { summary: "Candidate wrote the repro-satisfying patch.", usage: usage(0.001) };
    }
    if (input.purpose?.startsWith("patch-tournament-judge:")) {
      return { summary: "Judge should not run when repro validation is decisive.\nAI_DEV_TEAM_TOURNAMENT_DECISION: primary", usage: usage(0.001) };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} completed`, usage: usage(0.001) };
  }
}

class HangingPortfolioCandidateEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ${input.purpose ?? ""}` };
    if (input.purpose === "implementation") {
      await writeFile(join(input.workspace.path, "answer.txt"), "primary\n");
      return { summary: "Primary wrote a banked patch.", usage: usage(0.001) };
    }
    if (input.purpose?.startsWith("candidate-build:")) {
      await new Promise(() => undefined);
      return { summary: "unreachable" };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} completed`, usage: usage(0.001) };
  }
}

class PartialCandidateFailureEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ${input.purpose ?? ""}` };
    if (input.purpose === "implementation") {
      await writeFile(join(input.workspace.path, "answer.txt"), "primary\n");
      return { summary: "Primary wrote a banked patch.", usage: usage(0.001) };
    }
    if (input.purpose?.startsWith("candidate-build:")) {
      await writeFile(join(input.workspace.path, "answer.txt"), "candidate\n");
      throw new Error("candidate final summary repeated itself");
    }
    if (input.purpose?.startsWith("patch-tournament-judge:")) {
      return { summary: "Candidate patch is better.\nAI_DEV_TEAM_TOURNAMENT_DECISION: candidate:candidate-deepseek", usage: usage(0.001) };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} completed`, usage: usage(0.001) };
  }
}

class TandemEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ${input.context.reviewIterations}` };
    if (input.role.includes("gate")) {
      return { summary: "Gate approved.\nAI_DEV_TEAM_GATE_STATUS: approved", usage: usage(0.001) };
    }
    if (input.role.includes("reviewer")) {
      return { summary: `${input.role} reviewed.\nAI_DEV_TEAM_REVIEW_STATUS: clean`, usage: usage(0.001) };
    }
    return { summary: `${input.role} completed ${input.prompt.slice(0, 40)}`, usage: usage(0.001) };
  }
}

class PlanningArtifactEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ${input.purpose ?? ""}` };
    if (input.purpose?.startsWith("planning-artifact-review")) {
      return { summary: "Artifact is good enough to freeze.\nAI_DEV_TEAM_GATE_STATUS: approved", usage: usage(0.001) };
    }
    if (input.role === "reviewer") {
      return { summary: "Review clean.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    if (input.role === "tester") {
      return { summary: "Tests passed.", usage: usage(0.001) };
    }
    return { summary: `${input.role} completed ${input.purpose ?? ""}`, usage: usage(0.001) };
  }
}

class CostlyEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    return { summary: `${input.role} done`, usage: usage(0.03) };
  }
}

class DestructiveToolEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "tool.start", message: "Tool bash started", payload: { toolName: "bash", input: { command: "rm -rf ." } } };
    return { summary: `${input.role} should not complete` };
  }
}

class ReleaseAttemptEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "orchestrator") {
      yield {
        type: "tool.policy.denied",
        message: "Tool policy blocked a release/deploy/publish command",
        payload: { action: "block", category: "release", toolName: "bash", command: "git push origin feature" }
      };
      yield { type: "tool.start", message: "Tool bash started", payload: { toolName: "bash", input: { command: "git push origin feature" } } };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class FinalGateUnavailableEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "final-review-frontier") {
      throw new Error("Provider returned stopReason=error: Request timed out.");
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} done`, usage: usage(0.001) };
  }
}

class FinalGateTransientUnavailableEngine implements CodingEngine {
  private failedOnce = false;

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "final-review-frontier") {
      if (!this.failedOnce) {
        this.failedOnce = true;
        throw new Error("Provider returned stopReason=error: Request timed out.");
      }
      return { summary: "Approved.\nAI_DEV_TEAM_GATE_STATUS: approved", usage: usage(0.001) };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} done`, usage: usage(0.001) };
  }
}

class UnknownToolEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "tool.start", message: "Tool custom started", payload: { toolName: "custom-tool", input: { operation: "inspect" } } };
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class CapturingContextEngine implements CodingEngine {
  prompts: string[] = [];

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    this.prompts.push(input.prompt);
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class RepoRoutingChatEngine implements CodingEngine {
  readonly inputs: EngineRunInput[] = [];

  constructor(private readonly chatSummary: string) {}

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    this.inputs.push(input);
    yield { type: "message", message: `${input.role} ran` };
    if (input.purpose === "chat") return { summary: this.chatSummary };
    if (input.role === "reviewer") return { summary: "Review clean.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    return { summary: `${input.role} completed` };
  }
}

class RootCommitChatEngine implements CodingEngine {
  private committed = false;

  constructor(private readonly repositoryPath: string) {}

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.purpose === "chat") {
      return { summary: "Building in root.\nAI_DEV_TEAM_INTENT: build" };
    }
    if (input.purpose === "implementation" && !this.committed) {
      this.committed = true;
      await writeFile(join(this.repositoryPath, "README.md"), "after\n");
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: "AI Dev Team Test",
        GIT_AUTHOR_EMAIL: "ai-dev-team@example.test",
        GIT_COMMITTER_NAME: "AI Dev Team Test",
        GIT_COMMITTER_EMAIL: "ai-dev-team@example.test"
      };
      await execFileAsync("git", ["add", "README.md"], { cwd: this.repositoryPath, env });
      await execFileAsync("git", ["commit", "-m", "Agent change"], { cwd: this.repositoryPath, env });
    }
    if (input.role === "reviewer") return { summary: "Review clean.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    return { summary: `${input.role} completed` };
  }
}

class ReviewSynthesisEngine implements CodingEngine {
  prompts: string[] = [];

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    this.prompts.push(input.prompt);
    yield { type: "message", message: `${input.role} ran` };
    if (input.prompt.includes("Current pass: review-synthesis")) {
      return { summary: "Synthesized report: CI and README need attention.\nAI_DEV_TEAM_REVIEW_STATUS: needs_fix" };
    }
    if (input.role === "reviewer") {
      return { summary: "DeepSeek review found missing CI.\nAI_DEV_TEAM_REVIEW_STATUS: needs_fix" };
    }
    if (input.role === "reviewer-mimo") {
      return { summary: "MiMo review found README gaps.\nAI_DEV_TEAM_REVIEW_STATUS: needs_fix" };
    }
    return { summary: `${input.role} done` };
  }
}

class ReviewDelegatingSynthesisEngine extends ReviewSynthesisEngine {
  private delegated = false;

  override async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    if (input.role === "orchestrator" && input.purpose === "review-orchestration" && input.runDelegation && !this.delegated) {
      this.delegated = true;
      this.prompts.push(input.prompt);
      yield { type: "message", message: "orchestrator ran" };
      const results = await Promise.all([
        input.runDelegation({ agent: "local-worker", task: "Inventory repo files" }),
        input.runDelegation({ agent: "deepseek-flash-worker", task: "Check dependency config" })
      ]);
      return { summary: `Orchestrator used delegates:\n${results.map((result) => result.summary).join("\n")}` };
    }
    return yield* super.run(input);
  }
}

class ReviewerDelegatingEngine extends ReviewSynthesisEngine {
  private delegated = false;

  override async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    if (input.role === "reviewer" && input.purpose === "review-1" && input.runDelegation && !this.delegated) {
      this.delegated = true;
      yield { type: "message", message: "reviewer ran" };
      const result = await input.runDelegation({ agent: "local-worker", task: "Collect repo test commands and config evidence" });
      return { summary: `Reviewer used local evidence:\n${result.summary}\nAI_DEV_TEAM_REVIEW_STATUS: clean` };
    }
    if (input.role === "local-worker") {
      return { summary: "Local evidence: found pnpm test and config files.", usage: usage(0) };
    }
    return yield* super.run(input);
  }
}

class ImplementationScoutEngine implements CodingEngine {
  orchestratorSawScout = false;

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "deepseek-flash-worker" && input.purpose === "delegate:implementation-scout") {
      return { summary: "SCOUT_SUMMARY: inspect parser edge cases and add a focused regression test.", usage: usage(0.001) };
    }
    if (input.role === "orchestrator" && input.purpose === "implementation") {
      this.orchestratorSawScout = input.prompt.includes("SCOUT_SUMMARY: inspect parser edge cases");
      return { summary: "Implemented with scout evidence.", usage: usage(0.001) };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} done`, usage: usage(0.001) };
  }
}

class ImplementationScoutSynthesisEngine implements CodingEngine {
  synthesizerSawBothScouts = false;
  orchestratorSawSynthesis = false;
  orchestratorSawRawScout = false;
  synthesisPrompt = "";
  orchestratorPrompt = "";
  scoutPrompts: string[] = [];

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.purpose === "delegate:implementation-scout" && input.role === "deepseek-flash-worker") {
      this.scoutPrompts.push(input.prompt);
      return { summary: "RAW_DEEPSEEK_SCOUT: inspect parser edge cases.", usage: usage(0.001) };
    }
    if (input.purpose === "delegate:implementation-scout" && input.role === "qwen-worker") {
      this.scoutPrompts.push(input.prompt);
      return { summary: "RAW_QWEN_SCOUT: add a focused regression test.", usage: usage(0.001) };
    }
    if (input.purpose === "implementation-scout-synthesis" && input.role === "scout-synthesizer") {
      this.synthesisPrompt = input.prompt;
      this.synthesizerSawBothScouts = input.prompt.includes("RAW_DEEPSEEK_SCOUT") && input.prompt.includes("RAW_QWEN_SCOUT");
      return {
        summary: [
          "SCOUT_SYNTHESIS_JSON:",
          "```json",
          JSON.stringify({
            likely_files: [
              { path: "src/parser.ts", reason: "DeepSeek saw parser edge-case handling here.", sources: ["deepseek-flash-worker"] }
            ],
            focused_tests: [
              { command: "pnpm test parser.test.ts", purpose: "Qwen suggested a focused parser regression.", sources: ["qwen-worker"] }
            ],
            implementation_candidates: [
              {
                approach: "Preserve parser offsets while handling the edge case.",
                confidence: "medium",
                hidden_test_risk: "hidden offset risk",
                distinguishing_check: "Run the parser regression before and after the fix.",
                sources: ["deepseek-flash-worker", "qwen-worker"]
              }
            ],
            consensus: [],
            disagreements: [],
            edge_cases: [],
            wrong_fixes_to_avoid: [],
            open_questions: []
          }),
          "```",
          "SCOUT_SYNTHESIS: inspect parser edge cases and add a focused regression test."
        ].join("\n"),
        usage: usage(0.001)
      };
    }
    if (input.role === "orchestrator" && input.purpose === "implementation") {
      this.orchestratorPrompt = input.prompt;
      this.orchestratorSawSynthesis = input.prompt.includes("SCOUT_SYNTHESIS:") && input.prompt.includes("src/parser.ts");
      this.orchestratorSawRawScout = input.prompt.includes("RAW_DEEPSEEK_SCOUT") || input.prompt.includes("RAW_QWEN_SCOUT");
      return { summary: "Implemented with synthesized scout evidence.", usage: usage(0.001) };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} done`, usage: usage(0.001) };
  }
}

class UnmarkedMimoReviewEngine extends ReviewSynthesisEngine {
  public mimoCalls = 0;

  override async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    if (input.role === "reviewer-mimo") {
      this.mimoCalls += 1;
      yield { type: "message", message: `mimo call ${this.mimoCalls}` };
      // Substantive review but WITHOUT the AI_DEV_TEAM_REVIEW_STATUS marker: the verdict must be
      // inferred from the prose (a concern is flagged -> needs_fix), with no second model call.
      return { summary: "MiMo found README evidence gaps and the data handling is incorrect." };
    }
    return yield* super.run(input);
  }
}

class AdvisoryIgnoredEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ${input.purpose ?? ""}` };
    if (input.purpose === "review-advisory-1") {
      return { summary: "The advisory finding is speculative and does not apply.\nAI_DEV_TEAM_ADVISORY_REVIEW_DECISION: ignored", usage: usage(0.001) };
    }
    if (input.role === "reviewer-deepseek") {
      return { summary: "DeepSeek thinks a fix may be missing.\nAI_DEV_TEAM_REVIEW_STATUS: needs_fix", usage: usage(0.001) };
    }
    if (input.role === "reviewer") {
      return { summary: "Primary review is clean.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} completed`, usage: usage(0.001) };
  }
}

class AdvisoryAcceptedEngine implements CodingEngine {
  private reviewCalls = 0;

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ${input.purpose ?? ""}` };
    if (input.purpose === "review-advisory-1") {
      return { summary: "Accepted the advisory finding and applied a targeted fix.\nAI_DEV_TEAM_ADVISORY_REVIEW_DECISION: accepted", usage: usage(0.001) };
    }
    if (input.role === "reviewer-deepseek" && input.purpose === "review-partner-1") {
      return { summary: "DeepSeek found a missing edge-case fix.\nAI_DEV_TEAM_REVIEW_STATUS: needs_fix", usage: usage(0.001) };
    }
    if (input.role === "reviewer-deepseek") {
      return { summary: "Advisory review is now clean.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    if (input.role === "reviewer") {
      this.reviewCalls += 1;
      return { summary: `Primary review ${this.reviewCalls} is clean.\nAI_DEV_TEAM_REVIEW_STATUS: clean`, usage: usage(0.001) };
    }
    return { summary: `${input.role} completed`, usage: usage(0.001) };
  }
}

class PatchTournamentEngine implements CodingEngine {
  private judgeCalls = 0;

  constructor(private readonly options: { requestTournament?: boolean; requestTournamentFromImplementation?: boolean; judgeUnknownOnce?: boolean; judgeAlwaysUnknown?: boolean; judgeHybrid?: boolean } = {}) {}

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ${input.purpose ?? ""}` };
    if (input.purpose === "patch-tournament-preflight:implementation") {
      return {
        summary: this.options.requestTournament
          ? "AI_DEV_TEAM_PATCH_TOURNAMENT_REQUESTED: yes - hidden-test risk\nAI_DEV_TEAM_PATCH_TOURNAMENT_CANDIDATES: 1"
          : "AI_DEV_TEAM_PATCH_TOURNAMENT_REQUESTED: no",
        usage: usage(0.001)
      };
    }
    if (input.purpose === "implementation") {
      await writeFile(join(input.workspace.path, "answer.txt"), "primary\n");
      return {
        summary: this.options.requestTournamentFromImplementation
          ? "Primary wrote a plausible patch.\nAI_DEV_TEAM_PATCH_TOURNAMENT_REQUESTED: yes - hidden-test risk\nAI_DEV_TEAM_PATCH_TOURNAMENT_CANDIDATES: 1"
          : "Primary wrote a plausible patch.",
        usage: usage(0.001)
      };
    }
    if (input.purpose?.startsWith("review-fix-")) {
      await writeFile(join(input.workspace.path, "answer.txt"), "primary\n");
      return { summary: "Primary repair wrote a still-plausible patch.", usage: usage(0.001) };
    }
    if (input.purpose?.startsWith("candidate-build:")) {
      await writeFile(join(input.workspace.path, "answer.txt"), "candidate\n");
      return { summary: "Candidate wrote the better patch.", usage: usage(0.001) };
    }
    if (input.purpose?.startsWith("patch-tournament-judge:") && !input.purpose.endsWith("-retry")) {
      this.judgeCalls += 1;
      if (this.options.judgeAlwaysUnknown || (this.options.judgeUnknownOnce && this.judgeCalls === 1)) {
        return { summary: "Candidate patch is more targeted, but I forgot the marker.", usage: usage(0.001) };
      }
      if (this.options.judgeHybrid) {
        return { summary: "I would blend both patches.\nAI_DEV_TEAM_TOURNAMENT_DECISION: hybrid", usage: usage(0.001) };
      }
      return { summary: "Candidate patch is more targeted.\nAI_DEV_TEAM_TOURNAMENT_DECISION: candidate:candidate-deepseek", usage: usage(0.001) };
    }
    if (input.purpose?.startsWith("patch-tournament-judge:") && input.purpose.endsWith("-retry")) {
      if (this.options.judgeAlwaysUnknown) {
        return { summary: "Still no marker.", usage: usage(0.001) };
      }
      return { summary: "Candidate patch is more targeted.\nAI_DEV_TEAM_TOURNAMENT_DECISION: candidate:candidate-deepseek", usage: usage(0.001) };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean", usage: usage(0.001) };
    }
    return { summary: `${input.role} completed`, usage: usage(0.001) };
  }
}

function usage(totalCostUsd: number) {
  return {
    inputTokens: 100,
    outputTokens: 20,
    totalCostUsd
  };
}

class RecordingJobStore extends InMemoryJobStore {
  readonly jobStatusUpdates: string[] = [];

  override async updateJobStatus(...args: Parameters<InMemoryJobStore["updateJobStatus"]>): ReturnType<InMemoryJobStore["updateJobStatus"]> {
    this.jobStatusUpdates.push(args[1]);
    return super.updateJobStatus(...args);
  }
}

class AbortBeforeCompletionStore extends InMemoryJobStore {
  private raced = false;

  override async transitionJobStatus(...args: Parameters<InMemoryJobStore["transitionJobStatus"]>): ReturnType<InMemoryJobStore["transitionJobStatus"]> {
    const [jobId, expectedStatus, status] = args;
    if (!this.raced && expectedStatus === "running" && status === "completed") {
      this.raced = true;
      await super.transitionJobStatus(jobId, "running", "aborted", { currentStep: null, errorMessage: "Stopped at completion" });
    }
    return super.transitionJobStatus(...args);
  }
}

class AbortDuringPublicationGateStore extends InMemoryJobStore {
  private raced = false;

  override async transitionJobStatus(...args: Parameters<InMemoryJobStore["transitionJobStatus"]>): ReturnType<InMemoryJobStore["transitionJobStatus"]> {
    const [jobId, expectedStatus, status] = args;
    if (!this.raced && expectedStatus === "completed" && status === "completed") {
      this.raced = true;
      await super.updateJobStatus(jobId, "aborted", { currentStep: null, errorMessage: "Stopped before publication" });
    }
    return super.transitionJobStatus(...args);
  }
}

function testConfig(pipeline: string[], delegateAgents: string[] = []): AppConfig {
  return {
    ...appConfigDefaults(),
    configPath: "memory",
    workspaces: [{ id: "demo", label: "Demo", path: "/tmp/demo" }],
    pipeline,
    workflow: {
      planner: "planner",
      orchestrator: "orchestrator",
      reviewer: "reviewer",
      delegateAgents,
      maxDelegationsPerPass: 4,
      maxReviewIterations: 3
    },
    roles: {
      planner: role("planner", "planner"),
      orchestrator: role("orchestrator", "orchestrator"),
      reviewer: role("reviewer", "reviewer"),
      "local-worker": role("local-worker", "worker"),
      "test-worker": role("test-worker", "worker")
    }
  };
}

function appConfigDefaults(): Pick<AppConfig, "workspaceRoot" | "budget" | "workflowProfiles" | "toolPolicy" | "benchmark" | "workspaceIsolation" | "hooks" | "memory" | "mcp" | "slashCommands" | "routing" | "github" | "loopEngineering" | "externalActions"> {
  return {
    workspaceRoot: { id: "root", label: "Workspace root", path: "/tmp/ai-dev-team-root", isolation: { mode: "shared", cleanup: "never", subagents: "shared" } },
    budget: { jobSoftCapUsd: null, jobHardCapUsd: null },
    toolPolicy: "strict",
    workflowProfiles: {
      enabled: false,
      defaultProfile: "default",
      profiles: {
        default: {
          id: "default",
          priority: 0,
          match: { promptIncludes: [] },
          tandemPlanning: true,
          tandemReview: true,
          tandemBuild: "off",
          frontierGate: "off",
          humanApprovalRequired: false,
          maxReviewIterations: 3,
          hardCapUsd: null,
          finalSmokeTest: false,
          riskLabels: []
        }
      }
    },
    benchmark: {
      enabled: false,
      disableProductSurfaces: true,
      persistentCrossTaskMemory: false,
      maxWallTimeMinutes: null,
      outputDirectory: ".ai-dev-team/bench",
      totalBudgetUsd: null,
      toolPolicy: "strict",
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
      disabledForMicroEval: {
        tandemBuild: true,
        frontierGates: true,
        broadWebAccess: true,
        longHorizonRetries: true
      },
      artifacts: {
        costLogging: true,
        eventLogging: true,
        patchExport: true,
        contextPackExport: true,
        officialEvalOutput: true
      }
    },
    workspaceIsolation: { mode: "shared", cleanup: "never", subagents: "shared" },
    hooks: {},
    memory: { enabled: false, instructionFiles: [], maxBytes: 65536, failurePatterns: [] },
    mcp: { servers: {} },
    slashCommands: [],
    routing: { rules: [] },
    github: { enabled: false, commandPrefix: "/ai-dev-team", apiBaseUrl: "https://api.github.com", publishPullRequests: true, requireApprovalForWebhooks: true, branchPrefix: "ai-dev-team" },
    loopEngineering: loopEngineeringConfigForTest(),
    externalActions: {
      requireApproval: ["merge_pull_request", "deploy", "paid_action", "public_exposure"],
      allowAutonomous: ["push_branch", "open_pull_request"]
    }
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

function workflowProfilesForTest(): AppConfig["workflowProfiles"] {
  return {
    enabled: true,
    defaultProfile: "default",
    profiles: {
      cheap: {
        id: "cheap",
        priority: 10,
        match: { promptIncludes: ["typo", "docs"], maxPromptChars: 500 },
        tandemPlanning: false,
        tandemReview: false,
        tandemBuild: "off",
        frontierGate: "off",
        humanApprovalRequired: false,
        maxReviewIterations: 1,
        hardCapUsd: 0.5,
        finalSmokeTest: false,
        riskLabels: []
      },
      default: {
        id: "default",
        priority: 0,
        match: { promptIncludes: [] },
        tandemPlanning: false,
        tandemReview: true,
        tandemBuild: "off",
        frontierGate: "off",
        humanApprovalRequired: false,
        maxReviewIterations: 2,
        hardCapUsd: 1.5,
        finalSmokeTest: false,
        riskLabels: []
      },
      hard: {
        id: "hard",
        priority: 20,
        match: { promptIncludes: ["architecture", "refactor", "concurrency", "performance"] },
        tandemPlanning: true,
        tandemReview: true,
        tandemBuild: "off",
        frontierGate: "off",
        humanApprovalRequired: false,
        maxReviewIterations: 2,
        hardCapUsd: 3,
        finalSmokeTest: false,
        riskLabels: ["hard"]
      }
    }
  };
}

class NeedsFixThenCleanEngine implements CodingEngine {
  private reviewCount = 0;

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "reviewer") {
      this.reviewCount += 1;
      const clean = this.reviewCount > 1;
      return {
        summary: clean ? "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" : "Bug remains.\nAI_DEV_TEAM_REVIEW_STATUS: needs_fix"
      };
    }
    return { summary: `${input.role} done` };
  }
}

class ToolDelegatingEngine implements CodingEngine {
  private delegated = false;

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "orchestrator" && input.runDelegation && !this.delegated) {
      this.delegated = true;
      const result = await input.runDelegation({ agent: "local-worker", task: "Inspect the docs" });
      return { summary: `Integrated worker result: ${result.summary}` };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class SecretProbeToolEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "tool.start", message: "Tool bash started", payload: { toolName: "bash", input: { command: "env | grep -i python" } } };
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class PreflightSecretDeniedEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield {
      type: "tool.policy.denied",
      message: "Tool policy blocked a command that may expose secrets",
      payload: {
        action: "block",
        category: "secret_touching",
        reason: "Tool policy blocked a command that may expose secrets",
        toolName: "bash",
        command: "env | grep -i app",
        source: "pi_preflight"
      }
    };
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} recovered with safe inspection` };
  }
}

class EnvFilenameDiscoveryEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield {
      type: "tool.start",
      message: "Tool bash started",
      payload: {
        toolName: "bash",
        input: { command: "git ls-files | grep -i '\\.env$\\|\\.pem$\\|\\.key$\\|service.*account.*json' || echo \"No tracked secret files found\"" }
      }
    };
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class SecretFileReadEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "tool.start", message: "Tool bash started", payload: { toolName: "bash", input: { command: "cat .env" } } };
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class ScoutPolicyBlockEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    if (input.role === "local-worker" && input.purpose?.includes("review-orchestration")) {
      yield { type: "tool.start", message: "Tool bash started", payload: { toolName: "bash", args: { command: "env" } } };
      return { summary: "blocked scout" };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    if (input.role === "reviewer-mimo") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    if (input.role === "orchestrator" && input.purpose === "review-orchestration" && input.runDelegation) {
      const result = await input.runDelegation({ agent: "local-worker", task: "Inspect repo safely" });
      return { summary: `Orchestrator continued after delegate: ${result.summary}` };
    }
    if (input.role === "orchestrator") {
      return { summary: "Synthesized report.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class LoopingScoutEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    if (input.role === "mimo-cheap-worker" && input.purpose?.includes("review-orchestration")) {
      for (let index = 0; index < 3005; index += 1) {
        yield { type: "message.delta", message: "repeat " };
      }
      return { summary: "loop ended" };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    if (input.role === "reviewer-mimo") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    if (input.role === "orchestrator" && input.purpose === "review-orchestration" && input.runDelegation) {
      const result = await input.runDelegation({ agent: "mimo-cheap-worker", task: "Inspect repo safely" });
      return { summary: `Orchestrator continued after delegate: ${result.summary}` };
    }
    if (input.role === "orchestrator") {
      return { summary: "Synthesized report.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class LoopingImplementationDelegateEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    if (input.role === "mimo-cheap-worker" && input.purpose?.startsWith("delegate:implementation")) {
      for (let index = 0; index < 80; index += 1) {
        yield { type: "message.delta", message: "Now let me read the key navigation/header components. " };
      }
      return { summary: "loop ended" };
    }
    if (input.role === "orchestrator" && input.purpose === "implementation" && input.runDelegation) {
      const result = await input.runDelegation({ agent: "mimo-cheap-worker", task: "Inspect key navigation/header components" });
      return { summary: `Orchestrator continued after delegate: ${result.summary}` };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class AbortAwareEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} started` };
    if (input.abortSignal?.aborted) {
      yield { type: "engine.aborted", message: `${input.role} aborted` };
      return { summary: `${input.role} aborted` };
    }
    await new Promise<void>((resolve) => {
      input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      setTimeout(resolve, 2000);
    });
    if (input.abortSignal?.aborted) {
      yield { type: "engine.aborted", message: `${input.role} aborted` };
      return { summary: `${input.role} aborted` };
    }
    return { summary: `${input.role} done` };
  }
}

class ParallelDelegatingEngine implements CodingEngine {
  activeWorkers = 0;
  maxActiveWorkers = 0;

  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "orchestrator") {
      return {
        summary: [
          "Delegate in parallel.",
          "AI_DEV_TEAM_DELEGATIONS:",
          "```json",
          "[",
          "{\"agent\":\"local-worker\",\"task\":\"Do task A\"},",
          "{\"agent\":\"test-worker\",\"task\":\"Do task B\"}",
          "]",
          "```"
        ].join("\n")
      };
    }
    if (input.role === "local-worker" || input.role === "test-worker") {
      this.activeWorkers += 1;
      this.maxActiveWorkers = Math.max(this.maxActiveWorkers, this.activeWorkers);
      await new Promise((resolve) => setTimeout(resolve, 20));
      this.activeWorkers -= 1;
      return { summary: `${input.role} done` };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class TwoLocalDelegatesEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "orchestrator" && input.purpose === "implementation") {
      return {
        summary: [
          "Delegate two local workers.",
          "AI_DEV_TEAM_DELEGATIONS:",
          "```json",
          "[",
          "{\"agent\":\"local-worker\",\"task\":\"Inventory repo files\"},",
          "{\"agent\":\"test-worker\",\"task\":\"Summarize docs\"}",
          "]",
          "```"
        ].join("\n")
      };
    }
    if (input.role === "local-worker" || input.role === "test-worker") {
      return { summary: `${input.role} done` };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

class LocalVerificationDelegateEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "orchestrator" && input.purpose === "implementation") {
      return {
        summary: [
          "Delegate verification.",
          "AI_DEV_TEAM_DELEGATIONS:",
          "```json",
          "[",
          "{\"agent\":\"local-worker\",\"task\":\"Run npx playwright test and certify the final browser verification\"}",
          "]",
          "```"
        ].join("\n")
      };
    }
    if (input.role === "reviewer") {
      return { summary: "Looks good.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

async function waitForEvent(store: InMemoryJobStore, jobId: string, type: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 1500) {
    const events = await store.listEvents(jobId);
    if (events.some((event) => event.type === type)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for event: ${type}`);
}

describe("parseChatIntent", () => {
  it("reads the marker, prefers the last, and defaults to chat", () => {
    expect(parseChatIntent("Here you go\n\nAI_DEV_TEAM_INTENT: build")).toBe("build");
    expect(parseChatIntent("ai_dev_team_intent: CLARIFY")).toBe("clarify");
    expect(parseChatIntent("AI_DEV_TEAM_INTENT: plan\nthen\nAI_DEV_TEAM_INTENT: review")).toBe("review");
    expect(parseChatIntent("no marker here")).toBe("chat");
    expect(parseChatIntent("AI_DEV_TEAM_INTENT: nonsense")).toBe("chat");
    expect(parseChatIntent(null)).toBe("chat");
  });
});

describe("engineStepGuardProfile", () => {
  const candidateProfile = (roleConfig: { id: string; provider: string; model: string }) =>
    engineStepGuardProfile({ purpose: "candidate-build:1", role: roleConfig.id, roleConfig } as unknown as Parameters<typeof engineStepGuardProfile>[0]);

  it("enables repetition detection for portfolio candidates and tightens MiMo's runaway window", () => {
    const mimo = candidateProfile({ id: "orchestrator-mimo", provider: "xiaomi", model: "mimo-v2.5-pro" });
    expect(mimo?.repeatedWindowHits).toBeGreaterThan(0);
    expect(mimo?.repeatedPhraseHits).toBeGreaterThan(0);
    expect(mimo?.runtimeGuardMs).toBe(480_000);

    const deepseek = candidateProfile({ id: "orchestrator-deepseek", provider: "deepseek", model: "deepseek-v4-pro" });
    expect(deepseek?.repeatedWindowHits).toBeGreaterThan(0);
    expect(deepseek?.repeatedPhraseHits).toBeGreaterThan(0);
    expect(deepseek?.runtimeGuardMs).toBe(900_000);
  });
});

describe("chat mode", () => {
  function implementationStarted(events: Array<{ type: string; role: string | null; payload: Record<string, unknown> }>): boolean {
    return events.some((event) => event.type === "step.start" && event.payload.purpose === "implementation");
  }

  it("keeps the shipped chat prompt aligned with root manual publication", async () => {
    const prompt = await readFile("config/prompts/chat.md", "utf8");

    expect(prompt).not.toContain("AI_DEV_TEAM_BUILD_REPOS");
    expect(prompt).toContain("the escalation stays in the mounted root");
    expect(prompt).toContain("manual review and publication");
  });

  it("answers in chat without launching the build team", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Question", prompt: "How does auth work here?", mode: "chat" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new MockEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "job.intent.selected")?.payload.intent).toBe("chat");
    expect(implementationStarted(events)).toBe(false);
    expect(events.find((event) => event.type === "pipeline.completed")?.payload.mode).toBe("chat");
  });

  it("escalates to a full build in the same job when the chat intent is build", async () => {
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "demo", title: "Build", prompt: "Please ESCALATE_BUILD the fix", mode: "chat" },
      config.workspaces[0],
      config.pipeline
    );

    await runPipeline(store, config, job, new MockEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.find((event) => event.type === "job.intent.escalated")?.payload.to).toBe("full");
    expect(implementationStarted(events)).toBe(true);
  });

  it("escalates a chat in the working root without asking which repo", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-root-"));
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaceRoot = { id: "root", label: "Workspace root", path: dir, isolation: { mode: "shared", cleanup: "never", subagents: "shared" } };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "root", title: "Build", prompt: "Please ESCALATE_BUILD the fix", mode: "chat" },
      config.workspaceRoot,
      config.pipeline
    );

    await runPipeline(store, config, job, new MockEngine());

    const completed = await store.getJob(job.job.id);
    expect(completed?.job.status).toBe("completed");
    const events = await store.listEvents(job.job.id);
    expect(events.some((event) => event.type === "job.intent.selected" && event.payload.intent === "clarify")).toBe(false);
    expect(events.find((event) => event.type === "job.intent.escalated")?.payload.to).toBe("full");
    expect(implementationStarted(events)).toBe(true);
  });

  it("surfaces committed-only root changes for manual publication", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "ai-dev-team-root-commit-"));
    const repoDir = join(rootDir, "service");
    await mkdir(repoDir);
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "AI Dev Team Test",
      GIT_AUTHOR_EMAIL: "ai-dev-team@example.test",
      GIT_COMMITTER_NAME: "AI Dev Team Test",
      GIT_COMMITTER_EMAIL: "ai-dev-team@example.test"
    };
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir, env: gitEnv });
    await writeFile(join(repoDir, "README.md"), "before\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir, env: gitEnv });
    await execFileAsync("git", ["commit", "-m", "Initial"], { cwd: repoDir, env: gitEnv });

    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaceRoot = {
      id: "root",
      label: "Workspace root",
      path: rootDir,
      isolation: { mode: "shared", cleanup: "never", subagents: "shared" }
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "root", title: "Build", prompt: "Update the service", mode: "chat" },
      config.workspaceRoot,
      config.pipeline
    );

    await runPipeline(store, config, job, new RootCommitChatEngine(repoDir));

    const events = await store.listEvents(job.job.id);
    const diff = events.find((event) => event.type === "workspace.diff" && event.payload.root === true);
    expect(diff?.payload.changeKind).toBe("modified");
    expect(diff?.payload.preexistingChanges).toBe(false);
    expect(diff?.payload.diff).toContain("+after");
    expect(events.some((event) => event.type === "changes.ready")).toBe(true);
    expect(events.some((event) => event.type === "github.published")).toBe(false);
    expect((await execFileAsync("git", ["status", "--porcelain"], { cwd: repoDir })).stdout).toBe("");
  });

  it("surfaces a root inspection failure instead of treating it as no changes", async () => {
    const parent = await mkdtemp(join(tmpdir(), "ai-dev-team-root-missing-"));
    const missingRoot = join(parent, "missing");
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaceRoot = {
      id: "root",
      label: "Missing root",
      path: missingRoot,
      isolation: { mode: "shared", cleanup: "never", subagents: "shared" }
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob(
      { workspaceId: "root", title: "Build", prompt: "Update the service", mode: "full" },
      config.workspaceRoot,
      config.pipeline
    );
    await store.updateJobStatus(job.job.id, "running");

    await runPipeline(store, config, job, new MockEngine());

    const completed = await store.getJob(job.job.id);
    const events = await store.listEvents(job.job.id);
    expect(completed?.job.status).toBe("failed");
    expect(events.some((event) => event.type === "workspace.inspection.failed")).toBe(true);
    expect(events.some((event) => event.type === "changes.ready" || event.type === "github.published")).toBe(false);
  });

  it("keeps an explicitly selected workspace authoritative when chat routing names another repo", async () => {
    const selectedDir = await mkdtemp(join(tmpdir(), "ai-dev-team-selected-chat-"));
    const rootDir = await mkdtemp(join(tmpdir(), "ai-dev-team-selected-root-"));
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    const selected = {
      id: "selected",
      label: "Selected service",
      path: selectedDir,
      isolation: { mode: "shared" as const, cleanup: "never" as const, subagents: "shared" as const }
    };
    config.workspaces = [selected];
    config.workspaceRoot = { id: "root", label: "All repositories", path: rootDir, isolation: { mode: "shared", cleanup: "never", subagents: "shared" } };
    const store = new InMemoryJobStore();
    await store.upsertGitHubRepository({
      repositoryId: 7,
      installationId: 9,
      fullName: "other-org/other-service",
      private: true,
      defaultBranch: "main",
      cloneUrl: "https://github.com/other-org/other-service.git",
      htmlUrl: "https://github.com/other-org/other-service"
    });
    const engine = new RepoRoutingChatEngine(
      "Routing elsewhere.\nAI_DEV_TEAM_INTENT: build\nAI_DEV_TEAM_BUILD_REPOS: other-org/other-service"
    );
    const job = await store.createJob(
      { workspaceId: selected.id, title: "Build", prompt: "Please implement the fix", mode: "chat" },
      selected,
      config.pipeline
    );

    await runPipeline(store, config, job, engine);

    const chatInput = engine.inputs.find((input) => input.purpose === "chat");
    expect(chatInput?.prompt).toContain("explicitly scoped to the selected workspace Selected service");
    expect(chatInput?.prompt).toContain("selection is authoritative");
    const implementationInput = engine.inputs.find((input) => input.purpose === "implementation");
    expect(implementationInput?.workspace.id).toBe(selected.id);
    expect(implementationInput?.workspace.path).toBe(selectedDir);
    const events = await store.listEvents(job.job.id);
    expect(events.some((event) => event.type === "job.workspace.rebound" || event.type === "job.workspace.rebind_skipped")).toBe(false);
  });

  it("keeps a model-emitted repository marker root-scoped and manual", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "ai-dev-team-root-chat-prompt-"));
    const config = testConfig(["planner", "orchestrator", "reviewer"]);
    config.workspaceRoot = { id: "root", label: "All repositories", path: rootDir, isolation: { mode: "shared", cleanup: "never", subagents: "shared" } };
    const store = new InMemoryJobStore();
    await store.upsertGitHubRepository({
      repositoryId: 8,
      installationId: 10,
      fullName: "example-org/example-api",
      private: true,
      defaultBranch: "main",
      cloneUrl: "https://github.com/example-org/example-api.git",
      htmlUrl: "https://github.com/example-org/example-api"
    });
    const engine = new RepoRoutingChatEngine(
      "Routing elsewhere.\nAI_DEV_TEAM_INTENT: build\nAI_DEV_TEAM_BUILD_REPOS: example-org/example-api"
    );
    const job = await store.createJob(
      { workspaceId: "root", title: "Question", prompt: "Which service owns this API?", mode: "chat" },
      config.workspaceRoot,
      config.pipeline
    );

    await runPipeline(store, config, job, engine);

    const chatPrompt = engine.inputs.find((input) => input.purpose === "chat")?.prompt;
    expect(chatPrompt).toContain("root-scoped session");
    expect(chatPrompt).toContain("manual review and publication");
    expect(chatPrompt).not.toContain("AI_DEV_TEAM_BUILD_REPOS");
    expect(chatPrompt).not.toContain("explicitly scoped to the selected workspace");
    const implementationInput = engine.inputs.find((input) => input.purpose === "implementation");
    expect(implementationInput?.workspace.id).toBe("root");
    expect(implementationInput?.workspace.path).toBe(rootDir);
    const events = await store.listEvents(job.job.id);
    expect(events.some((event) => event.type === "job.workspace.rebound" || event.type === "github.published")).toBe(false);
  });
});

describe("githubFullNameFromRemote", () => {
  it("parses owner/repo from https and ssh remotes", () => {
    expect(githubFullNameFromRemote("https://github.com/Borge-Labs/ai-dev-team.git")).toBe("Borge-Labs/ai-dev-team");
    expect(githubFullNameFromRemote("git@github.com:Borge-Labs/ai-dev-team.git")).toBe("Borge-Labs/ai-dev-team");
    expect(githubFullNameFromRemote("https://gitea.example.com/me/thing.git")).toBeNull();
    expect(githubFullNameFromRemote(null)).toBeNull();
  });
});
