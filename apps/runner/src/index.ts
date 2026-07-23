import { setMaxListeners } from "node:events";
import { loadAppConfig, PostgresJobStore } from "@borge-labs/ai-dev-team-core";
import { createEngine, type EngineSelection } from "@borge-labs/ai-dev-team-pi-engine";
import { runPipeline } from "./pipeline.js";

const pollIntervalMs = Number(process.env.RUNNER_POLL_INTERVAL_MS ?? "2000");
const runOnce = process.env.RUN_ONCE === "true";
// How many jobs this single runner pod processes at once. Defaults to 1 (sequential) so other
// contexts (bench, local, CI) are unaffected; the deployment opts into more. Concurrency is safe
// because chat turns are read-only and builds run in per-job worktrees with uniquely-named
// verification containers - but they share this pod's memory limit, so heavy builds (pnpm/
// playwright) bound the practical ceiling. Tune via RUNNER_MAX_CONCURRENT_JOBS.
const maxConcurrentJobs = Math.max(1, Math.trunc(Number(process.env.RUNNER_MAX_CONCURRENT_JOBS ?? "1")) || 1);

// Each in-flight job fans out into parallel candidate, delegate and tandem agent sessions, each
// attaching a short-lived abort listener to an AbortSignal. Raise the default
// EventTarget/EventEmitter listener cap so this expected concurrency does not trip Node's
// MaxListenersExceededWarning; scale it with the number of concurrent jobs.
setMaxListeners(64 * maxConcurrentJobs);

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}
const engineSelection = (process.env.AI_DEV_TEAM_ENGINE ?? "mock") as EngineSelection;

const config = await loadAppConfig();
const store = new PostgresJobStore(databaseUrl);
await store.init();

// Isolation: build-agent subprocesses (the verification `pnpm test`, the agent's shell tool) inherit
// this process's env. Drop the control-plane handles the agent must never reach: DATABASE_URL is now
// captured by the store, and AI_DEV_TEAM_PUBLIC_URL is not read by the runner at all - leaving them in
// the env let a task's own tests create/mutate REAL jobs in the control-plane DB and POST to the live
// API, which once flooded the queue with ~80 "test" jobs. Model/Git creds stay (the engine and PR
// publishing need them, and the tool-policy guards them from the agent).
for (const key of ["DATABASE_URL", "AI_DEV_TEAM_PUBLIC_URL", "AI_DEV_TEAM_INTERNAL_TOKEN"]) {
  delete process.env[key];
}

if (process.env.RECOVER_INTERRUPTED_RUNNING_JOBS_ON_START !== "false") {
  const recovered = await store.recoverInterruptedRunningJobs({
    reason: "Runner process restarted before the job completed; the job cannot be safely resumed."
  });
  if (recovered) {
    console.warn(`ai-dev-team runner marked ${recovered} interrupted running job(s) failed on startup`);
  }
}
console.log(`ai-dev-team runner started with ${engineSelection} engine; max ${maxConcurrentJobs} concurrent job(s)`);

// On SIGTERM/SIGINT (k8s pod shutdown) stop claiming NEW jobs, but let in-flight jobs run to
// completion before exiting - k8s waits up to terminationGracePeriodSeconds. This avoids failing a
// running job with "Runner process restarted before the job completed". Each job runs in its own
// engine instance (createEngine is cheap; PiSdkEngine.run keeps no shared state).
let stopping = false;
process.on("SIGINT", () => { stopping = true; });
process.on("SIGTERM", () => { stopping = true; });

const active = new Set<Promise<void>>();

while (!stopping) {
  let claimed = false;
  while (!stopping && active.size < maxConcurrentJobs) {
    const job = await store.claimNextJob();
    if (!job) break;
    claimed = true;
    const task = runPipeline(store, config, job, createEngine(engineSelection))
      .catch((error) => console.error(`ai-dev-team job ${job.job.id} failed:`, error instanceof Error ? error.message : error));
    const tracked = task.finally(() => { active.delete(tracked); });
    active.add(tracked);
  }
  if (active.size === 0) {
    if (runOnce) break;
    await sleep(pollIntervalMs);
  } else if (active.size >= maxConcurrentJobs || !claimed) {
    // Slots full, or the queue is momentarily empty: wait for a slot to free (or a short poll)
    // before trying to claim again, instead of spinning.
    await Promise.race([...active, sleep(pollIntervalMs)]);
  }
}

if (active.size > 0) {
  console.warn(`ai-dev-team runner draining ${active.size} in-flight job(s) before exit`);
  await Promise.allSettled([...active]);
}

await store.close();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}
