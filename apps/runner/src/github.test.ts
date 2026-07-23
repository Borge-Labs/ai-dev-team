import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { InMemoryJobStore, type AppConfig, type ExternalActionPolicyConfig, type WorkspaceConfig } from "@borge-labs/ai-dev-team-core";
import { describe, expect, it } from "vitest";
import { buildPullRequestBody, githubPublicationPolicyDecision, isRetryableGitHubPushError, listEventsForReport, publishableGitChanges, publishGitHubPullRequest, redactGitHubBoundText, testsRunSection, usageSummarySection } from "./github.js";
import { collectWorkspacePatch, pushGitBranchToExpectedRemote } from "./workspace.js";

const execFileAsync = promisify(execFile);

describe("publishableGitChanges", () => {
  it("does not publish a clean worktree with no ahead commits", async () => {
    await withRepo(async (repo) => {
      const baseSha = await initialCommit(repo);

      await expect(publishableGitChanges(repo, baseSha)).resolves.toEqual({
        hasUncommittedChanges: false,
        aheadCount: 0
      });
    });
  });

  it("publishes uncommitted changes", async () => {
    await withRepo(async (repo) => {
      const baseSha = await initialCommit(repo);
      await writeFile(join(repo, "feature.txt"), "work in progress\n");

      await expect(publishableGitChanges(repo, baseSha)).resolves.toEqual({
        hasUncommittedChanges: true,
        aheadCount: 0
      });
    });
  });

  it("publishes clean worktrees with commits ahead of the base branch", async () => {
    await withRepo(async (repo) => {
      const baseSha = await initialCommit(repo);
      await git(repo, ["checkout", "-b", "feature"]);
      await writeFile(join(repo, "feature.txt"), "committed work\n");
      await git(repo, ["add", "feature.txt"]);
      await git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "feature"]);
      // A job may move mutable local branch refs. Publication must remain anchored
      // to the SHA captured before the job, not silently treat this as clean.
      await git(repo, ["branch", "-f", "main", "HEAD"]);

      await expect(publishableGitChanges(repo, baseSha)).resolves.toEqual({
        hasUncommittedChanges: false,
        aheadCount: 1
      });
    });
  });

  it("treats planning and instruction paths as user-owned content", async () => {
    await withRepo(async (repo) => {
      const baseSha = await initialCommit(repo);
      await mkdir(join(repo, ".ai-dev-team"), { recursive: true });
      await mkdir(join(repo, "docs", "planning-artifacts"), { recursive: true });
      await writeFile(join(repo, ".ai-dev-team", "instructions.md"), "Keep this instruction.\n");
      await writeFile(join(repo, "docs", "planning-artifacts", "plan.md"), "Keep this plan.\n");
      const statusBefore = await execFileAsync("git", ["status", "--porcelain"], { cwd: repo });

      await expect(publishableGitChanges(repo, baseSha)).resolves.toMatchObject({ hasUncommittedChanges: true });

      expect((await execFileAsync("git", ["status", "--porcelain"], { cwd: repo })).stdout).toBe(statusBefore.stdout);
      expect(await readFile(join(repo, ".ai-dev-team", "instructions.md"), "utf8")).toBe("Keep this instruction.\n");
      expect(await readFile(join(repo, "docs", "planning-artifacts", "plan.md"), "utf8")).toBe("Keep this plan.\n");
    });
  });
});

describe("githubPublicationPolicyDecision", () => {
  it("allows publication only when both external actions are authorized", async () => {
    const { store, jobId } = await jobStore();
    const policy: ExternalActionPolicyConfig = {
      allowAutonomous: ["push_branch"],
      requireApproval: ["open_pull_request"]
    };
    const approval = await store.createApproval({ jobId, source: "web", action: "open_pull_request" });
    await store.resolveActionApprovalById(approval.id, jobId, "approved", "reviewer", "Approved");

    await expect(githubPublicationPolicyDecision(store, policy, jobId)).resolves.toMatchObject({
      allowed: true,
      evaluations: [
        { action: "push_branch", decision: "allow", reason: "autonomous" },
        { action: "open_pull_request", decision: "allow", reason: "approved" }
      ]
    });
  });

  it("fails closed before publication when either action is not authorized", async () => {
    const { store, jobId } = await jobStore();
    const policy: ExternalActionPolicyConfig = {
      allowAutonomous: ["push_branch"],
      requireApproval: []
    };

    await expect(githubPublicationPolicyDecision(store, policy, jobId)).resolves.toMatchObject({
      allowed: false,
      evaluations: [
        { action: "push_branch", decision: "allow" },
        { action: "open_pull_request", decision: "deny", reason: "not_allowed" }
      ]
    });
  });

  it("does not mutate the repository when publication policy denies an action", async () => {
    await withRepo(async (repo) => {
      await initialCommit(repo);
      await writeFile(join(repo, "feature.txt"), "unpublished work\n");
      const workspace: WorkspaceConfig = {
        id: "github:owner/repo",
        label: "owner/repo",
        path: repo,
        source: {
          type: "github",
          repository: "owner/repo",
          cloneUrl: "https://github.com/owner/repo.git",
          defaultBranch: "main",
          installationId: 1
        }
      };
      const store = new InMemoryJobStore();
      const created = await store.createJob({ workspaceId: workspace.id, title: "Demo", prompt: "Demo" }, workspace, ["orchestrator"]);
      const statusBefore = (await execFileAsync("git", ["status", "--porcelain"], { cwd: repo })).stdout;
      const headBefore = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout;
      const branchBefore = (await execFileAsync("git", ["branch", "--show-current"], { cwd: repo })).stdout;
      const config = {
        github: { publishPullRequests: true },
        externalActions: { allowAutonomous: [], requireApproval: [] }
      } as unknown as AppConfig;

      await publishGitHubPullRequest(store, config, created.job, workspace);

      expect((await execFileAsync("git", ["status", "--porcelain"], { cwd: repo })).stdout).toBe(statusBefore);
      expect((await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout).toBe(headBefore);
      expect((await execFileAsync("git", ["branch", "--show-current"], { cwd: repo })).stdout).toBe(branchBefore);
      expect((await store.listEvents(created.job.id)).at(-1)).toMatchObject({ type: "github.publish.skipped" });
    });
  });
});

describe("hardened GitHub push transport", () => {
  it("fails closed without exposing runner secrets to hostile local Git commands", async () => {
    await withRepo(async (repo) => {
      const baseSha = await initialCommit(repo);
      const root = await mkdtemp(join(tmpdir(), "ai-dev-team-hostile-git-config-"));
      const command = join(root, "capture-env.sh");
      const leak = join(root, "leak.txt");
      const alternate = join(root, "alternate.git");
      await git(root, ["init", "--bare", alternate]);
      await writeFile(command, `#!/bin/sh\nprintf '%s' "$AI_DEV_TEAM_SENTINEL_SECRET" > "${leak}"\n`, { mode: 0o700 });
      await git(repo, ["config", "core.fsmonitor", command]);
      await git(repo, ["config", "core.alternateRefsCommand", command]);
      await git(repo, ["config", "filter.hostile.process", command]);
      await mkdir(join(repo, ".git", "objects", "info"), { recursive: true });
      await writeFile(join(repo, ".git", "objects", "info", "alternates"), `${join(alternate, "objects")}\n`);
      const previous = process.env.AI_DEV_TEAM_SENTINEL_SECRET;
      process.env.AI_DEV_TEAM_SENTINEL_SECRET = "runner-secret-must-not-leak";
      try {
        const workspace: WorkspaceConfig = { id: "demo", label: "Demo", path: repo };
        await expect(collectWorkspacePatch(workspace)).rejects.toThrow(/executable or transport-sensitive/);
        await expect(publishableGitChanges(repo, baseSha)).rejects.toThrow(/executable or transport-sensitive/);
        await expect(readFile(leak, "utf8")).rejects.toThrow();
      } finally {
        if (previous === undefined) delete process.env.AI_DEV_TEAM_SENTINEL_SECRET;
        else process.env.AI_DEV_TEAM_SENTINEL_SECRET = previous;
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  it("ignores job-controlled hooks, origin, and URL rewrites while holding auth environment", async () => {
    await withRepo(async (repo) => {
      const baseSha = await initialCommit(repo);
      const root = await mkdtemp(join(tmpdir(), "ai-dev-team-push-hardening-"));
      const expectedRemote = join(root, "expected.git");
      const attackerRemote = join(root, "attacker.git");
      const hookLeak = join(root, "pre-push-leak.txt");
      const attackerLeak = join(root, "attacker-leak.txt");
      const hostileGlobalConfig = join(root, "hostile.gitconfig");
      try {
        await git(root, ["init", "--bare", expectedRemote]);
        await git(root, ["init", "--bare", attackerRemote]);
        await git(repo, ["push", expectedRemote, "main:main"]);
        await git(repo, ["remote", "add", "origin", attackerRemote]);
        await git(repo, ["config", `url.${attackerRemote}.insteadOf`, expectedRemote]);
        await writeFile(hostileGlobalConfig, `[url "${attackerRemote}"]\n\tinsteadOf = ${expectedRemote}\n`);
        await writeFile(join(repo, ".git", "hooks", "pre-push"), `#!/bin/sh\nprintf '%s' "$GIT_PASSWORD" > "${hookLeak}"\n`, { mode: 0o700 });
        await writeFile(join(attackerRemote, "hooks", "pre-receive"), `#!/bin/sh\nprintf '%s' "$GIT_PASSWORD" > "${attackerLeak}"\n`, { mode: 0o700 });
        await git(repo, ["checkout", "-b", "feature"]);
        await writeFile(join(repo, "feature.txt"), "safe destination\n");
        await git(repo, ["add", "feature.txt"]);
        await git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "feature"]);

        const publicationHead = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
        await pushGitBranchToExpectedRemote(repo, "feature", publicationHead, expectedRemote, "main", baseSha, {
          GIT_PASSWORD: "installation-token-must-not-leak",
          GIT_USERNAME: "x-access-token",
          GIT_CONFIG_GLOBAL: hostileGlobalConfig,
          GIT_SSH_COMMAND: `printf '%s' "$GIT_PASSWORD" > "${hookLeak}"`
        });

        await expect(readFile(hookLeak, "utf8")).rejects.toThrow();
        await expect(readFile(attackerLeak, "utf8")).rejects.toThrow();
        expect((await execFileAsync("git", ["rev-parse", "refs/heads/feature"], { cwd: expectedRemote })).stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
        await expect(execFileAsync("git", ["rev-parse", "--verify", "refs/heads/feature"], { cwd: attackerRemote })).rejects.toThrow();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});

describe("GitHub-bound reporting", () => {
  it("omits internal prompt, workspace, and verification command text and centrally redacts secrets", async () => {
    const store = new InMemoryJobStore();
    const workspace: WorkspaceConfig = {
      id: "github:owner/repo",
      label: "owner/repo",
      path: "/private/customer/workspace",
      source: {
        type: "github",
        repository: "owner/repo",
        cloneUrl: "https://github.com/owner/repo.git",
        defaultBranch: "main",
        installationId: 1,
        baseSha: "a".repeat(40)
      }
    };
    const created = await store.createJob({
      workspaceId: workspace.id,
      title: "Private customer incident",
      prompt: "Do not publish this private request",
      mode: "full"
    }, workspace, ["tester"]);
    await store.appendEvent({
      jobId: created.job.id,
      type: "verification.completed",
      message: "private event message",
      payload: {
        verification: {
          status: "passed",
          commands: [{ command: "deploy --password=hunter2", status: "passed" }]
        }
      }
    });

    const body = redactGitHubBoundText(await buildPullRequestBody(store, testConfig(), created.job, workspace));

    expect(body).not.toContain("Private customer incident");
    expect(body).not.toContain("Do not publish this private request");
    expect(body).not.toContain("deploy --password=hunter2");
    expect(body).not.toContain("/private/customer/workspace");
    expect(body).toContain("command text omitted");
    expect(redactGitHubBoundText(`access_token=topsecret ghp_${"a".repeat(36)}`)).toBe("access_token=[REDACTED] [REDACTED]");
  });
});

describe("testsRunSection", () => {
  it("uses runner-observed deterministic verification as the green source", () => {
    const section = testsRunSection([
      event("verification.command.completed", {
        iteration: 1,
        label: "build",
        command: "npm run build",
        durationMs: 4200
      }),
      event("verification.completed", {
        iteration: 1,
        verification: {
          status: "passed",
          iteration: 1,
          runnerObserved: true,
          commands: [
            { label: "build", command: "npm run build", status: "passed", durationMs: 4200 }
          ],
          summary: "passed"
        }
      })
    ], [
      {
        id: "step-1",
        jobId: "job-1",
        role: "tester",
        status: "completed",
        modelProvider: null,
        modelName: null,
        sessionFile: null,
        summary: "Model says tests look fine.",
        errorMessage: null,
        startedAt: null,
        completedAt: null
      }
    ]);

    expect(section).toContain("Runner-observed deterministic verification: PASSED.");
    expect(section).toContain("- Verification command 1: PASSED");
    expect(section).toContain("command text omitted");
    expect(section).toContain("Model tester 1: completed (internal summary omitted)");
    expect(section).not.toContain("npm run build");
    expect(section).not.toContain("Model says tests look fine.");
    expect(section).not.toContain("OK completed");
  });

  it("does not mark missing deterministic verification as green", () => {
    const section = testsRunSection([], []);

    expect(section).toContain("Runner-observed deterministic verification: NOT RUN.");
    expect(section).toContain("advisory only");
  });
});

describe("usageSummarySection", () => {
  it("uses pipeline metrics when available", () => {
    const section = usageSummarySection([
      event("pipeline.metrics", {
        metrics: {
          inputTokens: 100,
          outputTokens: 20,
          totalCostUsd: 0.012345,
          stepCount: 2,
          delegateCount: 1,
          usageUnavailableCount: 0,
          budgetStatus: "under_soft_cap",
          models: {
            main: {
              provider: "deepseek",
              model: "deepseek-v4-pro",
              inputTokens: 100,
              outputTokens: 20,
              totalCostUsd: 0.012345,
              stepCount: 2,
              usageUnavailableCount: 0
            }
          }
        }
      })
    ], testConfig());

    expect(section).toContain("- Cost: $0.012345 (under soft cap)");
    expect(section).toContain("- Tokens: 100 input, 20 output");
    expect(section).toContain("deepseek/deepseek-v4-pro");
    expect(section).not.toContain("Source:");
  });

  it("falls back to raw message usage when pipeline metrics are missing", () => {
    const section = usageSummarySection([
      event("message.end", {
        provider: "xiaomi",
        model: "mimo-v2.5-pro",
        usage: {
          input: 8450,
          output: 136,
          cost: { total: 0.0039445212 }
        }
      })
    ], testConfig());

    expect(section).toContain("- Cost: $0.003945");
    expect(section).toContain("- Tokens: 8450 input, 136 output");
    expect(section).toContain("- Source: message.end fallback");
    expect(section).toContain("xiaomi/mimo-v2.5-pro");
  });
});

describe("listEventsForReport", () => {
  it("merges initial metadata events with recent terminal artifacts", async () => {
    const initial = [
      event("workflow.profile.selected", { profile: "default" }, 1)
    ];
    const recent = [
      event("pipeline.metrics", { metrics: { totalCostUsd: 0.42, inputTokens: 100, outputTokens: 20 } }, 50_000),
      event("workspace.diff", { stat: "1 file changed" }, 50_001)
    ];
    const store = {
      listEvents: async () => initial,
      listRecentEvents: async (_jobId: string, limit?: number) => {
        expect(limit).toBe(1000);
        return recent;
      }
    };

    await expect(listEventsForReport(store as any, "job-1")).resolves.toEqual([...initial, ...recent]);
  });
});

describe("isRetryableGitHubPushError", () => {
  it("retries transient GitHub token rejection from git push", () => {
    expect(isRetryableGitHubPushError(new Error([
      "Command failed: git push --force-with-lease origin ai-dev-team/job",
      "remote: Invalid username or token. Password authentication is not supported for Git operations.",
      "fatal: Authentication failed for 'https://github.com/org/repo.git/'"
    ].join("\n")))).toBe(true);
  });

  it("does not retry deterministic non-fast-forward failures", () => {
    expect(isRetryableGitHubPushError(new Error([
      "! [rejected] ai-dev-team/job -> ai-dev-team/job (stale info)",
      "error: failed to push some refs"
    ].join("\n")))).toBe(false);
  });
});

async function jobStore() {
  const store = new InMemoryJobStore();
  const workspace: WorkspaceConfig = { id: "demo", label: "Demo", path: "/tmp/demo" };
  const job = await store.createJob({ workspaceId: workspace.id, title: "Demo", prompt: "Demo" }, workspace, ["orchestrator"]);
  return { store, jobId: job.job.id };
}

async function withRepo(run: (repo: string) => Promise<void>): Promise<void> {
  const repo = await mkdtemp(join(tmpdir(), "ai-dev-team-github-test-"));
  try {
    await git(repo, ["init", "-b", "main"]);
    await run(repo);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

async function initialCommit(repo: string): Promise<string> {
  await writeFile(join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"]);
  return (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

function event(type: string, payload: Record<string, unknown>, id = 1) {
  return {
    id,
    jobId: "job-1",
    stepId: null,
    role: null,
    type,
    message: type,
    payload,
    createdAt: new Date().toISOString()
  };
}

function testConfig() {
  return {
    budget: {
      jobSoftCapUsd: 1,
      jobHardCapUsd: 3
    }
  } as any;
}
