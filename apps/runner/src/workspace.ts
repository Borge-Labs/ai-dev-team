import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { createInstallationToken, githubAppAuthFromConfig, stableWorkspacePathName, type GitHubAppAuth } from "@borge-labs/ai-dev-team-core";
import type { AppConfig, GitHubRepository, Job, JobEvent, JobStore, RoleId, WorkspaceConfig, WorkspaceIsolationConfig } from "@borge-labs/ai-dev-team-core";

const execFileAsync = promisify(execFile);
const GIT_EXECUTABLE = "/usr/bin/git";
const GIT_NETWORK_RETRY_DELAYS_MS = [2_000, 5_000];
const GITHUB_NETWORK_GIT_TIMEOUT_MS = 45_000;

export interface PreparedWorkspace {
  workspace: WorkspaceConfig;
  originalWorkspace: WorkspaceConfig;
  isolation: WorkspaceIsolationConfig;
  cleanup(status: "completed" | "failed" | "aborted"): Promise<void>;
}

export interface MultiRepoWorkspaceEntry {
  workspace: WorkspaceConfig;
  directoryName: string;
}

export interface PreparedMultiRepoWorkspace {
  workspace: WorkspaceConfig;
  parent: PreparedWorkspace;
  entries: Array<PreparedWorkspace & { directoryName: string }>;
  cleanup(status: "completed" | "failed" | "aborted"): Promise<void>;
}

interface PrepareWorkspaceOptions {
  targetPath?: string;
}

export async function resolveJobWorkspace(store: JobStore, config: AppConfig, job: Job): Promise<WorkspaceConfig> {
  const configured = config.workspaces.find((workspace) => workspace.id === job.workspaceId);
  if (configured) return configured;

  // The single working root: a directory of repositories, used in place (no per-job worktree)
  // so the agent can roam across repos and create fresh ones.
  if (config.workspaceRoot && job.workspaceId === config.workspaceRoot.id) {
    return { ...config.workspaceRoot, path: job.workspacePath || config.workspaceRoot.path };
  }

  const githubWorkspace = await resolveGitHubJobWorkspace(store, config, job);
  if (githubWorkspace) return githubWorkspace;

  const events = await store.listEvents(job.id);
  const githubEvent = events.find((event) => event.type === "github.webhook" && event.payload.repository && typeof event.payload.repository === "object");
  const eventWorkspace = workspaceFromGitHubEvent(config, job, githubEvent);
  if (eventWorkspace) return eventWorkspace;

  return { id: job.workspaceId, label: job.workspaceId, path: job.workspacePath, isolation: config.workspaceIsolation };
}

export async function resolveMultiRepoWorkspaces(store: JobStore, config: AppConfig, job: Job): Promise<MultiRepoWorkspaceEntry[] | null> {
  const event = (await store.listEvents(job.id)).find((item) => item.type === "job.multi_repo");
  const workspaces = Array.isArray(event?.payload.workspaces) ? event.payload.workspaces : null;
  if (!workspaces?.length) return null;
  const resolved: MultiRepoWorkspaceEntry[] = [];
  for (const item of workspaces) {
    const record = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : null;
    const workspace = record ? await workspaceFromMultiRepoPayload(store, config, record) : null;
    if (!workspace) continue;
    // Directory names stored in historical events are descriptive, not trusted
    // paths. Recompute the collision-resistant name from authoritative workspace
    // metadata before joining it beneath the multi-repo root.
    resolved.push({ workspace, directoryName: workspaceDirectoryName(workspace) });
  }
  return resolved.length > 1 ? resolved : null;
}

export async function prepareJobWorkspace(
  store: JobStore,
  config: AppConfig,
  job: Job,
  originalWorkspace: WorkspaceConfig,
  options: PrepareWorkspaceOptions = {}
): Promise<PreparedWorkspace> {
  const isolation = effectiveIsolation(config, originalWorkspace);
  if (originalWorkspace.source?.type === "github") {
    return prepareGitHubWorkspace(store, config, job, originalWorkspace, isolation, options);
  }
  if (isolation.mode !== "worktree") {
    if (options.targetPath) {
      await rm(options.targetPath, { recursive: true, force: true });
      await mkdir(dirname(options.targetPath), { recursive: true });
      await symlink(originalWorkspace.path, options.targetPath, "dir");
    }
    return {
      workspace: options.targetPath ? { ...originalWorkspace, path: options.targetPath } : originalWorkspace,
      originalWorkspace,
      isolation,
      cleanup: async () => undefined
    };
  }

  const root = isolation.root ?? join(tmpdir(), "ai-dev-team-worktrees");
  const target = options.targetPath ?? join(root, job.id);
  await mkdir(root, { recursive: true });
  // A configured local workspace belongs to the operator. Never fetch, reset, clean,
  // stage, or otherwise normalize it as part of job preparation. The isolated
  // worktree deliberately starts from the source repository's current committed
  // HEAD; operators can update that repository themselves when remote freshness is
  // desired. GitHub-sourced work uses the separate managed cache below instead.
  await createWorktree(originalWorkspace.path, target);
  const workspace = { ...originalWorkspace, path: target, isolation };
  await store.appendEvent({
    jobId: job.id,
    type: "workspace.prepared",
    message: `Prepared worktree at ${target}`,
    payload: { sourcePath: originalWorkspace.path, workspacePath: target, mode: "worktree" }
  });
  return {
    workspace,
    originalWorkspace,
    isolation,
    cleanup: async (status) => cleanupWorkspace(isolation, originalWorkspace.path, target, status)
  };
}

export async function prepareMultiRepoWorkspace(
  store: JobStore,
  config: AppConfig,
  job: Job,
  parentWorkspace: WorkspaceConfig,
  repositories: MultiRepoWorkspaceEntry[]
): Promise<PreparedMultiRepoWorkspace> {
  await rm(parentWorkspace.path, { recursive: true, force: true });
  await mkdir(parentWorkspace.path, { recursive: true });
  const parent: PreparedWorkspace = {
    workspace: parentWorkspace,
    originalWorkspace: parentWorkspace,
    isolation: parentWorkspace.isolation ?? { ...config.workspaceIsolation, mode: "shared" },
    cleanup: async (status) => {
      const cleanup = parentWorkspace.isolation?.cleanup ?? config.workspaceIsolation.cleanup;
      if (cleanup === "always" || (cleanup === "on_success" && status === "completed")) {
        await rm(parentWorkspace.path, { recursive: true, force: true });
      }
    }
  };
  const entries: Array<PreparedWorkspace & { directoryName: string }> = [];
  const usedDirectoryNames = new Set<string>();
  for (const repository of repositories) {
    const directoryName = workspaceDirectoryName(repository.workspace);
    if (usedDirectoryNames.has(directoryName)) {
      throw new Error(`Refusing duplicate multi-repo workspace directory: ${directoryName}`);
    }
    usedDirectoryNames.add(directoryName);
    const targetPath = join(parentWorkspace.path, directoryName);
    const prepared = await prepareJobWorkspace(store, config, job, repository.workspace, { targetPath });
    entries.push({ ...prepared, directoryName });
    await store.appendEvent({
      jobId: job.id,
      type: "workspace.multi_repo.child_prepared",
      message: `Prepared ${prepared.workspace.label} in ${directoryName}`,
      payload: {
        workspaceId: prepared.workspace.id,
        label: prepared.workspace.label,
        repository: prepared.workspace.source?.type === "github" ? prepared.workspace.source.repository : null,
        directoryName,
        workspacePath: prepared.workspace.path
      }
    });
  }
  await writeMultiRepoManifest(parentWorkspace, entries);
  await store.appendEvent({
    jobId: job.id,
    type: "workspace.multi_repo.prepared",
    message: `Prepared ${entries.length} repositories`,
    payload: {
      workspacePath: parentWorkspace.path,
      repositories: entries.map((entry) => multiRepoWorkspacePayload(entry.workspace, entry.directoryName))
    }
  });
  return {
    workspace: parent.workspace,
    parent,
    entries,
    cleanup: async (status) => {
      for (const entry of entries) {
        await entry.cleanup(status).catch(() => undefined);
      }
      await parent.cleanup(status);
    }
  };
}

export async function collectMultiRepoDiffs(prepared: PreparedMultiRepoWorkspace): Promise<Array<{ workspace: WorkspaceConfig; directoryName: string; stat: string; diff: string }>> {
  const diffs = await Promise.all(prepared.entries.map(async (entry) => {
    const diff = await collectWorkspaceDiff(entry.workspace).catch(() => null);
    return diff ? { workspace: entry.workspace, directoryName: entry.directoryName, stat: diff.stat, diff: diff.diff } : null;
  }));
  return diffs.filter((item): item is { workspace: WorkspaceConfig; directoryName: string; stat: string; diff: string } => Boolean(item));
}

export async function prepareSubagentWorkspace(
  store: JobStore,
  config: AppConfig,
  job: Job,
  parentWorkspace: WorkspaceConfig,
  role: RoleId,
  options: { forceWorktree?: boolean; cleanup?: WorkspaceIsolationConfig["cleanup"] } = {}
): Promise<PreparedWorkspace> {
  const isolation = effectiveIsolation(config, parentWorkspace);
  if (isolation.subagents !== "worktree" && !options.forceWorktree) {
    return {
      workspace: parentWorkspace,
      originalWorkspace: parentWorkspace,
      isolation,
      cleanup: async () => undefined
    };
  }
  const subagentIsolation = options.cleanup ? { ...isolation, cleanup: options.cleanup } : isolation;
  const root = isolation.root ?? join(tmpdir(), "ai-dev-team-worktrees");
  const target = join(root, job.id, "subagents", `${role}-${randomUUID().slice(0, 8)}`);
  await mkdir(join(root, job.id, "subagents"), { recursive: true });
  await createWorktree(parentWorkspace.path, target);
  const workspace = { ...parentWorkspace, path: target, isolation: subagentIsolation };
  await store.appendEvent({
    jobId: job.id,
    role,
    type: "subagent.workspace.prepared",
    message: `Prepared ${role} worktree`,
    payload: { sourcePath: parentWorkspace.path, workspacePath: target, mode: "worktree" }
  });
  return {
    workspace,
    originalWorkspace: parentWorkspace,
    isolation: subagentIsolation,
    cleanup: async (status) => cleanupWorkspace(subagentIsolation, parentWorkspace.path, target, status)
  };
}

export interface RootRepoChange {
  name: string;
  path: string;
  stat: string;
  diff: string;
  remote: string | null;
  changeKind: "created" | "modified" | "removed";
  preexistingChanges: boolean;
}

export interface RootRepoBaseline {
  name: string;
  path: string;
  headSha: string | null;
  workingStateDigest: string;
  hadWorkingChanges: boolean;
  originRemote: string | null;
}

interface RootRepository {
  name: string;
  path: string;
}

/** Capture the exact reviewable state before a root-scoped model can mutate it. */
export async function captureRootRepoBaselines(rootPath: string): Promise<RootRepoBaseline[]> {
  const repositories = await discoverRootRepositories(rootPath);
  const baselines: RootRepoBaseline[] = [];
  for (const repository of repositories) {
    const state = await rootRepositoryState(repository);
    baselines.push({
      ...repository,
      headSha: state.headSha,
      workingStateDigest: state.workingStateDigest,
      hadWorkingChanges: state.hadWorkingChanges,
      originRemote: state.originRemote
    });
  }
  return baselines;
}

/**
 * Discover which repositories under the working root changed during a run. There is no repo
 * scope, so the agent may have touched any subfolder (or created a fresh one); we inspect the
 * root itself and each immediate subdirectory that is a git work tree.
 */
export async function collectRootRepoChanges(
  rootPath: string,
  baselines: RootRepoBaseline[]
): Promise<RootRepoChange[]> {
  const repositories = await discoverRootRepositories(rootPath);
  const currentByPath = new Map(repositories.map((repository) => [repository.path, repository]));
  const baselineByPath = new Map(baselines.map((baseline) => [baseline.path, baseline]));
  const changes: RootRepoChange[] = [];

  for (const baseline of baselines) {
    if (currentByPath.has(baseline.path)) continue;
    changes.push({
      name: baseline.name,
      path: baseline.path,
      stat: "Repository removed or moved during the job",
      diff: "",
      remote: baseline.originRemote,
      changeKind: "removed",
      preexistingChanges: baseline.hadWorkingChanges
    });
  }

  for (const repository of repositories) {
    const baseline = baselineByPath.get(repository.path);
    const state = await rootRepositoryState(repository);
    if (
      baseline
      && baseline.headSha === state.headSha
      && baseline.workingStateDigest === state.workingStateDigest
      && baseline.originRemote === state.originRemote
    ) continue;

    const reviewPatch = await collectWorkspacePatchFromBase(
      { id: repository.path, label: repository.path, path: repository.path },
      baseline?.headSha ?? null
    );
    const details = [
      baseline ? "Repository changed during the job" : "Repository created during the job",
      baseline && baseline.headSha !== state.headSha
        ? `HEAD ${baseline.headSha ?? "(unborn)"} -> ${state.headSha ?? "(unborn)"}`
        : "",
      baseline && baseline.originRemote !== state.originRemote
        ? `origin ${baseline.originRemote ?? "(none)"} -> ${state.originRemote ?? "(none)"}`
        : ""
    ].filter(Boolean).join("\n");
    changes.push({
      name: repository.name,
      path: repository.path,
      stat: (reviewPatch?.stat || details).slice(0, 8000),
      diff: (reviewPatch?.diff ?? "").slice(0, 60000),
      remote: state.originRemote,
      changeKind: baseline ? "modified" : "created",
      preexistingChanges: baseline?.hadWorkingChanges ?? false
    });
  }
  return changes;
}

export async function collectWorkspaceDiff(workspace: WorkspaceConfig): Promise<{ stat: string; diff: string } | null> {
  const diff = await collectWorkspacePatch(workspace);
  if (!diff) return null;
  return { stat: diff.stat.slice(0, 8000), diff: diff.diff.slice(0, 60000) };
}

export async function collectWorkspacePatch(workspace: WorkspaceConfig): Promise<{ stat: string; diff: string } | null> {
  const requestedBase = workspace.source?.type === "github" ? workspace.source.baseSha : undefined;
  if (workspace.source?.type === "github" && !requestedBase) {
    throw new Error("GitHub workspace is missing its trusted base SHA");
  }
  const baseSha = requestedBase ?? await git(["rev-parse", "--verify", "HEAD^{commit}"], workspace.path)
    .then((result) => result.stdout.trim() || null)
    .catch(() => null);
  return collectWorkspacePatchFromBase(workspace, baseSha);
}

export async function collectWorkspacePatchFromBase(
  workspace: WorkspaceConfig,
  baseSha: string | null
): Promise<{ stat: string; diff: string } | null> {
  const inside = await git(["rev-parse", "--is-inside-work-tree"], workspace.path).catch(() => null);
  if (!inside || !inside.stdout.trim().includes("true")) return null;
  await assertSafeGitRepository(workspace.path);
  // Plain `git diff` omits untracked files and also omits changes already staged in
  // the real index. Use a disposable index initialized from the immutable GitHub
  // base captured during workspace preparation (or HEAD for local workspaces). This
  // makes committed-ahead, staged, unstaged, deleted, and untracked changes one
  // reviewable patch without touching any operator or agent staging state.
  const temporaryIndexDirectory = await mkdtemp(join(tmpdir(), "ai-dev-team-index-"));
  const indexEnv = { GIT_INDEX_FILE: join(temporaryIndexDirectory, "index") };
  try {
    if (baseSha) {
      const hasBase = await git(["rev-parse", "--verify", `${baseSha}^{commit}`], workspace.path)
        .then(() => true)
        .catch(() => false);
      if (!hasBase) throw new Error(`Review base commit is unavailable: ${baseSha}`);
    }
    await git(baseSha ? ["read-tree", baseSha] : ["read-tree", "--empty"], workspace.path, indexEnv);
    // Match the later `git add -A` publication path set exactly. Git itself
    // excludes ignored untracked files; collector-only exclusions could hide a
    // file that publication would otherwise commit without review.
    await git(["add", "-N", "--", "."], workspace.path, indexEnv);
    const [stat, diff] = await Promise.all([
      git(["diff", "--no-ext-diff", "--no-textconv", "--stat", "--", "."], workspace.path, indexEnv).then((result) => result.stdout),
      git(["diff", "--no-ext-diff", "--no-textconv", "--binary", "--", "."], workspace.path, indexEnv).then((result) => result.stdout)
    ]);
    if (!stat.trim() && !diff.trim()) return null;
    return { stat, diff };
  } finally {
    await rm(temporaryIndexDirectory, { recursive: true, force: true });
  }
}

async function discoverRootRepositories(rootPath: string): Promise<RootRepository[]> {
  const root = resolve(rootPath);
  const entries = await readdir(root, { withFileTypes: true });
  const candidates = [root, ...entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => join(root, entry.name))];
  const repositories = new Map<string, RootRepository>();
  for (const candidate of candidates) {
    const topLevel = await git(["rev-parse", "--show-toplevel"], candidate)
      .then((result) => resolve(result.stdout.trim()))
      .catch(() => null);
    if (!topLevel || topLevel !== resolve(candidate) || repositories.has(topLevel)) continue;
    repositories.set(topLevel, {
      name: topLevel === root ? "." : basename(topLevel),
      path: topLevel
    });
  }
  return [...repositories.values()].sort((left, right) => left.path.localeCompare(right.path));
}

async function rootRepositoryState(repository: RootRepository): Promise<{
  headSha: string | null;
  workingStateDigest: string;
  hadWorkingChanges: boolean;
  originRemote: string | null;
}> {
  const [headSha, status, patch, originRemote] = await Promise.all([
    git(["rev-parse", "--verify", "HEAD^{commit}"], repository.path)
      .then((result) => result.stdout.trim() || null)
      .catch(() => null),
    git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], repository.path)
      .then((result) => result.stdout),
    collectWorkspacePatch({ id: repository.path, label: repository.path, path: repository.path }),
    git(["remote", "get-url", "origin"], repository.path)
      .then((result) => result.stdout.trim() || null)
      .catch(() => null)
  ]);
  const patchText = patch?.diff ?? "";
  return {
    headSha,
    workingStateDigest: createHash("sha256").update(status).update("\0").update(patchText).digest("hex"),
    hadWorkingChanges: Boolean(status || patchText),
    originRemote
  };
}

export async function replaceWorkspacePatch(workspace: WorkspaceConfig, replacementDiff: string): Promise<void> {
  const current = await collectWorkspacePatch(workspace);
  if (current?.diff.trim()) {
    await applyPatchText(workspace.path, current.diff, true);
  }
  try {
    if (replacementDiff.trim()) {
      await applyPatchText(workspace.path, replacementDiff, false);
    }
  } catch (error) {
    if (current?.diff.trim()) {
      await applyPatchText(workspace.path, current.diff, false).catch(() => undefined);
    }
    throw error;
  }
}

function effectiveIsolation(config: AppConfig, workspace: WorkspaceConfig): WorkspaceIsolationConfig {
  return workspace.isolation ?? config.workspaceIsolation;
}

async function createWorktree(sourcePath: string, targetPath: string): Promise<void> {
  await git(["rev-parse", "--is-inside-work-tree"], sourcePath);
  await git(["worktree", "add", "--detach", targetPath, "HEAD"], sourcePath);
}

// Serializes cache-mutating git operations per shared repo cache path. The runner processes several
// jobs for the same repository concurrently; without this they run `git reset --hard` / `worktree add`
// on the SAME `/workspaces/github/<repo>/source` cache at once and collide on `.git/index.lock` /
// `config.lock` ("Another git process seems to be running"), which fatally fails workspace prep.
const repoCacheLocks = new Map<string, Promise<void>>();
function withRepoCacheLock<T>(cachePath: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoCacheLocks.get(cachePath) ?? Promise.resolve();
  const run = prev.then(() => fn(), () => fn());
  // Store a never-rejecting tail so the next waiter runs after this one without inheriting its error.
  repoCacheLocks.set(cachePath, run.then(() => undefined, () => undefined));
  return run;
}

async function prepareGitHubWorkspace(
  store: JobStore,
  config: AppConfig,
  job: Job,
  originalWorkspace: WorkspaceConfig,
  isolation: WorkspaceIsolationConfig,
  options: PrepareWorkspaceOptions = {}
): Promise<PreparedWorkspace> {
  const source = originalWorkspace.source;
  if (source?.type !== "github") throw new Error("missing GitHub workspace source");
  const root = config.github.cloneRoot ?? isolation.root ?? join(tmpdir(), "ai-dev-team-github");
  const repositoryRoot = join(root, stableWorkspacePathName(source.repository));
  const cachePath = join(repositoryRoot, "source");
  const target = options.targetPath ?? join(repositoryRoot, "worktrees", job.id);
  await mkdir(join(repositoryRoot, "worktrees"), { recursive: true });
  const auth = await githubAppAuthFromConfig(config.github);
  const remoteUrl = source.installationId > 0
    ? expectedGitHubRemoteUrl(config.github.apiBaseUrl, source.repository)
    : source.cloneUrl;
  const cacheSync = await withRepoCacheLock(cachePath, async () => {
    const sync = await ensureGitHubRepositoryCache(auth, source.installationId, remoteUrl, cachePath, source.defaultBranch, async (retry) => {
      await store.appendEvent({
        jobId: job.id,
        type: "workspace.git.retry",
        message: `Retrying GitHub workspace ${retry.operation} after transient git failure`,
        payload: {
          operation: retry.operation,
          attempt: retry.attempt,
          delayMs: retry.delayMs,
          error: retry.error.slice(0, 1000)
        }
      });
    });
    await git(["worktree", "prune"], cachePath).catch(() => undefined);
    await removeCachedWorktree(cachePath, target);
    await createGitHubWorktree(cachePath, target, source.defaultBranch);
    return sync;
  });
  await store.appendEvent({
    jobId: job.id,
    type: "workspace.git.synced",
    message: `Synced ${source.repository} cache to ${cacheSync.ref}`,
    payload: { sourcePath: cachePath, ref: cacheSync.ref, branch: source.defaultBranch ?? null }
  });
  const workspace: WorkspaceConfig = {
    ...originalWorkspace,
    path: target,
    isolation,
    source: { ...source, cloneUrl: remoteUrl, baseSha: cacheSync.sha }
  };
  await store.appendEvent({
    jobId: job.id,
    type: "workspace.prepared",
    message: `Prepared ${source.repository} worktree at ${target}`,
    payload: { sourcePath: cachePath, remoteUrl, workspacePath: target, mode: "github-cache", repository: source.repository, baseSha: cacheSync.sha }
  });
  return {
    workspace,
    originalWorkspace,
    isolation,
    cleanup: async (status) => cleanupWorkspace(isolation, cachePath, target, status)
  };
}

async function ensureGitHubRepositoryCache(
  auth: GitHubAppAuth | null,
  installationId: number,
  cloneUrl: string,
  cachePath: string,
  branch: string | undefined,
  onRetry?: GitNetworkRetryCallback
): Promise<{ ref: string; sha: string }> {
  const existing = await git(["rev-parse", "--is-inside-work-tree"], cachePath).catch(() => null);
  if (!existing?.stdout.trim().includes("true")) {
    await rm(cachePath, { recursive: true, force: true });
    await cloneGitHubRepository(auth, installationId, cloneUrl, cachePath, branch, onRetry);
    return syncGitHubRepositoryCache(cachePath, branch);
  }
  await fetchGitHubRepository(auth, installationId, cloneUrl, cachePath, branch, onRetry);
  await git(["remote", "set-url", "origin", cloneUrl], cachePath);
  return syncGitHubRepositoryCache(cachePath, branch);
}

async function syncGitHubRepositoryCache(cachePath: string, branch: string | undefined): Promise<{ ref: string; sha: string }> {
  const ref = branch ? `origin/${branch}` : "origin/HEAD";
  const sha = (await git(["rev-parse", "--verify", `${ref}^{commit}`], cachePath)).stdout.trim();
  if (!/^[0-9a-f]{40,64}$/i.test(sha)) throw new Error(`GitHub remote did not resolve to a commit: ${ref}`);
  await git(["reset", "--hard", sha], cachePath);
  await git(["clean", "-ffdx"], cachePath);
  return { ref, sha };
}

async function cloneGitHubRepository(
  auth: GitHubAppAuth | null,
  installationId: number,
  cloneUrl: string,
  targetPath: string,
  branch: string | undefined,
  onRetry?: GitNetworkRetryCallback
): Promise<void> {
  const args = ["clone"];
  if (branch) args.push("--branch", branch);
  args.push(cloneUrl, targetPath);
  await gitWithNetworkRetry(async () => {
    await rm(targetPath, { recursive: true, force: true });
    if (auth && installationId) {
      await withGitHubAuthEnv(auth, installationId, (env) => hardenedGit(args, process.cwd(), env, { timeoutMs: GITHUB_NETWORK_GIT_TIMEOUT_MS }));
      return;
    }
    await hardenedGit(args, process.cwd(), {}, { timeoutMs: GITHUB_NETWORK_GIT_TIMEOUT_MS });
  }, { operation: "clone", retryUnknown: true, onRetry });
}

async function fetchGitHubRepository(
  auth: GitHubAppAuth | null,
  installationId: number,
  remoteUrl: string,
  cachePath: string,
  branch: string | undefined,
  onRetry?: GitNetworkRetryCallback
): Promise<void> {
  if (!auth || !installationId) {
    const refspec = branch
      ? `+refs/heads/${branch}:refs/remotes/origin/${branch}`
      : "+refs/heads/*:refs/remotes/origin/*";
    await gitWithNetworkRetry(
      () => hardenedGit(["fetch", "--prune", remoteUrl, refspec], cachePath, {}, { timeoutMs: GITHUB_NETWORK_GIT_TIMEOUT_MS }).then(() => undefined),
      { operation: "fetch", retryUnknown: true, onRetry }
    );
    return;
  }

  // Never inject an installation token into a cache whose local config and hooks
  // were writable by a previous job. Download into a fresh, runner-owned mirror,
  // then import the verified object/ref into the persistent cache without secrets.
  const transportRoot = await mkdtemp(join(tmpdir(), "ai-dev-team-github-fetch-"));
  const transportPath = join(transportRoot, "repository.git");
  try {
    await gitWithNetworkRetry(async () => {
      await rm(transportPath, { recursive: true, force: true });
      await withGitHubAuthEnv(auth, installationId, (env) => hardenedGit(
        ["clone", "--mirror", remoteUrl, transportPath],
        process.cwd(),
        env,
        { timeoutMs: GITHUB_NETWORK_GIT_TIMEOUT_MS }
      ));
    }, { operation: "fetch", retryUnknown: true, onRetry });
    const refspec = branch
      ? `+refs/heads/${branch}:refs/remotes/origin/${branch}`
      : "+refs/heads/*:refs/remotes/origin/*";
    const expectedRef = branch ? `refs/heads/${branch}` : "HEAD";
    const expectedSha = (await git(["rev-parse", "--verify", `${expectedRef}^{commit}`], transportPath)).stdout.trim();
    await git(["fetch", "--prune", transportPath, refspec], cachePath);
    const importedRef = branch ? `refs/remotes/origin/${branch}` : "origin/HEAD";
    const importedSha = (await git(["rev-parse", "--verify", `${importedRef}^{commit}`], cachePath)).stdout.trim();
    if (importedSha !== expectedSha) throw new Error("Imported GitHub cache ref did not match the authenticated transport");
  } finally {
    await rm(transportRoot, { recursive: true, force: true });
  }
}

async function createGitHubWorktree(cachePath: string, targetPath: string, branch: string | undefined): Promise<void> {
  const ref = branch ? `origin/${branch}` : "HEAD";
  await git(["worktree", "add", "--detach", targetPath, ref], cachePath);
}

async function removeCachedWorktree(cachePath: string, targetPath: string): Promise<void> {
  await git(["worktree", "remove", "--force", targetPath], cachePath).catch(async () => {
    await rm(targetPath, { recursive: true, force: true });
  });
}

async function cleanupWorkspace(isolation: WorkspaceIsolationConfig, sourcePath: string, targetPath: string, status: "completed" | "failed" | "aborted"): Promise<void> {
  if (isolation.cleanup === "always" || (isolation.cleanup === "on_success" && status === "completed")) {
    await git(["worktree", "remove", "--force", targetPath], sourcePath).catch(async () => {
      await rm(targetPath, { recursive: true, force: true });
    });
  }
}

const RUNNER_GIT_CONFIG = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.alternateRefsCommand=",
  "-c", "credential.helper=",
  "-c", "credential.interactive=never",
  "-c", "core.sshCommand=/bin/false",
  "-c", "protocol.ext.allow=never",
  "-c", "diff.external=",
  "-c", "core.editor=/bin/false",
  "-c", "sequence.editor=/bin/false"
] as const;

export async function git(args: string[], cwd: string, env: Record<string, string> = {}, options: { timeoutMs?: number } = {}): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(GIT_EXECUTABLE, [...RUNNER_GIT_CONFIG, ...args], {
    cwd,
    env: minimalProcessEnvironment(env),
    maxBuffer: 1024 * 1024 * 20,
    timeout: options.timeoutMs
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

export async function hardenedGit(
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
  options: { timeoutMs?: number } = {}
): Promise<{ stdout: string; stderr: string }> {
  return git(args, cwd, env, options);
}

function minimalProcessEnvironment(env: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    LANG: process.env.LANG ?? "C.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    HOME: env.HOME ?? "/nonexistent",
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_SSH_COMMAND: "/bin/false",
    GIT_PAGER: "cat",
    PAGER: "cat"
  };
}

export async function assertSafeGitRepository(workspacePath: string): Promise<void> {
  const repositoryConfig = await git(["config", "--show-scope", "--includes", "--name-only", "--list"], workspacePath)
    .then((result) => {
      return result.stdout.split(/\r?\n/).map((line) => {
        const match = /^(local|worktree)\s+(.+)$/.exec(line.trim());
        return match?.[2] ?? null;
      }).filter((key): key is string => Boolean(key));
    });
  const unsafe = repositoryConfig.filter(isUnsafeLocalGitConfigKey);
  if (unsafe.length) {
    throw new Error(`Refusing job-controlled Git config with executable or transport-sensitive keys: ${unsafe.join(", ")}`);
  }
  for (const alternatesName of ["alternates", "http-alternates"]) {
    const reportedPath = (await git(["rev-parse", "--git-path", `objects/info/${alternatesName}`], workspacePath)).stdout.trim();
    const alternatesPath = resolve(workspacePath, reportedPath);
    const contents = await readFile(alternatesPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    if (contents.trim()) {
      throw new Error(`Refusing Git repository with external object alternates: ${alternatesName}`);
    }
  }
}

function isUnsafeLocalGitConfigKey(key: string): boolean {
  const value = key.toLowerCase();
  return value === "include.path"
    || value.startsWith("includeif.")
    || /^(?:filter\..*\.(?:clean|smudge|process|required)|diff\.external|diff\..*\.(?:command|textconv)|difftool\..*\.cmd|interactive\.difffilter)$/.test(value)
    || /^(?:core\.(?:askpass|editor|fsmonitor|hookspath|alternaterefscommand|sshcommand|gitproxy|pager|worktree)|sequence\.editor|gpg\.program|uploadpack\.packobjectshook)$/.test(value)
    || /^(?:credential\.|remote\..*\.(?:uploadpack|receivepack|pushurl)|http\..*\.extraheader|pager\.)/.test(value);
}

type GitNetworkRetryCallback = (retry: { operation: "clone" | "fetch"; attempt: number; delayMs: number; error: string }) => Promise<void>;

async function gitWithNetworkRetry(
  operation: () => Promise<void>,
  options: { operation: "clone" | "fetch"; retryUnknown?: boolean; onRetry?: GitNetworkRetryCallback }
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await operation();
      return;
    } catch (error) {
      const delayMs = GIT_NETWORK_RETRY_DELAYS_MS[attempt];
      if (!delayMs || isPermanentGitRemoteError(error) || (!options.retryUnknown && !isRetryableGitNetworkError(error))) throw error;
      await options.onRetry?.({
        operation: options.operation,
        attempt: attempt + 1,
        delayMs,
        error: gitErrorText(error)
      });
      await sleep(delayMs);
    }
  }
}

export function isRetryableGitNetworkError(error: unknown): boolean {
  const text = gitErrorText(error).toLowerCase();
  return [
    "failed to connect",
    "couldn't connect to server",
    "could not resolve host",
    "connection reset",
    "operation timed out",
    "the remote end hung up unexpectedly",
    "early eof",
    "tls connection",
    "http/2 stream"
  ].some((pattern) => text.includes(pattern));
}

export function isPermanentGitRemoteError(error: unknown): boolean {
  const text = gitErrorText(error).toLowerCase();
  return [
    "authentication failed",
    "could not read username",
    "repository not found",
    "repository does not exist",
    "not a git repository",
    "permission denied",
    "couldn't find remote ref",
    "remote branch",
    "invalid username or password"
  ].some((pattern) => text.includes(pattern));
}

function gitErrorText(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const record = error as { message?: unknown; stdout?: unknown; stderr?: unknown };
  return [record.message, record.stderr, record.stdout].filter((value): value is string => typeof value === "string").join("\n");
}

async function applyPatchText(workspacePath: string, diff: string, reverse: boolean): Promise<void> {
  const patchPath = join(tmpdir(), `ai-dev-team-patch-${randomUUID()}.diff`);
  await writeFile(patchPath, diff);
  try {
    const args = ["apply", "--whitespace=nowarn"];
    if (reverse) args.push("--reverse");
    args.push(patchPath);
    await git(args, workspacePath);
  } finally {
    await rm(patchPath, { force: true });
  }
}

export async function withGitHubAuthEnv<T>(auth: GitHubAppAuth, installationId: number, run: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const token = await createInstallationToken(auth, installationId);
  const authRoot = await mkdtemp(join(tmpdir(), "ai-dev-team-git-auth-"));
  const askPassPath = await writeGitAskPassScript(authRoot);
  try {
    return await run({
      HOME: authRoot,
      XDG_CONFIG_HOME: authRoot,
      GIT_ASKPASS: askPassPath,
      GIT_TERMINAL_PROMPT: "0",
      GIT_USERNAME: "x-access-token",
      GIT_PASSWORD: token.token
    });
  } finally {
    await rm(authRoot, { recursive: true, force: true });
  }
}

/**
 * Push from a fresh bare transport repository so job-controlled hooks, remotes,
 * credential helpers, and URL rewrites never run in a process holding the token.
 */
export async function pushGitHubBranchWithAuth(
  auth: GitHubAppAuth,
  installationId: number,
  workspacePath: string,
  branch: string,
  publicationHead: string,
  remoteUrl: string,
  baseBranch: string,
  baseSha: string
): Promise<void> {
  const transport = await prepareGitPushTransport(workspacePath, branch, publicationHead, baseSha);
  try {
    // Obtain and expose the installation token only after every job-controlled
    // repository operation is complete. The remaining Git commands run solely in
    // the new bare transport repository created by the runner.
    await withGitHubAuthEnv(auth, installationId, (env) => pushPreparedGitTransport(
      transport.path,
      branch,
      remoteUrl,
      baseBranch,
      baseSha,
      env
    ));
  } finally {
    await rm(transport.root, { recursive: true, force: true });
  }
}

/** Exported for deterministic adversarial tests; callers should normally use the auth wrapper above. */
export async function pushGitBranchToExpectedRemote(
  workspacePath: string,
  branch: string,
  publicationHead: string,
  remoteUrl: string,
  baseBranch: string,
  baseSha: string,
  authEnv: Record<string, string>
): Promise<void> {
  const transport = await prepareGitPushTransport(workspacePath, branch, publicationHead, baseSha);
  try {
    await pushPreparedGitTransport(transport.path, branch, remoteUrl, baseBranch, baseSha, authEnv);
  } finally {
    await rm(transport.root, { recursive: true, force: true });
  }
}

async function prepareGitPushTransport(
  workspacePath: string,
  branch: string,
  publicationHead: string,
  baseSha: string
): Promise<{ root: string; path: string }> {
  await assertSafeGitRepository(workspacePath);
  await git(["check-ref-format", "--branch", branch], workspacePath);
  if (!/^[0-9a-f]{40,64}$/i.test(baseSha)) throw new Error("invalid trusted GitHub base SHA");
  if (!/^[0-9a-f]{40,64}$/i.test(publicationHead)) throw new Error("invalid GitHub publication commit SHA");
  await git(["merge-base", "--is-ancestor", baseSha, publicationHead], workspacePath).catch(() => {
    throw new Error("Publication commit is not descended from the trusted GitHub base");
  });

  const transportRoot = await mkdtemp(join(tmpdir(), "ai-dev-team-github-push-"));
  const transportPath = join(transportRoot, "repository.git");
  try {
    await git(["init", "--bare", transportPath], transportRoot);
    await git([
      "fetch",
      "--no-tags",
      workspacePath,
      `+${publicationHead}:refs/heads/${branch}`
    ], transportPath);
    return { root: transportRoot, path: transportPath };
  } catch (error) {
    await rm(transportRoot, { recursive: true, force: true });
    throw error;
  }
}

async function pushPreparedGitTransport(
  transportPath: string,
  branch: string,
  remoteUrl: string,
  baseBranch: string,
  baseSha: string,
  authEnv: Record<string, string>
): Promise<void> {
  await git(["check-ref-format", "--branch", baseBranch], transportPath);
  const remoteRefs = await hardenedGit([
    "ls-remote",
    "--refs",
    remoteUrl,
    `refs/heads/${baseBranch}`,
    `refs/heads/${branch}`
  ], transportPath, authEnv, { timeoutMs: GITHUB_NETWORK_GIT_TIMEOUT_MS });
  const refs = new Map(remoteRefs.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, ref] = line.trim().split(/\s+/, 2);
    return [ref, sha] as const;
  }));
  const remoteBaseSha = refs.get(`refs/heads/${baseBranch}`);
  if (remoteBaseSha !== baseSha) {
    throw new Error("GitHub base branch changed after workspace preparation; prepare a fresh job before publishing");
  }
  const remoteBranchSha = refs.get(`refs/heads/${branch}`) ?? "";
  await hardenedGit([
    "push",
    `--force-with-lease=refs/heads/${branch}:${remoteBranchSha}`,
    `--force-with-lease=refs/heads/${baseBranch}:${baseSha}`,
    remoteUrl,
    `refs/heads/${branch}:refs/heads/${branch}`
  ], transportPath, authEnv, { timeoutMs: GITHUB_NETWORK_GIT_TIMEOUT_MS });
}

async function writeGitAskPassScript(root: string): Promise<string> {
  const scriptPath = join(root, "askpass.sh");
  await writeFile(
    scriptPath,
    [
      "#!/bin/sh",
      "case \"$1\" in",
      "*Username*) printf '%s\\n' \"$GIT_USERNAME\" ;;",
      "*) printf '%s\\n' \"$GIT_PASSWORD\" ;;",
      "esac",
      ""
    ].join("\n"),
    { mode: 0o700 }
  );
  return scriptPath;
}

/** Derive the only authenticated Git transport URL from trusted app config and owner/repo metadata. */
export function expectedGitHubRemoteUrl(apiBaseUrl: string | undefined, repository: string): string {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository);
  if (!match || match[1] === "." || match[1] === ".." || match[2] === "." || match[2] === "..") {
    throw new Error(`invalid GitHub repository: ${repository}`);
  }
  const api = new URL(apiBaseUrl ?? "https://api.github.com");
  if (api.protocol !== "https:") throw new Error("GitHub API base URL must use HTTPS for authenticated Git transport");
  const origin = api.hostname.toLowerCase() === "api.github.com"
    ? "https://github.com"
    : api.origin;
  return `${origin}/${match[1]}/${match[2]}.git`;
}

async function resolveGitHubJobWorkspace(store: JobStore, config: AppConfig, job: Job): Promise<WorkspaceConfig | null> {
  const repositoryName = githubRepositoryNameFromWorkspaceId(job.workspaceId);
  if (!repositoryName) return null;

  const registeredRepository = await store.getGitHubRepository(repositoryName);
  if (registeredRepository) return workspaceFromGitHubRepository(config, registeredRepository);

  const events = await store.listEvents(job.id);
  const githubEvent = events.find((event) => event.type === "github.webhook" && event.payload.repository && typeof event.payload.repository === "object");
  const eventWorkspace = workspaceFromGitHubEvent(config, job, githubEvent);
  if (eventWorkspace) return eventWorkspace;

  throw new Error(`GitHub workspace metadata is missing for ${repositoryName}; sync GitHub repositories before running this job.`);
}

function workspaceFromGitHubRepository(config: AppConfig, repository: GitHubRepository): WorkspaceConfig {
  return {
    id: `github:${repository.fullName}`,
    label: repository.fullName,
    path: repository.cloneUrl,
    isolation: {
      ...config.workspaceIsolation,
      mode: "worktree"
    },
    source: {
      type: "github",
      repository: repository.fullName,
      cloneUrl: repository.cloneUrl,
      defaultBranch: repository.defaultBranch ?? undefined,
      installationId: repository.installationId
    }
  };
}

/**
 * Resolve declared `owner/repo` names to registered GitHub workspaces (worktree, github-sourced),
 * preserving order and dropping duplicates / unregistered repos. Used when a chat session escalates
 * to a repo-scoped build: the returned entries feed prepareJobWorkspace (single) or
 * prepareMultiRepoWorkspace (several), and the github source lets the runner publish a PR per repo.
 */
export async function resolveGitHubWorkspacesByName(store: JobStore, config: AppConfig, names: string[]): Promise<MultiRepoWorkspaceEntry[]> {
  const entries: MultiRepoWorkspaceEntry[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const fullName = name.trim();
    const key = fullName.toLowerCase();
    if (!fullName || seen.has(key)) continue;
    const repository = await store.getGitHubRepository(fullName).catch(() => null);
    if (!repository) continue;
    seen.add(key);
    const workspace = workspaceFromGitHubRepository(config, repository);
    entries.push({ workspace, directoryName: workspaceDirectoryName(workspace) });
  }
  return entries;
}

async function workspaceFromMultiRepoPayload(store: JobStore, config: AppConfig, payload: Record<string, unknown>): Promise<WorkspaceConfig | null> {
  const workspaceId = stringValue(payload.workspaceId);
  if (workspaceId?.startsWith("github:")) {
    const repositoryName = githubRepositoryNameFromWorkspaceId(workspaceId);
    if (!repositoryName) return null;
    const repository = await store.getGitHubRepository(repositoryName);
    if (repository) return workspaceFromGitHubRepository(config, repository);
  }
  if (workspaceId) {
    const configured = config.workspaces.find((workspace) => workspace.id === workspaceId);
    if (configured) return configured;
  }

  const repositoryName = stringValue(payload.repository);
  if (repositoryName) {
    const repository = await store.getGitHubRepository(repositoryName);
    if (repository) return workspaceFromGitHubRepository(config, repository);
    const cloneUrl = stringValue(payload.cloneUrl);
    const installationId = numberValue(payload.installationId);
    if (cloneUrl && installationId !== null) {
      return {
        id: `github:${repositoryName}`,
        label: repositoryName,
        path: cloneUrl,
        isolation: { ...config.workspaceIsolation, mode: "worktree" },
        source: {
          type: "github",
          repository: repositoryName,
          cloneUrl,
          defaultBranch: stringValue(payload.defaultBranch) ?? undefined,
          installationId
        }
      };
    }
  }

  const path = stringValue(payload.path);
  if (workspaceId && path) {
    return {
      id: workspaceId,
      label: stringValue(payload.label) ?? workspaceId,
      path,
      isolation: config.workspaceIsolation
    };
  }
  return null;
}

async function writeMultiRepoManifest(parentWorkspace: WorkspaceConfig, entries: Array<PreparedWorkspace & { directoryName: string }>): Promise<void> {
  const rows = entries.map((entry) => {
    const source = entry.workspace.source?.type === "github" ? `GitHub ${entry.workspace.source.repository}` : `workspace ${entry.workspace.id}`;
    return `- \`${entry.directoryName}/\`: ${entry.workspace.label} (${source})`;
  });
  const content = [
    "# Multi-Repo Workspace",
    "",
    "This AI Dev Team session spans multiple repositories.",
    "",
    "Work inside the repository subdirectories listed below. The parent directory is only a coordination root; do not put product code, generated app files, or tests directly in the parent directory.",
    "",
    "Each changed GitHub repository will be published as its own pull request by the runner after the job completes.",
    "",
    "Repositories:",
    ...rows,
    ""
  ].join("\n");
  await writeFile(join(parentWorkspace.path, "MULTI_REPO_WORKSPACE.md"), content);
  await writeFile(join(parentWorkspace.path, "AGENTS.md"), content);
}

function multiRepoWorkspacePayload(workspace: WorkspaceConfig, directoryName: string): Record<string, unknown> {
  return {
    workspaceId: workspace.id,
    label: workspace.label,
    path: workspace.path,
    directoryName,
    repository: workspace.source?.type === "github" ? workspace.source.repository : null,
    cloneUrl: workspace.source?.type === "github" ? workspace.source.cloneUrl : null,
    defaultBranch: workspace.source?.type === "github" ? workspace.source.defaultBranch ?? null : null,
    installationId: workspace.source?.type === "github" ? workspace.source.installationId : null
  };
}

function workspaceFromGitHubEvent(config: AppConfig, job: Job, event: JobEvent | undefined): WorkspaceConfig | null {
  if (!event) return null;
  const repository = event.payload.repository as Record<string, unknown>;
  const fullName = stringValue(repository.fullName) ?? stringValue(repository.full_name) ?? job.workspaceId.replace(/^github:/, "");
  if (!fullName) return null;
  const cloneUrl = stringValue(repository.cloneUrl) ?? stringValue(repository.clone_url) ?? `https://github.com/${fullName}.git`;
  const installationId = numberValue(event.payload.installationId) ?? numberValue(repository.installationId) ?? 0;
  return {
    id: job.workspaceId,
    label: fullName,
    path: cloneUrl,
    isolation: {
      ...config.workspaceIsolation,
      mode: "worktree"
    },
    source: {
      type: "github",
      repository: fullName,
      cloneUrl,
      defaultBranch: stringValue(repository.defaultBranch) ?? stringValue(repository.default_branch) ?? undefined,
      installationId,
      issueNumber: numberValue(event.payload.issueNumber) ?? undefined,
      pullRequestNumber: numberValue(event.payload.pullRequestNumber) ?? undefined
    }
  };
}

function githubRepositoryNameFromWorkspaceId(workspaceId: string): string | null {
  if (!workspaceId.startsWith("github:")) return null;
  const repository = workspaceId.replace(/^github:/, "").trim();
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ? repository : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function workspaceDirectoryName(workspace: WorkspaceConfig): string {
  const sourceName = workspace.source?.type === "github" ? workspace.source.repository : workspace.id;
  return stableWorkspacePathName(sourceName);
}
