import { setMaxListeners } from "node:events";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { InMemoryJobStore, loadAppConfig, type AppConfig, type CodingEngine, type JobEvent, type WorkspaceConfig, type WorkspaceVerificationContainer } from "@borge-labs/ai-dev-team-core";
import { createEngine, type EngineSelection } from "@borge-labs/ai-dev-team-pi-engine";
import { runPipeline } from "./pipeline.js";
import { removeVerificationContainer } from "./verification.js";
import { collectWorkspaceDiff, git } from "./workspace.js";

export type PatchBenchmarkKind = "swe" | "swe-pro";
export type BenchmarkKind = PatchBenchmarkKind | "terminal";
export type BenchmarkJobSize = "small" | "standard" | "hard";
export type BenchmarkUsageProfile = "lean" | "standard" | "heavy";

const USAGE_PROFILE_DEFAULTS: Record<BenchmarkUsageProfile, { inputTokensPerTask: number; outputTokensPerTask: number }> = {
  lean: { inputTokensPerTask: 250_000, outputTokensPerTask: 50_000 },
  standard: { inputTokensPerTask: 1_000_000, outputTokensPerTask: 150_000 },
  heavy: { inputTokensPerTask: 3_000_000, outputTokensPerTask: 400_000 }
};

export interface BenchmarkInstance {
  instanceId: string;
  repo: string;
  repoUrl: string;
  baseCommit?: string;
  problemStatement: string;
  goldFiles: string[];
}

export interface BenchmarkRunOptions {
  kind: PatchBenchmarkKind;
  inputPath: string;
  outputPath: string;
  workspaceRoot: string;
  artifactsDir: string;
  configPath?: string;
  engineSelection: EngineSelection;
  limit?: number;
  instanceId?: string;
  instanceIds?: string[];
  slice?: string;
  prefix: string;
  jobSize?: BenchmarkJobSize;
  /** JSON map of instanceId -> { image, setup?, envPath?, testStyle? } for in-container verification. */
  envMapPath?: string;
}

export interface BenchmarkPrediction {
  instanceId: string;
  patch: string;
  resolvedStatus: string;
  costUsd: number;
  eventsPath: string;
  patchPath: string;
  summaryPath: string;
}

export interface TerminalBenchmarkRunOptions {
  taskFile: string;
  workspacePath: string;
  outputPath?: string;
  artifactsDir: string;
  configPath?: string;
  engineSelection: EngineSelection;
  prefix: string;
  jobSize?: BenchmarkJobSize;
}

export interface TerminalBenchmarkResult {
  taskFile: string;
  workspacePath: string;
  patch: string;
  resolvedStatus: string;
  costUsd: number;
  eventsPath: string;
  patchPath: string;
  summaryPath: string;
}

export interface BenchmarkCostEstimateOptions {
  usageProfile?: BenchmarkUsageProfile;
  tasks: number;
  profiles: number;
  inputTokensPerTask: number;
  outputTokensPerTask: number;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  cacheHitInputTokensPerTask: number;
  cacheHitInputPricePerMillion: number;
  retryMultiplier: number;
  frontierRate: number;
  frontierInputTokensPerGate: number;
  frontierOutputTokensPerGate: number;
  frontierInputPricePerMillion: number;
  frontierOutputPricePerMillion: number;
}

export interface BenchmarkCostEstimate {
  usageProfile?: BenchmarkUsageProfile;
  tasks: number;
  profiles: number;
  taskRuns: number;
  frontierGateRuns: number;
  inputTokens: number;
  cacheHitInputTokens: number;
  outputTokens: number;
  frontierInputTokens: number;
  frontierOutputTokens: number;
  baseCostUsd: number;
  frontierCostUsd: number;
  totalCostUsd: number;
  costPerTaskUsd: number;
  costPerTaskRunUsd: number;
}

export async function runBenchmark(options: BenchmarkRunOptions, engine: CodingEngine = createEngine(options.engineSelection)): Promise<BenchmarkPrediction[]> {
  const baseConfig = await loadAppConfig(options.configPath);
  const instances = selectInstances(await readInstances(options.inputPath), options, baseConfig.benchmark.sampleSize);
  const envMap = await readVerificationEnvMap(options.envMapPath);
  await mkdir(options.workspaceRoot, { recursive: true });
  await mkdir(options.artifactsDir, { recursive: true });
  const predictions: BenchmarkPrediction[] = [];
  let assistedBuildCount = 0;

  for (const instance of instances) {
    const maxAttempts = 1 + Math.max(0, baseConfig.benchmark.budgets.retryNonCompleted);
    let chosen: { workspace: WorkspaceConfig; events: JobEvent[]; patch: string; status: string } | null = null;
    let lastConfig = baseConfig;
    let totalCostUsd = 0;
    let attempts = 0;
    let reusableWorkspace: WorkspaceConfig | null = null;
    let balancePausedMs = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      // Each attempt gets a fresh clone: a retry is a new independent sample, not a
      // continuation of a workspace an aborted run may have left half-edited. The one
      // exception is a balance-pause probe, which reuses a verified-pristine clone.
      const workspace: WorkspaceConfig = reusableWorkspace ?? await prepareBenchmarkWorkspace(instance, options.workspaceRoot);
      reusableWorkspace = null;
      const container = envMap[instance.instanceId];
      if (container) workspace.verificationContainer = container;
      const config = benchmarkConfig(baseConfig, workspace, options.jobSize ?? "standard");
      lastConfig = config;
      const store = new InMemoryJobStore();
      const job = await store.createJob(
        {
          workspaceId: workspace.id,
          title: instance.instanceId,
          prompt: benchmarkPrompt(instance),
          status: "queued"
        },
        workspace,
        config.pipeline
      );

      await runPipelineWithBenchmarkTimeout(store, config, job, engine);
      // The bind mount targets this attempt's clone; remove the container before the
      // next attempt deletes and recreates the directory underneath it.
      await removeVerificationContainer(workspace.path).catch(() => undefined);
      const diff = await collectWorkspaceDiff(workspace).catch(() => null);
      const events = await store.listEvents(job.job.id);
      const metrics = pipelineMetrics(events);
      totalCostUsd += metrics?.totalCostUsd ?? 0;
      const status = terminalStatus(events);
      if (status !== "pipeline.completed" && balancePausedMs < MAX_BALANCE_PAUSE_MS && benchmarkBalanceExhausted(events)) {
        // Provider balance ran out mid-sweep. Pause instead of burning the instance:
        // completed instances are already written, and the next probe attempt costs
        // nothing while the balance is still empty (the first model call fails fast).
        if (!(diff?.diff ?? "").trim()) reusableWorkspace = workspace;
        balancePausedMs += await waitForBalanceTopUp(options.artifactsDir, instance.instanceId, balancePausedMs);
        attempt -= 1; // probes do not consume retry attempts
        continue;
      }
      await clearBalancePauseMarker(options.artifactsDir);
      const candidate = { workspace, events, patch: diff?.diff ?? "", status };
      const better = !chosen
        || (status === "pipeline.completed" && chosen.status !== "pipeline.completed")
        || (chosen.status !== "pipeline.completed" && !chosen.patch.trim() && Boolean(candidate.patch.trim()));
      if (better) chosen = candidate;
      if (status === "pipeline.completed") break;
    }
    if (!chosen) continue;
    if (chosen.events.some((event) => event.type === "tandem_build.started" || event.type === "build.tournament.started")) assistedBuildCount += 1;
    const prediction = {
      instanceId: instance.instanceId,
      patch: chosen.patch,
      resolvedStatus: chosen.status,
      costUsd: totalCostUsd,
      eventsPath: "",
      patchPath: "",
      summaryPath: ""
    };
    const artifacts = await writeBenchmarkArtifacts(options.artifactsDir, safeName(instance.instanceId), {
      kind: options.kind,
      prefix: options.prefix,
      instanceId: instance.instanceId,
      workspacePath: chosen.workspace.path,
      status: prediction.resolvedStatus,
      costUsd: prediction.costUsd,
      patch: prediction.patch,
      events: chosen.events,
      attempts
    });
    predictions.push({ ...prediction, ...artifacts });
    if (shouldStopProfileEarly(lastConfig, predictions, assistedBuildCount)) break;
  }

  await writePredictions(options, predictions);
  return predictions;
}

export async function runTerminalBenchmark(options: TerminalBenchmarkRunOptions, engine: CodingEngine = createEngine(options.engineSelection)): Promise<TerminalBenchmarkResult> {
  const baseConfig = await loadAppConfig(options.configPath);
  await mkdir(options.artifactsDir, { recursive: true });
  const task = await readFile(options.taskFile, "utf8");
  const workspacePath = resolve(options.workspacePath);
  // Operator-declared verification for this path must survive into the synthetic
  // workspace, otherwise the pipeline silently falls back to auto-detection.
  const configuredWorkspace = baseConfig.workspaces.find((entry) => resolve(entry.path) === workspacePath);
  const workspace: WorkspaceConfig = {
    id: "bench:terminal",
    label: basename(workspacePath) || "terminal-bench",
    path: workspacePath,
    isolation: { mode: "shared", cleanup: "never", subagents: "shared" },
    ...(configuredWorkspace?.verification?.length ? { verification: configuredWorkspace.verification } : {})
  };
  const config = benchmarkConfig(baseConfig, workspace, options.jobSize ?? "standard");
  const store = new InMemoryJobStore();
  const job = await store.createJob(
    {
      workspaceId: workspace.id,
      title: basename(options.taskFile),
      prompt: terminalBenchmarkPrompt(task),
      status: "queued"
    },
    workspace,
    config.pipeline
  );

  await runPipelineWithBenchmarkTimeout(store, config, job, engine);
  const diff = await collectWorkspaceDiff(workspace).catch(() => null);
  const events = await store.listEvents(job.job.id);
  const metrics = pipelineMetrics(events);
  const result = {
    taskFile: options.taskFile,
    workspacePath: workspace.path,
    patch: diff?.diff ?? "",
    resolvedStatus: terminalStatus(events),
    costUsd: metrics?.totalCostUsd ?? 0,
    eventsPath: "",
    patchPath: "",
    summaryPath: ""
  };
  const artifacts = await writeBenchmarkArtifacts(options.artifactsDir, safeName(`terminal-${basename(options.taskFile)}`), {
    kind: "terminal",
    prefix: options.prefix,
    instanceId: basename(options.taskFile),
    workspacePath: workspace.path,
    status: result.resolvedStatus,
    costUsd: result.costUsd,
    patch: result.patch,
    events
  });
  const completed = { ...result, ...artifacts };
  if (options.outputPath) {
    await mkdir(dirname(resolve(options.outputPath)), { recursive: true });
    await writeFile(options.outputPath, `${JSON.stringify({
      task_file: completed.taskFile,
      workspace_path: completed.workspacePath,
      status: completed.resolvedStatus,
      cost_usd: completed.costUsd,
      patch_path: completed.patchPath,
      events_path: completed.eventsPath,
      summary_path: completed.summaryPath
    }, null, 2)}\n`);
  }
  return completed;
}

export function estimateBenchmarkCost(options: BenchmarkCostEstimateOptions): BenchmarkCostEstimate {
  const taskRuns = options.tasks * options.profiles * options.retryMultiplier;
  const frontierGateRuns = taskRuns * options.frontierRate;
  const inputTokens = taskRuns * options.inputTokensPerTask;
  const cacheHitInputTokens = taskRuns * options.cacheHitInputTokensPerTask;
  const outputTokens = taskRuns * options.outputTokensPerTask;
  const frontierInputTokens = frontierGateRuns * options.frontierInputTokensPerGate;
  const frontierOutputTokens = frontierGateRuns * options.frontierOutputTokensPerGate;
  const baseCostUsd = costForTokens(inputTokens, options.inputPricePerMillion)
    + costForTokens(cacheHitInputTokens, options.cacheHitInputPricePerMillion)
    + costForTokens(outputTokens, options.outputPricePerMillion);
  const frontierCostUsd = costForTokens(frontierInputTokens, options.frontierInputPricePerMillion)
    + costForTokens(frontierOutputTokens, options.frontierOutputPricePerMillion);
  const totalCostUsd = baseCostUsd + frontierCostUsd;
  return {
    usageProfile: options.usageProfile,
    tasks: options.tasks,
    profiles: options.profiles,
    taskRuns,
    frontierGateRuns,
    inputTokens,
    cacheHitInputTokens,
    outputTokens,
    frontierInputTokens,
    frontierOutputTokens,
    baseCostUsd,
    frontierCostUsd,
    totalCostUsd,
    costPerTaskUsd: options.tasks ? totalCostUsd / options.tasks : 0,
    costPerTaskRunUsd: taskRuns ? totalCostUsd / taskRuns : 0
  };
}

async function main(): Promise<void> {
  // A benchmark task fans out into parallel candidate, delegate and tandem agent sessions,
  // each attaching a short-lived abort listener to an AbortSignal. Raise the default
  // EventTarget/EventEmitter listener cap so this expected concurrency does not trip Node's
  // MaxListenersExceededWarning; each listener is still removed when its run settles.
  setMaxListeners(64);
  const [kindArg, ...argv] = process.argv.slice(2);
  const args = parseArgs(argv);
  if (kindArg === "estimate") {
    const usageProfile = usageProfileArg(args["usage-profile"]);
    const usageDefaults = usageProfile ? USAGE_PROFILE_DEFAULTS[usageProfile] : { inputTokensPerTask: 0, outputTokensPerTask: 0 };
    const estimate = estimateBenchmarkCost({
      usageProfile,
      tasks: positiveNumberArg(args, "tasks", 1),
      profiles: positiveNumberArg(args, "profiles", 1),
      inputTokensPerTask: nonNegativeNumberArg(args, "input-tokens", usageDefaults.inputTokensPerTask),
      outputTokensPerTask: nonNegativeNumberArg(args, "output-tokens", usageDefaults.outputTokensPerTask),
      inputPricePerMillion: nonNegativeNumberArg(args, "input-price", 0),
      outputPricePerMillion: nonNegativeNumberArg(args, "output-price", 0),
      cacheHitInputTokensPerTask: nonNegativeNumberArg(args, "cache-hit-input-tokens", 0),
      cacheHitInputPricePerMillion: nonNegativeNumberArg(args, "cache-hit-input-price", 0),
      retryMultiplier: positiveNumberArg(args, "retry-multiplier", 1),
      frontierRate: boundedRateArg(args, "frontier-rate", 0),
      frontierInputTokensPerGate: nonNegativeNumberArg(args, "frontier-input-tokens", 0),
      frontierOutputTokensPerGate: nonNegativeNumberArg(args, "frontier-output-tokens", 0),
      frontierInputPricePerMillion: nonNegativeNumberArg(args, "frontier-input-price", 0),
      frontierOutputPricePerMillion: nonNegativeNumberArg(args, "frontier-output-price", 0)
    });
    const outputPath = args.output;
    if (outputPath) {
      await mkdir(dirname(resolve(outputPath)), { recursive: true });
      await writeFile(outputPath, `${JSON.stringify(estimate, null, 2)}\n`);
    }
    console.log(formatCostEstimate(estimate));
    return;
  }
  if (kindArg === "terminal") {
    const taskFile = requiredArg(args, "task-file");
    const workspacePath = args.workspace ?? process.cwd();
    const outputPath = args.output;
    const artifactsDir = args["artifacts-dir"] ?? (outputPath ? join(dirname(outputPath), "artifacts") : ".ai-dev-team/bench/artifacts");
    const engineSelection = (args.engine ?? process.env.AI_DEV_TEAM_ENGINE ?? "mock") as EngineSelection;
    const jobSize = jobSizeArg(args["job-size"]);
    const result = await runTerminalBenchmark({
      taskFile,
      workspacePath,
      outputPath,
      artifactsDir,
      configPath: args.config,
      engineSelection,
      prefix: args.prefix ?? "ai-dev-team",
      jobSize
    });
    console.log(`terminal benchmark finished with ${result.resolvedStatus}; artifacts: ${result.summaryPath}`);
    return;
  }
  if (kindArg === "compare") {
    const pathA = requiredArg(args, "a");
    const pathB = requiredArg(args, "b");
    const labelA = args["label-a"] ?? basename(pathA).replace(/\.json$/, "");
    const labelB = args["label-b"] ?? basename(pathB).replace(/\.json$/, "");
    const resultA = parseBenchmarkEvalResult(JSON.parse(await readFile(pathA, "utf8")), labelA);
    const resultB = parseBenchmarkEvalResult(JSON.parse(await readFile(pathB, "utf8")), labelB);
    const aCostUsd = args["artifacts-a"] ? await sumBenchmarkArtifactCosts(args["artifacts-a"]) : null;
    const bCostUsd = args["artifacts-b"] ? await sumBenchmarkArtifactCosts(args["artifacts-b"]) : null;
    console.log(formatBenchmarkComparison(comparePatchBenchmarkResults(resultA, resultB, { aCostUsd, bCostUsd })));
    return;
  }
  if (kindArg !== "swe" && kindArg !== "swe-pro") {
    throw new Error("Usage: ai-dev-team-bench <swe|swe-pro|terminal|estimate|compare> --input instances.jsonl --output preds.jsonl --workspace-root /tmp/ai-dev-team-bench");
  }
  const inputPath = requiredArg(args, "input");
  const outputPath = requiredArg(args, "output");
  const workspaceRoot = args["workspace-root"] ?? "/tmp/ai-dev-team-bench";
  const artifactsDir = args["artifacts-dir"] ?? join(dirname(outputPath), "artifacts");
  const engineSelection = (args.engine ?? process.env.AI_DEV_TEAM_ENGINE ?? "mock") as EngineSelection;
  const jobSize = jobSizeArg(args["job-size"]);
  const predictions = await runBenchmark({
    kind: kindArg,
    inputPath,
    outputPath,
    workspaceRoot,
    artifactsDir,
    configPath: args.config,
    engineSelection,
    limit: args.limit ? Number(args.limit) : undefined,
    instanceId: args["instance-id"],
    instanceIds: await instanceIdsArg(args["instance-ids-file"]),
    slice: args.slice,
    prefix: args.prefix ?? "ai-dev-team",
    jobSize,
    envMapPath: args["env-map"]
  });
  const resolved = predictions.filter((item) => item.patch.trim()).length;
  console.log(`wrote ${predictions.length} prediction(s) to ${outputPath}; non-empty patches: ${resolved}`);
}

function costForTokens(tokens: number, pricePerMillion: number): number {
  return tokens / 1_000_000 * pricePerMillion;
}

export interface BenchmarkEvalResult {
  label: string;
  instances: string[];
  resolved: string[];
}

export interface BenchmarkComparison {
  a: BenchmarkEvalResult;
  b: BenchmarkEvalResult;
  paired: string[];
  rescued: string[];
  broke: string[];
  bothResolved: string[];
  neitherResolved: string[];
  unpairedA: string[];
  unpairedB: string[];
  aCostUsd: number | null;
  bCostUsd: number | null;
}

export function parseBenchmarkEvalResult(raw: unknown, label: string): BenchmarkEvalResult {
  if (!raw || typeof raw !== "object") throw new Error(`${label}: eval result must be a JSON object`);
  const record = raw as Record<string, unknown>;
  const resolved = stringIdList(record.resolved_ids);
  const instances = [...new Set([
    ...stringIdList(record.completed_ids),
    ...stringIdList(record.submitted_ids),
    ...stringIdList(record.unresolved_ids),
    ...resolved
  ])].sort();
  if (!instances.length) throw new Error(`${label}: eval result contains no instance ids`);
  return { label, instances, resolved: resolved.sort() };
}

/**
 * Paired per-instance comparison of two benchmark eval results. The paired view (rescued,
 * broke, both, neither) is the decision-grade signal for config experiments: an aggregate
 * resolve count can hide one config breaking previously-passing tasks while rescuing others.
 */
export function comparePatchBenchmarkResults(
  a: BenchmarkEvalResult,
  b: BenchmarkEvalResult,
  costs: { aCostUsd?: number | null; bCostUsd?: number | null } = {}
): BenchmarkComparison {
  const bInstances = new Set(b.instances);
  const paired = a.instances.filter((id) => bInstances.has(id));
  const pairedSet = new Set(paired);
  const aResolved = new Set(a.resolved);
  const bResolved = new Set(b.resolved);
  return {
    a,
    b,
    paired,
    rescued: paired.filter((id) => !aResolved.has(id) && bResolved.has(id)),
    broke: paired.filter((id) => aResolved.has(id) && !bResolved.has(id)),
    bothResolved: paired.filter((id) => aResolved.has(id) && bResolved.has(id)),
    neitherResolved: paired.filter((id) => !aResolved.has(id) && !bResolved.has(id)),
    unpairedA: a.instances.filter((id) => !pairedSet.has(id)),
    unpairedB: b.instances.filter((id) => !new Set(a.instances).has(id)),
    aCostUsd: costs.aCostUsd ?? null,
    bCostUsd: costs.bCostUsd ?? null
  };
}

export function formatBenchmarkComparison(comparison: BenchmarkComparison): string {
  const lines = [
    `paired instances: ${comparison.paired.length}`,
    `${comparison.a.label}: ${comparison.a.resolved.length}/${comparison.a.instances.length} resolved${formatComparisonCost(comparison.a.resolved.length, comparison.aCostUsd)}`,
    `${comparison.b.label}: ${comparison.b.resolved.length}/${comparison.b.instances.length} resolved${formatComparisonCost(comparison.b.resolved.length, comparison.bCostUsd)}`,
    `rescued by ${comparison.b.label}: ${formatIdList(comparison.rescued)}`,
    `broken by ${comparison.b.label}: ${formatIdList(comparison.broke)}`,
    `resolved by both: ${comparison.bothResolved.length}`,
    `resolved by neither: ${formatIdList(comparison.neitherResolved)}`
  ];
  if (comparison.unpairedA.length || comparison.unpairedB.length) {
    lines.push(`unpaired (excluded from deltas): ${comparison.a.label}=${comparison.unpairedA.length}, ${comparison.b.label}=${comparison.unpairedB.length}`);
  }
  return lines.join("\n");
}

export async function sumBenchmarkArtifactCosts(artifactsDir: string): Promise<number> {
  const entries = await readdir(artifactsDir, { withFileTypes: true });
  let total = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".summary.json")) continue;
    const raw = JSON.parse(await readFile(join(artifactsDir, entry.name), "utf8")) as Record<string, unknown>;
    const cost = raw.cost_usd;
    if (typeof cost === "number" && Number.isFinite(cost)) total += cost;
  }
  return total;
}

function stringIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function formatIdList(ids: string[]): string {
  if (!ids.length) return "0";
  return `${ids.length} (${ids.join(", ")})`;
}

function formatComparisonCost(resolved: number, costUsd: number | null): string {
  if (costUsd === null) return "";
  const perResolved = resolved > 0 ? ` ($${(costUsd / resolved).toFixed(4)}/resolved)` : "";
  return `, cost $${costUsd.toFixed(4)}${perResolved}`;
}

async function readInstances(path: string): Promise<BenchmarkInstance[]> {
  const raw = await readFile(path, "utf8");
  const parsed = path.endsWith(".jsonl")
    ? raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    : JSON.parse(raw) as Array<Record<string, unknown>>;
  if (!Array.isArray(parsed)) throw new Error("benchmark input must be a JSON array or JSONL records");
  return parsed.map(normalizeInstance);
}

function normalizeInstance(raw: Record<string, unknown>): BenchmarkInstance {
  const instanceId = stringField(raw, "instance_id") ?? stringField(raw, "instanceId") ?? stringField(raw, "id");
  const repo = stringField(raw, "repo") ?? stringField(raw, "repository") ?? stringField(raw, "repo_name");
  if (!instanceId || !repo) throw new Error("benchmark instance must include instance_id and repo");
  const baseCommit = stringField(raw, "base_commit") ?? stringField(raw, "baseCommit") ?? stringField(raw, "commit") ?? undefined;
  return {
    instanceId,
    repo,
    repoUrl: stringField(raw, "repo_url") ?? stringField(raw, "clone_url") ?? `https://github.com/${repo}.git`,
    baseCommit,
    problemStatement: [
      stringField(raw, "problem_statement") ?? stringField(raw, "problemStatement") ?? stringField(raw, "instructions") ?? "",
      stringField(raw, "hints_text") ? `Hints:\n${stringField(raw, "hints_text")}` : ""
    ].filter(Boolean).join("\n\n"),
    goldFiles: goldFilesFor(raw)
  };
}

function selectInstances(instances: BenchmarkInstance[], options: Pick<BenchmarkRunOptions, "limit" | "instanceId" | "instanceIds" | "slice">, defaultLimit: number | null): BenchmarkInstance[] {
  let selected = instances;
  if (options.instanceId) selected = selected.filter((instance) => instance.instanceId === options.instanceId);
  if (options.instanceIds?.length) {
    const wanted = new Set(options.instanceIds);
    selected = selected.filter((instance) => wanted.has(instance.instanceId));
  }
  if (options.slice) {
    const [startRaw, endRaw] = options.slice.split(":");
    const start = startRaw ? Number(startRaw) : 0;
    const end = endRaw ? Number(endRaw) : undefined;
    selected = selected.slice(start, end);
  }
  return selected.slice(0, options.limit ?? defaultLimit ?? undefined);
}

const BALANCE_EXHAUSTED_RE = /\b402\b|insufficient[ _-]?(balance|funds|quota|credits)|payment[ _-]?required|exceeded your (?:current )?quota|balance exhausted|not enough balance|余额不足|账户余额不足/i;
const BALANCE_PAUSE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_BALANCE_PAUSE_MS = 24 * 60 * 60 * 1000;

/**
 * True when a failed run died because a model provider ran out of prepaid balance.
 * Only failure-ish events are scanned, and only their shallow error/message fields:
 * payloads carry full transcripts, and a transcript merely quoting "402" must not
 * pause the sweep.
 */
export function benchmarkBalanceExhausted(events: JobEvent[]): boolean {
  for (const event of events) {
    const type = event.type.toLowerCase();
    if (!type.includes("fail") && !type.includes("error") && !type.includes("abort")) continue;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const haystack = [
      event.message,
      payload.error,
      payload.errorMessage,
      payload.stderr
    ].filter((value): value is string => typeof value === "string").join("\n");
    if (BALANCE_EXHAUSTED_RE.test(haystack)) return true;
  }
  return false;
}

function balancePauseMarkerPath(artifactsDir: string): string {
  return join(artifactsDir, "BALANCE_PAUSED.json");
}

async function waitForBalanceTopUp(artifactsDir: string, instanceId: string, pausedSoFarMs: number): Promise<number> {
  const totalMinutes = Math.round((pausedSoFarMs + BALANCE_PAUSE_INTERVAL_MS) / 60000);
  await writeFile(balancePauseMarkerPath(artifactsDir), `${JSON.stringify({
    status: "paused_on_balance",
    instanceId,
    pausedSince: new Date(Date.now() - pausedSoFarMs).toISOString(),
    totalPausedMinutes: totalMinutes,
    resume: "Top up the provider balance; the run probes every 5 minutes and resumes automatically."
  }, null, 2)}\n`);
  console.warn(`provider balance exhausted on ${instanceId}; pausing ${Math.round(BALANCE_PAUSE_INTERVAL_MS / 60000)}m (total ${totalMinutes}m). Top up to auto-resume.`);
  await new Promise((resolve) => setTimeout(resolve, BALANCE_PAUSE_INTERVAL_MS));
  return BALANCE_PAUSE_INTERVAL_MS;
}

async function clearBalancePauseMarker(artifactsDir: string): Promise<void> {
  await rm(balancePauseMarkerPath(artifactsDir), { force: true }).catch(() => undefined);
}

async function readVerificationEnvMap(path: string | undefined): Promise<Record<string, WorkspaceVerificationContainer>> {
  if (!path) return {};
  const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, Partial<WorkspaceVerificationContainer>>;
  const map: Record<string, WorkspaceVerificationContainer> = {};
  for (const [instanceId, entry] of Object.entries(raw)) {
    if (!entry || typeof entry.image !== "string" || !entry.image.trim()) {
      throw new Error(`env map entry for ${instanceId} is missing an image`);
    }
    map[instanceId] = {
      image: entry.image,
      ...(typeof entry.setup === "string" && entry.setup.trim() ? { setup: entry.setup } : {}),
      ...(typeof entry.envPath === "string" && entry.envPath.trim() ? { envPath: entry.envPath } : {}),
      ...(entry.testStyle === "django" || entry.testStyle === "pytest" ? { testStyle: entry.testStyle } : {})
    };
  }
  return map;
}

async function prepareBenchmarkWorkspace(instance: BenchmarkInstance, workspaceRoot: string): Promise<WorkspaceConfig> {
  const target = join(workspaceRoot, safeName(instance.instanceId));
  await rm(target, { recursive: true, force: true });
  await git(["clone", instance.repoUrl, target], process.cwd());
  if (instance.baseCommit) {
    await git(["checkout", instance.baseCommit], target);
  }
  return {
    id: `bench:${instance.instanceId}`,
    label: instance.instanceId,
    path: target,
    isolation: { mode: "shared", cleanup: "never", subagents: "shared" }
  };
}

function benchmarkConfig(config: AppConfig, workspace: WorkspaceConfig, jobSize: BenchmarkJobSize): AppConfig {
  const jobHardCapUsd = benchmarkHardCapUsd(config, jobSize) ?? config.budget.jobHardCapUsd;
  const jobSoftCapUsd = jobHardCapUsd === null || config.budget.jobSoftCapUsd === null
    ? config.budget.jobSoftCapUsd
    : Math.min(config.budget.jobSoftCapUsd, jobHardCapUsd);
  const benchmarkProfile = benchmarkWorkflowProfile(config, jobSize, jobHardCapUsd);
  const benchmarkIsolation = { ...config.workspaceIsolation, mode: "shared" as const, cleanup: "never" as const, subagents: "shared" as const };
  return {
    ...config,
    workspaces: [{ ...workspace, isolation: benchmarkIsolation }],
    github: { ...config.github, enabled: false, publishPullRequests: false, requireApprovalForWebhooks: false },
    hooks: {},
    budget: { ...config.budget, jobSoftCapUsd, jobHardCapUsd },
    workflowProfiles: {
      ...config.workflowProfiles,
      enabled: true,
      defaultProfile: benchmarkProfile.id,
      profiles: {
        ...config.workflowProfiles.profiles,
        [benchmarkProfile.id]: benchmarkProfile
      }
    },
    benchmark: { ...config.benchmark, enabled: true, disableProductSurfaces: true },
    workspaceIsolation: benchmarkIsolation
  };
}

function benchmarkHardCapUsd(config: AppConfig, jobSize: BenchmarkJobSize): number | null {
  if (jobSize === "small") return config.benchmark.budgets.smallJobHardCapUsd;
  if (jobSize === "hard") return config.benchmark.budgets.hardJobHardCapUsd;
  return config.benchmark.budgets.standardJobHardCapUsd;
}

function benchmarkWorkflowProfile(config: AppConfig, jobSize: BenchmarkJobSize, hardCapUsd: number | null): AppConfig["workflowProfiles"]["profiles"][string] {
  const sourceProfileIds = jobSize === "small" ? ["cheap", "simple"] : ["default", "standard"];
  const sourceProfile = sourceProfileIds.map((id) => config.workflowProfiles.profiles[id]).find(Boolean)
    ?? config.workflowProfiles.profiles[config.workflowProfiles.defaultProfile]
    ?? Object.values(config.workflowProfiles.profiles)[0];
  if (!sourceProfile) throw new Error("config.workflowProfiles.profiles must contain at least one profile");
  const maxPriority = Math.max(...Object.values(config.workflowProfiles.profiles).map((profile) => profile.priority), 0);
  return {
    ...sourceProfile,
    id: `benchmark-${jobSize}`,
    description: `Benchmark ${jobSize} profile pinned from ${sourceProfile.id}.`,
    priority: maxPriority + 100,
    match: { promptIncludes: [] },
    hardCapUsd: hardCapUsd ?? sourceProfile.hardCapUsd
  };
}

function shouldStopProfileEarly(config: AppConfig, predictions: BenchmarkPrediction[], assistedBuildCount: number): boolean {
  const totalBudgetUsd = config.benchmark.totalBudgetUsd;
  if (totalBudgetUsd !== null) {
    const totalCost = predictions.reduce((sum, prediction) => sum + prediction.costUsd, 0);
    if (totalCost >= totalBudgetUsd) return true;
  }
  const costLimit = config.benchmark.budgets.stopProfileIfAvgCostExceedsUsd;
  if (costLimit !== null && predictions.length) {
    const averageCost = predictions.reduce((sum, prediction) => sum + prediction.costUsd, 0) / predictions.length;
    if (averageCost > costLimit) return true;
  }
  const tandemRateLimit = config.benchmark.budgets.maxTandemBuildTriggerRate;
  if (tandemRateLimit !== null && predictions.length) {
    const tandemRate = assistedBuildCount / predictions.length;
    if (tandemRate > tandemRateLimit) return true;
  }
  return false;
}

function benchmarkPrompt(instance: BenchmarkInstance): string {
  return [
    `Benchmark instance: ${instance.instanceId}`,
    "Fix the issue described below. Produce code changes only in this checkout. Do not use external web search or future commits.",
    instance.problemStatement || "No problem statement provided."
  ].join("\n\n");
}

function terminalBenchmarkPrompt(task: string): string {
  return [
    "Terminal benchmark task.",
    "Work only in the provided task workspace. Do not use external web search or hidden benchmark answers.",
    task.trim() || "No task description provided."
  ].join("\n\n");
}

async function runPipelineWithBenchmarkTimeout(store: InMemoryJobStore, config: AppConfig, job: Awaited<ReturnType<InMemoryJobStore["createJob"]>>, engine: CodingEngine): Promise<void> {
  const maxWallTimeMinutes = config.benchmark.maxWallTimeMinutes;
  if (!maxWallTimeMinutes || maxWallTimeMinutes <= 0) {
    await runPipeline(store, config, job, engine);
    return;
  }

  const graceMinutes = config.benchmark.budgets.wallTimeRepairGraceMinutes;
  let timedOut = false;
  let extended = false;
  let timeout: NodeJS.Timeout;
  const onWallCap = () => {
    void (async () => {
      // A job that is actively repairing a runner-observed verification failure is the
      // largest recoverable timeout bucket: it ran out of time, not ability. Grant one
      // bounded extension instead of discarding the in-flight repair.
      if (!extended && graceMinutes > 0 && await jobIsMidRepair(store, job.job.id)) {
        extended = true;
        await store.appendEvent({
          jobId: job.job.id,
          type: "benchmark.timeout.extended",
          message: `Wall cap reached mid-repair; granting one ${graceMinutes}-minute extension`,
          payload: { maxWallTimeMinutes, graceMinutes }
        }).catch(() => undefined);
        timeout = setTimeout(onWallCap, graceMinutes * 60_000);
        timeout.unref?.();
        return;
      }
      timedOut = true;
      await store.updateJobStatus(job.job.id, "aborted", {
        currentStep: null,
        errorMessage: `Benchmark timed out after ${maxWallTimeMinutes}${extended ? `+${graceMinutes}` : ""} minute(s)`
      }).catch(() => undefined);
    })();
  };
  timeout = setTimeout(onWallCap, maxWallTimeMinutes * 60_000);
  timeout.unref?.();
  try {
    await runPipeline(store, config, job, engine);
  } finally {
    clearTimeout(timeout);
  }
  if (timedOut) {
    await store.appendEvent({
      jobId: job.job.id,
      type: "benchmark.timeout",
      message: `Benchmark timed out after ${maxWallTimeMinutes}${extended ? `+${graceMinutes}` : ""} minute(s)`,
      payload: { maxWallTimeMinutes, graceMinutes: extended ? graceMinutes : 0 }
    }).catch(() => undefined);
  }
}

export async function jobIsMidRepair(store: InMemoryJobStore, jobId: string): Promise<boolean> {
  const events = await store.listEvents(jobId).catch(() => []);
  return events.some((event) =>
    event.type === "verification.command.failed"
    || (event.type === "step.start" && String((event.payload as Record<string, unknown> | undefined)?.purpose ?? "").startsWith("review-fix"))
  );
}

async function writeBenchmarkArtifacts(
  artifactsDir: string,
  name: string,
  input: {
    kind: BenchmarkKind;
    prefix: string;
    instanceId: string;
    workspacePath: string;
    status: string;
    costUsd: number;
    patch: string;
    events: JobEvent[];
    attempts?: number;
  }
): Promise<Pick<BenchmarkPrediction, "eventsPath" | "patchPath" | "summaryPath">> {
  const eventsPath = join(artifactsDir, `${name}.events.json`);
  const patchPath = join(artifactsDir, `${name}.patch`);
  const summaryPath = join(artifactsDir, `${name}.summary.json`);
  await writeFile(eventsPath, `${JSON.stringify(input.events, null, 2)}\n`);
  await writeFile(patchPath, input.patch);
  await writeFile(summaryPath, `${JSON.stringify({
    kind: input.kind,
    prefix: input.prefix,
    instance_id: input.instanceId,
    workspace_path: input.workspacePath,
    status: input.status,
    cost_usd: input.costUsd,
    patch_path: patchPath,
    events_path: eventsPath,
    non_empty_patch: Boolean(input.patch.trim()),
    attempts: input.attempts ?? 1
  }, null, 2)}\n`);
  return { eventsPath, patchPath, summaryPath };
}

async function writePredictions(options: BenchmarkRunOptions, predictions: BenchmarkPrediction[]): Promise<void> {
  await mkdir(dirname(resolve(options.outputPath)), { recursive: true });
  if (options.kind === "swe") {
    const lines = predictions.map((prediction) => JSON.stringify({
      instance_id: prediction.instanceId,
      model_name_or_path: options.prefix,
      model_patch: prediction.patch
    }));
    await writeFile(options.outputPath, `${lines.join("\n")}${lines.length ? "\n" : ""}`);
    return;
  }
  await writeFile(options.outputPath, `${JSON.stringify(predictions.map((prediction) => ({
    instance_id: prediction.instanceId,
    patch: prediction.patch,
    prefix: options.prefix
  })), null, 2)}\n`);
}

export function pipelineMetrics(events: JobEvent[]): { totalCostUsd?: number } | null {
  const event = events.filter((item) => item.type === "pipeline.metrics").at(-1);
  const metrics = event?.payload.metrics;
  const fallbackTotalCostUsd = messageEndUsageCostUsd(events);
  if (metrics && typeof metrics === "object") {
    const metricCost = numericField(metrics, "totalCostUsd");
    if ((metricCost ?? 0) > 0 || fallbackTotalCostUsd <= 0) return metrics as { totalCostUsd?: number };
    return { ...(metrics as Record<string, unknown>), totalCostUsd: fallbackTotalCostUsd };
  }
  return fallbackTotalCostUsd > 0 ? { totalCostUsd: fallbackTotalCostUsd } : null;
}

function terminalStatus(events: JobEvent[]): string {
  if (events.some((event) => event.type === "budget.hard_cap_exceeded")) return "budget_exhausted";
  return [...events].reverse().find((event: JobEvent) => event.type.startsWith("pipeline."))?.type ?? "unknown";
}

function messageEndUsageCostUsd(events: JobEvent[]): number {
  return events.reduce((sum, event) => {
    if (event.type !== "message.end") return sum;
    const usage = event.payload?.usage;
    if (!usage || typeof usage !== "object") return sum;
    const direct = numericField(usage, "totalCostUsd");
    if (direct !== null) return sum + direct;
    const cost = (usage as Record<string, unknown>).cost;
    if (!cost || typeof cost !== "object") return sum;
    return sum + (numericField(cost, "total") ?? 0);
  }, 0);
}

function numericField(record: object, key: string): number | null {
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseArgs(args: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = args[index + 1];
    if (!next || next.startsWith("--")) {
      result[key] = "true";
      continue;
    }
    result[key] = next;
    index += 1;
  }
  return result;
}

async function instanceIdsArg(path: string | undefined): Promise<string[] | undefined> {
  if (!path) return undefined;
  const raw = await readFile(path, "utf8");
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) throw new Error("--instance-ids-file JSON must be an array of instance IDs");
    return uniqueInstanceIds(parsed);
  }
  return uniqueInstanceIds(trimmed.split(/\r?\n|,/));
}

function uniqueInstanceIds(items: unknown[]): string[] {
  return [...new Set(items
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean))];
}

function jobSizeArg(value: string | undefined): BenchmarkJobSize {
  const normalized = value ?? "standard";
  if (normalized === "small" || normalized === "standard" || normalized === "hard") return normalized;
  throw new Error("--job-size must be one of small, standard, hard");
}

function usageProfileArg(value: string | undefined): BenchmarkUsageProfile | undefined {
  if (!value) return undefined;
  if (value === "lean" || value === "standard" || value === "heavy") return value;
  throw new Error("--usage-profile must be one of lean, standard, heavy");
}

function requiredArg(args: Record<string, string>, key: string): string {
  const value = args[key];
  if (!value) throw new Error(`--${key} is required`);
  return value;
}

function positiveNumberArg(args: Record<string, string>, key: string, fallback: number): number {
  const value = numberArg(args, key, fallback);
  if (value <= 0) throw new Error(`--${key} must be greater than zero`);
  return value;
}

function nonNegativeNumberArg(args: Record<string, string>, key: string, fallback: number): number {
  const value = numberArg(args, key, fallback);
  if (value < 0) throw new Error(`--${key} must be greater than or equal to zero`);
  return value;
}

function boundedRateArg(args: Record<string, string>, key: string, fallback: number): number {
  const value = nonNegativeNumberArg(args, key, fallback);
  if (value > 1) throw new Error(`--${key} must be between 0 and 1`);
  return value;
}

function numberArg(args: Record<string, string>, key: string, fallback: number): number {
  const raw = args[key];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${key} must be a number`);
  return value;
}

function formatCostEstimate(estimate: BenchmarkCostEstimate): string {
  return [
    estimate.usageProfile ? `usage profile: ${estimate.usageProfile}` : "",
    `tasks: ${estimate.tasks}`,
    `profiles: ${estimate.profiles}`,
    `task runs: ${formatNumber(estimate.taskRuns)}`,
    `frontier gates: ${formatNumber(estimate.frontierGateRuns)}`,
    `tokens: ${formatNumber(estimate.inputTokens)} input, ${formatNumber(estimate.cacheHitInputTokens)} cache-hit input, ${formatNumber(estimate.outputTokens)} output`,
    `frontier tokens: ${formatNumber(estimate.frontierInputTokens)} input, ${formatNumber(estimate.frontierOutputTokens)} output`,
    `base cost: $${estimate.baseCostUsd.toFixed(2)}`,
    `frontier cost: $${estimate.frontierCostUsd.toFixed(2)}`,
    `total cost: $${estimate.totalCostUsd.toFixed(2)}`,
    `cost per task: $${estimate.costPerTaskUsd.toFixed(4)}`,
    `cost per task run: $${estimate.costPerTaskRunUsd.toFixed(4)}`
  ].filter(Boolean).join("\n");
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? value.toString() : value.toFixed(2);
}

function stringField(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "instance";
}

function goldFilesFor(raw: Record<string, unknown>): string[] {
  const explicit = stringArrayField(raw, "gold_files")
    ?? stringArrayField(raw, "goldFiles")
    ?? stringArrayField(raw, "expected_files")
    ?? stringArrayField(raw, "expectedFiles")
    ?? stringArrayField(raw, "files");
  if (explicit) return uniqueSortedFiles(explicit);
  const patch = stringField(raw, "patch") ?? stringField(raw, "gold_patch") ?? stringField(raw, "goldPatch") ?? stringField(raw, "test_patch");
  return patch ? filesFromPatch(patch) : [];
}

function stringArrayField(raw: Record<string, unknown>, key: string): string[] | null {
  const value = raw[key];
  if (!Array.isArray(value)) return null;
  const output = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  return output.length ? output : null;
}

function filesFromPatch(patch: string): string[] {
  const files = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (!match) continue;
    const file = match[2] === "/dev/null" ? match[1] : match[2];
    files.push(file);
  }
  return uniqueSortedFiles(files);
}

function uniqueSortedFiles(files: string[]): string[] {
  return [...new Set(files.map((file) => file.replace(/^a\//, "").replace(/^b\//, "").trim()).filter(Boolean))].sort();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
