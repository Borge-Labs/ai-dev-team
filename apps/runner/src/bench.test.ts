import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { InMemoryJobStore, type CodingEngine, type EngineEvent, type EngineRunInput, type EngineRunResult } from "@borge-labs/ai-dev-team-core";
import { benchmarkBalanceExhausted, comparePatchBenchmarkResults, estimateBenchmarkCost, formatBenchmarkComparison, jobIsMidRepair, parseBenchmarkEvalResult, pipelineMetrics, runBenchmark, runTerminalBenchmark } from "./bench.js";

const execFileAsync = promisify(execFile);

describe("benchmarkBalanceExhausted", () => {
  const event = (type: string, message: string, payload: Record<string, unknown> = {}) => ({
    id: 1, jobId: "j", stepId: null, role: null, type, message, payload, createdAt: new Date().toISOString()
  });

  it("detects provider balance failures in failure events", () => {
    expect(benchmarkBalanceExhausted([event("step.failed", "API error 402: insufficient_balance")])).toBe(true);
    expect(benchmarkBalanceExhausted([event("pipeline.failed", "run failed", { error: "Payment Required" })])).toBe(true);
    expect(benchmarkBalanceExhausted([event("engine.error", "", { errorMessage: "Insufficient Balance" })])).toBe(true);
    expect(benchmarkBalanceExhausted([event("engine.error", "", { errorMessage: "not enough balance" })])).toBe(true);
    expect(benchmarkBalanceExhausted([event("engine.error", "", { errorMessage: "账户余额不足" })])).toBe(true);
    // OpenAI's actual prepaid-exhaustion phrasing carries neither 402 nor "insufficient"
    expect(benchmarkBalanceExhausted([event("step.failed", "orchestrator-gpt provider error: Provider returned stopReason=error: You exceeded your current quota, please check your plan and billing details.")])).toBe(true);
  });

  it("ignores balance-looking text outside failure events and ordinary failures", () => {
    expect(benchmarkBalanceExhausted([event("message.delta", "the HTTP 402 status code means payment required")])).toBe(false);
    expect(benchmarkBalanceExhausted([event("step.failed", "TypeError: cannot read properties of undefined")])).toBe(false);
    expect(benchmarkBalanceExhausted([])).toBe(false);
  });
});

describe("pipelineMetrics", () => {
  const event = (type: string, payload: Record<string, unknown> = {}) => ({
    id: 1, jobId: "j", stepId: null, role: null, type, message: type, payload, createdAt: new Date().toISOString()
  });

  it("falls back to message usage cost when failed pipelines never emit metrics", () => {
    expect(pipelineMetrics([
      event("message.end", { usage: { cost: { total: 0.0123 } } }),
      event("pipeline.failed", { metrics: { totalCostUsd: 0 } })
    ])?.totalCostUsd).toBeCloseTo(0.0123);
  });

  it("keeps non-zero pipeline metrics when present", () => {
    expect(pipelineMetrics([
      event("message.end", { usage: { cost: { total: 0.0123 } } }),
      event("pipeline.metrics", { metrics: { totalCostUsd: 0.0456 } })
    ])?.totalCostUsd).toBeCloseTo(0.0456);
  });
});

describe("runBenchmark", () => {
  it("runs a SWE-style instance and writes JSONL patch predictions", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-bench-"));
    const repo = join(root, "repo");
    await mkdir(repo);
    await git(["init"], repo);
    await git(["config", "user.name", "AI Dev Team Test"], repo);
    await git(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "bug.txt"), "before\n");
    await git(["add", "bug.txt"], repo);
    await git(["commit", "-m", "base"], repo);
    const baseCommit = await git(["rev-parse", "HEAD"], repo).then((result) => result.stdout.trim());

    const configPath = await writeBenchConfig(root);
    const inputPath = join(root, "instances.jsonl");
    const outputPath = join(root, "preds.jsonl");
    await writeFile(inputPath, `${JSON.stringify({
      instance_id: "demo__repo-1",
      repo,
      repo_url: repo,
      base_commit: baseCommit,
      problem_statement: "Change bug.txt to say after."
    })}\n`);

    const predictions = await runBenchmark({
      kind: "swe",
      inputPath,
      outputPath,
      workspaceRoot: join(root, "workspaces"),
      artifactsDir: join(root, "artifacts"),
      configPath,
      engineSelection: "mock",
      prefix: "ai-dev-team-test"
    }, new EditingBenchEngine());

    expect(predictions).toHaveLength(1);
    expect(predictions[0].patch).toContain("-before");
    expect(predictions[0].patch).toContain("+after");
    const output = await readFile(outputPath, "utf8");
    const line = JSON.parse(output.trim()) as Record<string, string>;
    expect(line.instance_id).toBe("demo__repo-1");
    expect(line.model_name_or_path).toBe("ai-dev-team-test");
    expect(line.model_patch).toContain("diff --git");
    const events = JSON.parse(await readFile(join(root, "artifacts", "demo__repo-1.events.json"), "utf8")) as Array<{ type: string; role?: string; payload?: Record<string, unknown> }>;
    const eventTypes = events.map((event) => event.type);
    expect(eventTypes).toContain("planning.skipped");
    expect(eventTypes).not.toContain("planning.artifact_ladder.started");
    const selectedProfile = events.find((event) => event.type === "workflow.profile.selected")?.payload;
    expect(selectedProfile?.profile).toBe("benchmark-standard");
    expect(selectedProfile?.classifierEnabled).toBe(true);
    expect(events.filter((event) => event.type === "step.start").map((event) => event.role)).toContain("orchestrator");
    expect(events.filter((event) => event.type === "step.start").map((event) => event.role)).toContain("reviewer");
  });

  it("pins small benchmark runs to the benchmark profile before model spend", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-bench-profile-"));
    const repo = join(root, "repo");
    await mkdir(repo);
    await git(["init"], repo);
    await git(["config", "user.name", "AI Dev Team Test"], repo);
    await git(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "bug.txt"), "before\n");
    await git(["add", "bug.txt"], repo);
    await git(["commit", "-m", "base"], repo);
    const baseCommit = await git(["rev-parse", "HEAD"], repo).then((result) => result.stdout.trim());

    const configPath = await writeBenchConfig(root);
    const inputPath = join(root, "instances.jsonl");
    const outputPath = join(root, "preds.jsonl");
    await writeFile(inputPath, `${JSON.stringify({
      instance_id: "demo__repo-profile",
      repo,
      repo_url: repo,
      base_commit: baseCommit,
      problem_statement: `${"Refactor architecture performance concurrency migration. ".repeat(80)} Change bug.txt to say after.`
    })}\n`);

    await runBenchmark({
      kind: "swe",
      inputPath,
      outputPath,
      workspaceRoot: join(root, "workspaces"),
      artifactsDir: join(root, "artifacts"),
      configPath,
      engineSelection: "mock",
      prefix: "ai-dev-team-test",
      jobSize: "small"
    }, new EditingBenchEngine());

    const events = JSON.parse(await readFile(join(root, "artifacts", "demo__repo-profile.events.json"), "utf8")) as Array<{ type: string; role?: string; payload?: Record<string, unknown> }>;
    const selectedProfile = events.find((event) => event.type === "workflow.profile.selected")?.payload;
    expect(selectedProfile?.profile).toBe("benchmark-small");
    expect(selectedProfile?.matched).toEqual([]);
    expect((selectedProfile?.policy as Record<string, unknown>)?.tandemPlanning).toBe(false);
    expect((selectedProfile?.policy as Record<string, unknown>)?.tandemBuild).toBe("off");
    expect((selectedProfile?.policy as Record<string, unknown>)?.hardCapUsd).toBe(0.25);
  });

  it("preserves configured benchmark worktree root for patch tournament candidates", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-bench-tournament-root-"));
    const repo = join(root, "repo");
    await mkdir(repo);
    await git(["init"], repo);
    await git(["config", "user.name", "AI Dev Team Test"], repo);
    await git(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "bug.txt"), "before\n");
    await git(["add", "bug.txt"], repo);
    await git(["commit", "-m", "base"], repo);
    const baseCommit = await git(["rev-parse", "HEAD"], repo).then((result) => result.stdout.trim());

    const worktreeRoot = join(root, "configured-worktrees");
    const configPath = await writeTournamentBenchConfig(root, worktreeRoot);
    const inputPath = join(root, "instances.jsonl");
    const outputPath = join(root, "preds.jsonl");
    await writeFile(inputPath, `${JSON.stringify({
      instance_id: "demo__repo-tournament-root",
      repo,
      repo_url: repo,
      base_commit: baseCommit,
      problem_statement: "Change bug.txt to say after."
    })}\n`);

    await runBenchmark({
      kind: "swe",
      inputPath,
      outputPath,
      workspaceRoot: join(root, "workspaces"),
      artifactsDir: join(root, "artifacts"),
      configPath,
      engineSelection: "mock",
      prefix: "ai-dev-team-test"
    }, new EditingBenchEngine());

    const events = JSON.parse(await readFile(join(root, "artifacts", "demo__repo-tournament-root.events.json"), "utf8")) as Array<{ type: string; payload?: Record<string, unknown> }>;
    const prepared = events.find((event) => event.type === "subagent.workspace.prepared")?.payload;
    expect(String(prepared?.workspacePath)).toContain(worktreeRoot);
  });

  it("filters patch benchmarks to an explicit instance id list", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-bench-filter-"));
    const repo = join(root, "repo");
    await mkdir(repo);
    await git(["init"], repo);
    await git(["config", "user.name", "AI Dev Team Test"], repo);
    await git(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "bug.txt"), "before\n");
    await git(["add", "bug.txt"], repo);
    await git(["commit", "-m", "base"], repo);
    const baseCommit = await git(["rev-parse", "HEAD"], repo).then((result) => result.stdout.trim());

    const configPath = await writeBenchConfig(root);
    const inputPath = join(root, "instances.jsonl");
    const outputPath = join(root, "preds.jsonl");
    await writeFile(inputPath, [
      {
        instance_id: "demo__repo-filter-skip",
        repo,
        repo_url: repo,
        base_commit: baseCommit,
        problem_statement: "Do not run this instance."
      },
      {
        instance_id: "demo__repo-filter-target",
        repo,
        repo_url: repo,
        base_commit: baseCommit,
        problem_statement: "Change bug.txt to say after."
      }
    ].map((record) => JSON.stringify(record)).join("\n") + "\n");

    const predictions = await runBenchmark({
      kind: "swe",
      inputPath,
      outputPath,
      workspaceRoot: join(root, "workspaces"),
      artifactsDir: join(root, "artifacts"),
      configPath,
      engineSelection: "mock",
      prefix: "ai-dev-team-test",
      instanceIds: ["demo__repo-filter-target"]
    }, new EditingBenchEngine());

    expect(predictions.map((prediction) => prediction.instanceId)).toEqual(["demo__repo-filter-target"]);
    expect(await readFile(outputPath, "utf8")).toContain("demo__repo-filter-target");
    expect(await readFile(outputPath, "utf8")).not.toContain("demo__repo-filter-skip");
  });

  it("runs a terminal-style task in an existing workspace and writes artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-terminal-bench-"));
    const repo = join(root, "repo");
    await mkdir(repo);
    await git(["init"], repo);
    await git(["config", "user.name", "AI Dev Team Test"], repo);
    await git(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "bug.txt"), "before\n");
    await git(["add", "bug.txt"], repo);
    await git(["commit", "-m", "base"], repo);

    const configPath = await writeBenchConfig(root);
    const taskFile = join(root, "task.txt");
    const outputPath = join(root, "terminal-result.json");
    await writeFile(taskFile, "Change bug.txt to say after.");

    const result = await runTerminalBenchmark({
      taskFile,
      workspacePath: repo,
      outputPath,
      artifactsDir: join(root, "terminal-artifacts"),
      configPath,
      engineSelection: "mock",
      prefix: "ai-dev-team-test"
    }, new EditingBenchEngine());

    expect(result.patch).toContain("-before");
    expect(result.patch).toContain("+after");
    const output = JSON.parse(await readFile(outputPath, "utf8")) as Record<string, string>;
    expect(output.status).toBe("pipeline.completed");
    expect(output.patch_path).toBe(result.patchPath);
    expect(await readFile(result.summaryPath, "utf8")).toContain("\"non_empty_patch\": true");
  });

});

describe("estimateBenchmarkCost", () => {
  it("estimates benchmark matrix cost from token and pricing inputs", () => {
    const estimate = estimateBenchmarkCost({
      tasks: 10,
      profiles: 2,
      inputTokensPerTask: 1_000_000,
      outputTokensPerTask: 100_000,
      inputPricePerMillion: 0.435,
      outputPricePerMillion: 0.87,
      cacheHitInputTokensPerTask: 500_000,
      cacheHitInputPricePerMillion: 0.0435,
      retryMultiplier: 1.5,
      frontierRate: 0.1,
      frontierInputTokensPerGate: 12_000,
      frontierOutputTokensPerGate: 1_000,
      frontierInputPricePerMillion: 10,
      frontierOutputPricePerMillion: 30
    });

    expect(estimate.taskRuns).toBe(30);
    expect(estimate.frontierGateRuns).toBe(3);
    expect(estimate.inputTokens).toBe(30_000_000);
    expect(estimate.cacheHitInputTokens).toBe(15_000_000);
    expect(estimate.outputTokens).toBe(3_000_000);
    expect(estimate.frontierInputTokens).toBe(36_000);
    expect(estimate.frontierOutputTokens).toBe(3_000);
    expect(estimate.baseCostUsd).toBeCloseTo(16.3125);
    expect(estimate.frontierCostUsd).toBeCloseTo(0.45);
    expect(estimate.totalCostUsd).toBeCloseTo(16.7625);
    expect(estimate.costPerTaskUsd).toBeCloseTo(1.67625);
  });

  it("supports named usage profiles for planning estimates", () => {
    const estimate = estimateBenchmarkCost({
      usageProfile: "standard",
      tasks: 1,
      profiles: 1,
      inputTokensPerTask: 1_000_000,
      outputTokensPerTask: 150_000,
      inputPricePerMillion: 0.435,
      outputPricePerMillion: 0.87,
      cacheHitInputTokensPerTask: 0,
      cacheHitInputPricePerMillion: 0,
      retryMultiplier: 1,
      frontierRate: 0,
      frontierInputTokensPerGate: 0,
      frontierOutputTokensPerGate: 0,
      frontierInputPricePerMillion: 0,
      frontierOutputPricePerMillion: 0
    });

    expect(estimate.usageProfile).toBe("standard");
    expect(estimate.totalCostUsd).toBeCloseTo(0.5655);
  });
});

class EditingBenchEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "orchestrator") {
      await writeFile(join(input.workspace.path, "bug.txt"), "after\n");
    }
    if (input.role === "reviewer" || input.purpose?.startsWith("review-partner")) {
      return { summary: "Clean.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

async function writeBenchConfig(root: string, retryNonCompleted = 0): Promise<string> {
  const prompts = join(root, "prompts");
  await mkdir(prompts);
  for (const name of ["planner", "orchestrator", "reviewer", "worker"]) {
    await writeFile(join(prompts, `${name}.md`), `${name} prompt`);
  }
  const configPath = join(root, "ai-dev-team.yaml");
  await writeFile(configPath, `
workspaces:
  - id: bench
    label: Bench
    path: /tmp/bench
pipeline: [planner, orchestrator, reviewer]
workflow:
  planner: planner
  orchestrator: orchestrator
  reviewer: reviewer
  delegateAgents: [worker]
  maxDelegationsPerPass: 4
  maxReviewIterations: 3
  finalSmokeTest: true
  planning:
    enabled: true
    primary: planner
    partner: reviewer
    maxIterations: 2
    finalGate: reviewer
    finalGateMaxRetries: 1
  review:
    partner: planner
    partnerMode: blocking
    finalGate: reviewer
    finalGateMaxRetries: 1
workflowProfiles:
  enabled: false
memory:
  enabled: false
benchmark:
  toolPolicy: warn
  enabled: true
  disabledForMicroEval:
    longHorizonRetries: true
  budgets:
    smallJobHardCapUsd: 0.25
    maxRepairLoops: 2
    retryNonCompleted: ${retryNonCompleted}
roles:
  planner: { kind: planner, provider: local, model: local-ai, systemPromptPath: prompts/planner.md }
  orchestrator: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts/orchestrator.md }
  reviewer: { kind: reviewer, provider: local, model: local-ai, systemPromptPath: prompts/reviewer.md }
  worker: { kind: worker, provider: local, model: local-ai, systemPromptPath: prompts/worker.md }
`);
  return configPath;
}

async function writeTournamentBenchConfig(root: string, worktreeRoot: string): Promise<string> {
  const prompts = join(root, "prompts-tournament");
  await mkdir(prompts);
  for (const name of ["planner", "orchestrator", "reviewer", "worker"]) {
    await writeFile(join(prompts, `${name}.md`), `${name} prompt`);
  }
  const configPath = join(root, "ai-dev-team-tournament.yaml");
  await writeFile(configPath, `
workspaces:
  - id: bench
    label: Bench
    path: /tmp/bench
pipeline: [planner, orchestrator, reviewer]
workspaceIsolation:
  mode: shared
  cleanup: never
  subagents: worktree
  root: ${JSON.stringify(worktreeRoot)}
workflow:
  planner: planner
  orchestrator: orchestrator
  reviewer: reviewer
  delegateAgents: []
  maxDelegationsPerPass: 1
  maxReviewIterations: 1
  finalSmokeTest: false
  planning:
    enabled: false
    primary: planner
    maxIterations: 0
  build:
    mode: patch_tournament
    candidateExecution: enabled
    candidateRoles: [worker]
  review:
    partnerMode: advisory
workflowProfiles:
  enabled: true
  defaultProfile: default
  profiles:
    default:
      priority: 20
      match: {}
      tandemPlanning: false
      tandemReview: false
      tandemBuild: patch_tournament
      frontierGate: off
      humanApprovalRequired: false
      maxReviewIterations: 1
      hardCapUsd: 1
      finalSmokeTest: false
      riskLabels: []
memory:
  enabled: false
benchmark:
  enabled: true
  toolPolicy: warn
  budgets:
    maxRepairLoops: 0
roles:
  planner: { kind: planner, provider: local, model: local-ai, systemPromptPath: prompts-tournament/planner.md }
  orchestrator: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts-tournament/orchestrator.md }
  reviewer: { kind: reviewer, provider: local, model: local-ai, systemPromptPath: prompts-tournament/reviewer.md }
  worker: { kind: orchestrator, provider: local, model: local-ai, systemPromptPath: prompts-tournament/worker.md }
`);
  return configPath;
}

async function git(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync("git", args, { cwd });
  return { stdout: result.stdout, stderr: result.stderr };
}

class FlakyThenEditingEngine implements CodingEngine {
  implementationAttempts = 0;
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    yield { type: "message", message: `${input.role} ran` };
    if (input.role === "orchestrator" && input.purpose === "implementation") {
      this.implementationAttempts += 1;
      if (this.implementationAttempts === 1) throw new Error("transient provider failure");
      await writeFile(join(input.workspace.path, "bug.txt"), "after\n");
    }
    if (input.role === "reviewer" || input.purpose?.startsWith("review-partner")) {
      return { summary: "Clean.\nAI_DEV_TEAM_REVIEW_STATUS: clean" };
    }
    return { summary: `${input.role} done` };
  }
}

describe("benchmark retry", () => {
  it("retries a non-completed instance in a fresh workspace and keeps the completed attempt", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-bench-retry-"));
    const repo = join(root, "repo");
    await mkdir(repo);
    await git(["init"], repo);
    await git(["config", "user.name", "AI Dev Team Test"], repo);
    await git(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "bug.txt"), "before\n");
    await git(["add", "bug.txt"], repo);
    await git(["commit", "-m", "base"], repo);
    const baseCommit = await git(["rev-parse", "HEAD"], repo).then((result) => result.stdout.trim());

    const configPath = await writeBenchConfig(root, 1);
    const inputPath = join(root, "instances.jsonl");
    const outputPath = join(root, "preds.jsonl");
    await writeFile(inputPath, `${JSON.stringify({
      instance_id: "demo__repo-retry",
      repo,
      repo_url: repo,
      base_commit: baseCommit,
      problem_statement: "Change bug.txt to say after."
    })}\n`);

    const predictions = await runBenchmark({
      kind: "swe",
      inputPath,
      outputPath,
      workspaceRoot: join(root, "workspaces"),
      artifactsDir: join(root, "artifacts"),
      configPath,
      engineSelection: "mock",
      prefix: "ai-dev-team-test"
    }, new FlakyThenEditingEngine());

    expect(predictions).toHaveLength(1);
    expect(predictions[0].resolvedStatus).toBe("pipeline.completed");
    expect(predictions[0].patch).toContain("+after");
    const summary = JSON.parse(await readFile(join(root, "artifacts", "demo__repo-retry.summary.json"), "utf8")) as Record<string, unknown>;
    expect(summary.attempts).toBe(2);
    expect(summary.status).toBe("pipeline.completed");
  });
});

describe("jobIsMidRepair", () => {
  const workspace = { id: "w", label: "w", path: "/tmp/w" };

  it("is true after a runner-observed verification failure", async () => {
    const store = new InMemoryJobStore();
    const job = await store.createJob({ workspaceId: "w", title: "t", prompt: "p", status: "queued" }, workspace, ["orchestrator"]);
    await store.appendEvent({ jobId: job.job.id, type: "verification.command.failed", message: "failed", payload: {} });
    await expect(jobIsMidRepair(store, job.job.id)).resolves.toBe(true);
  });

  it("is true once a review-fix pass starts", async () => {
    const store = new InMemoryJobStore();
    const job = await store.createJob({ workspaceId: "w", title: "t", prompt: "p", status: "queued" }, workspace, ["orchestrator"]);
    await store.appendEvent({ jobId: job.job.id, type: "step.start", message: "s", payload: { purpose: "review-fix-1" } });
    await expect(jobIsMidRepair(store, job.job.id)).resolves.toBe(true);
  });

  it("is false for a job still in its first build pass", async () => {
    const store = new InMemoryJobStore();
    const job = await store.createJob({ workspaceId: "w", title: "t", prompt: "p", status: "queued" }, workspace, ["orchestrator"]);
    await store.appendEvent({ jobId: job.job.id, type: "step.start", message: "s", payload: { purpose: "implementation" } });
    await expect(jobIsMidRepair(store, job.job.id)).resolves.toBe(false);
  });
});

describe("benchmark comparison", () => {
  const evalResult = (label: string, instances: string[], resolved: string[]) =>
    parseBenchmarkEvalResult({ completed_ids: instances, resolved_ids: resolved }, label);

  it("computes paired rescued/broke/both/neither deltas", () => {
    const a = evalResult("prompt-only", ["t1", "t2", "t3", "t4"], ["t1", "t2"]);
    const b = evalResult("adaptive", ["t1", "t2", "t3", "t4", "t5"], ["t1", "t3"]);

    const comparison = comparePatchBenchmarkResults(a, b, { aCostUsd: 0.2, bCostUsd: 0.4 });

    expect(comparison.paired).toEqual(["t1", "t2", "t3", "t4"]);
    expect(comparison.rescued).toEqual(["t3"]);
    expect(comparison.broke).toEqual(["t2"]);
    expect(comparison.bothResolved).toEqual(["t1"]);
    expect(comparison.neitherResolved).toEqual(["t4"]);
    expect(comparison.unpairedB).toEqual(["t5"]);

    const formatted = formatBenchmarkComparison(comparison);
    expect(formatted).toContain("rescued by adaptive: 1 (t3)");
    expect(formatted).toContain("broken by adaptive: 1 (t2)");
    expect(formatted).toContain("cost $0.2000 ($0.1000/resolved)");
    expect(formatted).toContain("unpaired (excluded from deltas): prompt-only=0, adaptive=1");
  });

  it("rejects eval results without instance ids", () => {
    expect(() => parseBenchmarkEvalResult({}, "empty")).toThrow(/no instance ids/);
  });
});
