import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { InMemoryJobStore, stableWorkspacePathName, type AppConfig, type WorkspaceConfig } from "@borge-labs/ai-dev-team-core";
import { captureRootRepoBaselines, collectMultiRepoDiffs, collectRootRepoChanges, collectWorkspacePatch, expectedGitHubRemoteUrl, hardenedGit, isPermanentGitRemoteError, isRetryableGitNetworkError, prepareJobWorkspace, prepareMultiRepoWorkspace, resolveGitHubWorkspacesByName, resolveJobWorkspace, resolveMultiRepoWorkspaces } from "./workspace.js";

const execFileAsync = promisify(execFile);

describe("resolveGitHubWorkspacesByName", () => {
  it("maps registered owner/repo names to github workspaces, dropping duplicates and unregistered repos", async () => {
    const store = new InMemoryJobStore();
    await store.upsertGitHubRepository({
      repositoryId: 7,
      installationId: 99,
      fullName: "example-org/example-api",
      private: true,
      defaultBranch: "main",
      cloneUrl: "https://github.com/example-org/example-api.git",
      htmlUrl: "https://github.com/example-org/example-api"
    });

    const entries = await resolveGitHubWorkspacesByName(store, testConfig(), [
      "example-org/example-api",
      "example-org/example-api",
      "owner/unregistered"
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0].workspace.source).toEqual({
      type: "github",
      repository: "example-org/example-api",
      cloneUrl: "https://github.com/example-org/example-api.git",
      defaultBranch: "main",
      installationId: 99
    });
    expect(entries[0].workspace.isolation?.mode).toBe("worktree");
    expect(entries[0].directoryName).toBeTruthy();
  });

  it("returns no entries when nothing resolves", async () => {
    const entries = await resolveGitHubWorkspacesByName(new InMemoryJobStore(), testConfig(), ["owner/unregistered"]);
    expect(entries).toEqual([]);
  });

  it("keeps sanitization-colliding repository names in distinct multi-repo directories", async () => {
    const store = new InMemoryJobStore();
    for (const [repositoryId, fullName] of [[1, "foo/bar-baz"], [2, "foo-bar/baz"]] as const) {
      await store.upsertGitHubRepository({
        repositoryId,
        installationId: 1,
        fullName,
        private: true,
        defaultBranch: "main",
        cloneUrl: `https://github.com/${fullName}.git`,
        htmlUrl: null
      });
    }

    const entries = await resolveGitHubWorkspacesByName(store, testConfig(), ["foo/bar-baz", "foo-bar/baz"]);

    expect(entries).toHaveLength(2);
    expect(entries[0].directoryName).not.toBe(entries[1].directoryName);
    expect(new Set(entries.map((entry) => entry.directoryName))).toEqual(new Set([
      stableWorkspacePathName("foo/bar-baz"),
      stableWorkspacePathName("foo-bar/baz")
    ]));
  });
});

describe("expectedGitHubRemoteUrl", () => {
  it("derives authenticated transport URLs from app config rather than a mutable git origin", () => {
    expect(expectedGitHubRemoteUrl("https://api.github.com", "owner/repo")).toBe("https://github.com/owner/repo.git");
    expect(expectedGitHubRemoteUrl("https://github.example.com/api/v3", "owner/repo")).toBe("https://github.example.com/owner/repo.git");
    expect(() => expectedGitHubRemoteUrl("http://github.example.com/api/v3", "owner/repo")).toThrow(/HTTPS/);
    expect(() => expectedGitHubRemoteUrl("https://api.github.com", "owner/repo/extra")).toThrow(/invalid GitHub repository/);
  });

  it("ignores inherited URL rewrites and hook configuration for fresh network clones", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-clone-hardening-"));
    const expected = await gitRemote(root, "expected", "expected content\n");
    const attacker = await gitRemote(root, "attacker", "attacker content\n");
    const target = join(root, "clone");
    const hookRoot = join(root, "hostile-hooks");
    const hookLeak = join(root, "hook-leak.txt");
    const hostileConfig = join(root, "hostile.gitconfig");
    await mkdir(hookRoot, { recursive: true });
    await writeFile(join(hookRoot, "post-checkout"), `#!/bin/sh\nprintf '%s' "$GIT_PASSWORD" > "${hookLeak}"\n`, { mode: 0o700 });
    await writeFile(hostileConfig, [
      `[url "${attacker}"]`,
      `\tinsteadOf = ${expected}`,
      "[core]",
      `\thooksPath = ${hookRoot}`,
      ""
    ].join("\n"));

    await hardenedGit(["clone", expected, target], root, {
      GIT_CONFIG_GLOBAL: hostileConfig,
      GIT_PASSWORD: "installation-token-must-not-leak"
    });

    expect(await readFile(join(target, "README.md"), "utf8")).toBe("expected content\n");
    await expect(readFile(hookLeak, "utf8")).rejects.toThrow();
  });
});

describe("resolveJobWorkspace", () => {
  it("resolves AI Team-created GitHub jobs from the repository registry", async () => {
    const store = new InMemoryJobStore();
    await store.upsertGitHubRepository({
      repositoryId: 7,
      installationId: 99,
      fullName: "example-org/example-api",
      private: true,
      defaultBranch: "main",
      cloneUrl: "https://github.com/example-org/example-api.git",
      htmlUrl: "https://github.com/example-org/example-api"
    });
    const workspace: WorkspaceConfig = {
      id: "github:example-org/example-api",
      label: "example-org/example-api",
      path: "https://github.com/example-org/example-api.git"
    };
    const job = await store.createJob(
      {
        workspaceId: workspace.id,
        title: "Smoke review",
        prompt: "Review example-api",
        mode: "review"
      },
      workspace,
      ["reviewer"]
    );
    await store.appendEvent({
      jobId: job.job.id,
      type: "ai_team.job",
      message: "AI Team created a dev-team session",
      payload: { repository: "example-org/example-api" }
    });

    const resolved = await resolveJobWorkspace(store, testConfig(), job.job);

    expect(resolved.id).toBe("github:example-org/example-api");
    expect(resolved.path).toBe("https://github.com/example-org/example-api.git");
    expect(resolved.isolation?.mode).toBe("worktree");
    expect(resolved.source).toEqual({
      type: "github",
      repository: "example-org/example-api",
      cloneUrl: "https://github.com/example-org/example-api.git",
      defaultBranch: "main",
      installationId: 99
    });
  });

  it("fails loudly instead of using a shared workspace when GitHub metadata is missing", async () => {
    const store = new InMemoryJobStore();
    const workspace: WorkspaceConfig = {
      id: "github:example-org/example-api",
      label: "example-org/example-api",
      path: "https://github.com/example-org/example-api.git"
    };
    const job = await store.createJob(
      {
        workspaceId: workspace.id,
        title: "Smoke review",
        prompt: "Review example-api",
        mode: "review"
      },
      workspace,
      ["reviewer"]
    );

    await expect(resolveJobWorkspace(store, testConfig(), job.job)).rejects.toThrow(/GitHub workspace metadata is missing/);
  });

  it("uses a persistent GitHub repo cache and prepares per-job worktrees", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-workspace-"));
    const remote = join(root, "remote");
    await mkdir(remote, { recursive: true });
    await git(["init"], remote);
    await git(["checkout", "-B", "main"], remote);
    await writeFile(join(remote, "README.md"), "hello\n");
    await git(["add", "README.md"], remote);
    await git(["commit", "-m", "Initial"], remote);

    const config = testConfig();
    config.github = { ...config.github, cloneRoot: join(root, "github") };
    const workspace: WorkspaceConfig = {
      id: "github:owner/repo",
      label: "owner/repo",
      path: remote,
      isolation: { mode: "worktree", cleanup: "never", subagents: "shared" },
      source: {
        type: "github",
        repository: "owner/repo",
        cloneUrl: remote,
        defaultBranch: "main",
        installationId: 0
      }
    };
    const store = new InMemoryJobStore();
    const first = await store.createJob({ workspaceId: workspace.id, title: "First", prompt: "Review", mode: "review" }, workspace, ["reviewer"]);
    const second = await store.createJob({ workspaceId: workspace.id, title: "Second", prompt: "Review", mode: "review" }, workspace, ["reviewer"]);

    const preparedFirst = await prepareJobWorkspace(store, config, first.job, workspace);
    const cachePath = join(root, "github", stableWorkspacePathName("owner/repo"), "source");
    await writeFile(join(cachePath, "README.md"), "dirty cache\n");
    await writeFile(join(cachePath, "untracked.tmp"), "stale\n");
    await writeFile(join(remote, "README.md"), "updated\n");
    await git(["add", "README.md"], remote);
    await git(["commit", "-m", "Update"], remote);
    const preparedSecond = await prepareJobWorkspace(store, config, second.job, workspace);

    expect(preparedFirst.workspace.path).not.toBe(preparedSecond.workspace.path);
    expect(await readFile(join(preparedFirst.workspace.path, "README.md"), "utf8")).toBe("hello\n");
    expect(await readFile(join(preparedSecond.workspace.path, "README.md"), "utf8")).toBe("updated\n");
    expect(preparedFirst.workspace.source?.baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(preparedSecond.workspace.source?.baseSha).toBe((await git(["rev-parse", "HEAD"], remote)).stdout.trim());
    expect((await git(["rev-parse", "--is-inside-work-tree"], cachePath)).stdout.trim()).toBe("true");
    expect((await git(["status", "--porcelain"], cachePath)).stdout.trim()).toBe("");
    expect((await git(["rev-parse", "HEAD"], cachePath)).stdout.trim()).toBe((await git(["rev-parse", "origin/main"], cachePath)).stdout.trim());
    const events = await store.listEvents(first.job.id);
    expect(events.at(-1)?.payload.mode).toBe("github-cache");
    expect(events.some((event) => event.type === "workspace.git.synced")).toBe(true);
    await preparedFirst.cleanup("completed");
    await preparedSecond.cleanup("completed");
  });

  it("uses distinct persistent object stores for repository names with the same readable slug", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-cache-identity-"));
    const firstRemote = await gitRemote(root, "first", "first repository\n");
    const secondRemote = await gitRemote(root, "second", "second repository\n");
    const config = testConfig();
    config.github = { ...config.github, cloneRoot: join(root, "github") };
    const store = new InMemoryJobStore();

    const prepare = async (repository: string, remote: string) => {
      const workspace: WorkspaceConfig = {
        id: `github:${repository}`,
        label: repository,
        path: remote,
        isolation: { mode: "worktree", cleanup: "never", subagents: "shared" },
        source: {
          type: "github",
          repository,
          cloneUrl: remote,
          defaultBranch: "main",
          installationId: 0
        }
      };
      const created = await store.createJob(
        { workspaceId: workspace.id, title: repository, prompt: "Review", mode: "review" },
        workspace,
        ["reviewer"]
      );
      const prepared = await prepareJobWorkspace(store, config, created.job, workspace);
      const event = (await store.listEvents(created.job.id)).find((item) => item.type === "workspace.prepared");
      return { prepared, cachePath: String(event?.payload.sourcePath ?? "") };
    };

    const first = await prepare("foo/bar-baz", firstRemote);
    const second = await prepare("foo-bar/baz", secondRemote);

    expect(first.cachePath).not.toBe(second.cachePath);
    expect(first.cachePath).toContain(stableWorkspacePathName("foo/bar-baz"));
    expect(second.cachePath).toContain(stableWorkspacePathName("foo-bar/baz"));
    expect(await readFile(join(first.prepared.workspace.path, "README.md"), "utf8")).toBe("first repository\n");
    expect(await readFile(join(second.prepared.workspace.path, "README.md"), "utf8")).toBe("second repository\n");
  });

  it("preserves explicit local worktree sources while preparing from committed HEAD", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-local-workspace-"));
    const remote = join(root, "remote");
    const source = join(root, "source");
    await mkdir(remote, { recursive: true });
    await git(["init"], remote);
    await git(["checkout", "-B", "main"], remote);
    await writeFile(join(remote, "README.md"), "hello\n");
    await writeFile(join(remote, "staged.txt"), "base\n");
    await writeFile(join(remote, ".gitignore"), "*.ignored\n");
    await git(["add", "README.md", "staged.txt", ".gitignore"], remote);
    await git(["commit", "-m", "Initial"], remote);
    await git(["clone", remote, source], root);

    const config = testConfig();
    const workspace: WorkspaceConfig = {
      id: "gitea-demo",
      label: "Gitea Demo",
      path: source,
      isolation: { mode: "worktree", cleanup: "never", subagents: "shared", root: join(root, "worktrees") }
    };
    const store = new InMemoryJobStore();
    const job = await store.createJob({ workspaceId: workspace.id, title: "Run", prompt: "Review", mode: "review" }, workspace, ["reviewer"]);

    await writeFile(join(source, "staged.txt"), "staged local change\n");
    await git(["add", "staged.txt"], source);
    await writeFile(join(source, "README.md"), "unstaged local change\n");
    await writeFile(join(source, "local.tmp"), "untracked local file\n");
    await writeFile(join(source, "cache.ignored"), "ignored local file\n");
    await writeFile(join(remote, "README.md"), "updated\n");
    await git(["add", "README.md"], remote);
    await git(["commit", "-m", "Update"], remote);
    const sourceHeadBefore = (await git(["rev-parse", "HEAD"], source)).stdout.trim();
    const sourceStatusBefore = (await git(["status", "--porcelain", "--ignored"], source)).stdout;
    const sourceCachedDiffBefore = (await git(["diff", "--cached", "--binary"], source)).stdout;

    const prepared = await prepareJobWorkspace(store, config, job.job, workspace);

    expect(prepared.workspace.path).not.toBe(source);
    expect(await readFile(join(prepared.workspace.path, "README.md"), "utf8")).toBe("hello\n");
    expect((await git(["rev-parse", "HEAD"], source)).stdout.trim()).toBe(sourceHeadBefore);
    expect((await git(["status", "--porcelain", "--ignored"], source)).stdout).toBe(sourceStatusBefore);
    expect((await git(["diff", "--cached", "--binary"], source)).stdout).toBe(sourceCachedDiffBefore);
    expect(await readFile(join(source, "README.md"), "utf8")).toBe("unstaged local change\n");
    expect(await readFile(join(source, "local.tmp"), "utf8")).toBe("untracked local file\n");
    expect(await readFile(join(source, "cache.ignored"), "utf8")).toBe("ignored local file\n");
    const events = await store.listEvents(job.job.id);
    expect(events.some((event) => event.type === "workspace.git.synced")).toBe(false);
    expect(events.some((event) => event.type === "workspace.prepared")).toBe(true);
    await prepared.cleanup("completed");
  });

  it("prepares selected GitHub repositories as child worktrees in a parent workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-multi-workspace-"));
    const apiRemote = await gitRemote(root, "api", "api\n");
    const webRemote = await gitRemote(root, "web", "web\n");
    const store = new InMemoryJobStore();
    await store.upsertGitHubRepository({
      repositoryId: 101,
      installationId: 0,
      fullName: "owner/api",
      private: true,
      defaultBranch: "main",
      cloneUrl: apiRemote,
      htmlUrl: null
    });
    await store.upsertGitHubRepository({
      repositoryId: 102,
      installationId: 0,
      fullName: "owner/web",
      private: true,
      defaultBranch: "main",
      cloneUrl: webRemote,
      htmlUrl: null
    });
    const config = testConfig();
    config.github = { ...config.github, cloneRoot: join(root, "github") };
    const parentWorkspace: WorkspaceConfig = {
      id: "multi:job",
      label: "Multi",
      path: join(root, "multi"),
      isolation: { mode: "shared", cleanup: "always", subagents: "shared" },
      instructionFiles: ["AGENTS.md", "MULTI_REPO_WORKSPACE.md"]
    };
    const job = await store.createJob({ workspaceId: parentWorkspace.id, title: "Multi", prompt: "Update both", mode: "full" }, parentWorkspace, ["orchestrator"]);
    await store.appendEvent({
      jobId: job.job.id,
      type: "job.multi_repo",
      message: "Selected repos",
      payload: {
        workspaces: [
          { workspaceId: "github:owner/api", directoryName: "api" },
          { workspaceId: "github:owner/web", directoryName: "web" }
        ]
      }
    });

    const entries = await resolveMultiRepoWorkspaces(store, config, job.job);
    const apiDirectory = stableWorkspacePathName("owner/api");
    const webDirectory = stableWorkspacePathName("owner/web");
    expect(entries?.map((entry) => entry.directoryName)).toEqual([apiDirectory, webDirectory]);
    const prepared = await prepareMultiRepoWorkspace(store, config, job.job, parentWorkspace, entries ?? []);

    expect(await readFile(join(parentWorkspace.path, "AGENTS.md"), "utf8")).toContain(`${apiDirectory}/`);
    expect(await readFile(join(parentWorkspace.path, apiDirectory, "README.md"), "utf8")).toBe("api\n");
    expect(await readFile(join(parentWorkspace.path, webDirectory, "README.md"), "utf8")).toBe("web\n");
    await writeFile(join(parentWorkspace.path, apiDirectory, "README.md"), "api changed\n");

    const diffs = await collectMultiRepoDiffs(prepared);
    expect(diffs).toHaveLength(1);
    expect(diffs[0].directoryName).toBe(apiDirectory);
    expect(diffs[0].diff).toContain("api changed");
    await prepared.cleanup("completed");
  });
});

describe("collectWorkspacePatch", () => {
  it("captures committed-ahead changes together with staged, unstaged, and untracked changes from the immutable GitHub base", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ai-dev-team-github-base-patch-"));
    await git(["init"], repo);
    await git(["checkout", "-B", "main"], repo);
    await writeFile(join(repo, "committed.txt"), "base\n");
    await writeFile(join(repo, "staged.txt"), "base\n");
    await git(["add", "committed.txt", "staged.txt"], repo);
    await git(["commit", "-m", "Base"], repo);
    const baseSha = (await git(["rev-parse", "HEAD"], repo)).stdout.trim();
    await writeFile(join(repo, "committed.txt"), "committed ahead\n");
    await git(["add", "committed.txt"], repo);
    await git(["commit", "-m", "Ahead"], repo);
    await writeFile(join(repo, "staged.txt"), "staged change\n");
    await git(["add", "staged.txt"], repo);
    await writeFile(join(repo, "staged.txt"), "staged plus unstaged\n");
    await writeFile(join(repo, "untracked.txt"), "untracked change\n");

    const patch = await collectWorkspacePatch({
      id: "github:owner/repo",
      label: "owner/repo",
      path: repo,
      source: {
        type: "github",
        repository: "owner/repo",
        cloneUrl: "https://github.com/owner/repo.git",
        installationId: 1,
        baseSha
      }
    });

    expect(patch?.diff).toContain("committed ahead");
    expect(patch?.diff).toContain("staged plus unstaged");
    expect(patch?.diff).toContain("untracked change");
  });

  it("captures staged, unstaged, and untracked changes without touching the real index", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ai-dev-team-patch-"));
    await git(["init"], repo);
    await git(["checkout", "-B", "main"], repo);
    await writeFile(join(repo, ".gitignore"), "*.ignored\n");
    await writeFile(join(repo, "tracked.txt"), "first base\nsecond base\n");
    await git(["add", ".gitignore", "tracked.txt"], repo);
    await git(["commit", "-m", "Initial"], repo);

    await writeFile(join(repo, "tracked.txt"), "first staged\nsecond base\n");
    await git(["add", "tracked.txt"], repo);
    await writeFile(join(repo, "tracked.txt"), "first staged\nsecond unstaged\n");
    await writeFile(join(repo, "new.txt"), "new untracked file\n");
    await writeFile(join(repo, "cache.ignored"), "ignored build output\n");
    const indexBefore = await readFile(join(repo, ".git", "index"));
    const statusBefore = (await git(["status", "--porcelain", "--ignored"], repo)).stdout;
    const cachedBefore = (await git(["diff", "--cached", "--binary"], repo)).stdout;

    const patch = await collectWorkspacePatch({ id: "demo", label: "Demo", path: repo });

    expect(patch?.diff).toContain("first staged");
    expect(patch?.diff).toContain("second unstaged");
    expect(patch?.diff).toContain("new untracked file");
    expect(patch?.diff).not.toContain("ignored build output");
    expect(await readFile(join(repo, ".git", "index"))).toEqual(indexBefore);
    expect((await git(["status", "--porcelain", "--ignored"], repo)).stdout).toBe(statusBefore);
    expect((await git(["diff", "--cached", "--binary"], repo)).stdout).toBe(cachedBefore);
  });

  it("captures untracked files in a repository without a HEAD commit", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ai-dev-team-unborn-patch-"));
    await git(["init"], repo);
    await writeFile(join(repo, "new.txt"), "first file\n");

    const patch = await collectWorkspacePatch({ id: "demo", label: "Demo", path: repo });

    expect(patch?.diff).toContain("new file mode");
    expect(patch?.diff).toContain("first file");
    expect((await git(["status", "--porcelain"], repo)).stdout).toBe("?? new.txt\n");
  });

  it("reviews nested generated-looking paths whenever Git would publish them", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ai-dev-team-patch-path-policy-"));
    await git(["init"], repo);
    await git(["checkout", "-B", "main"], repo);
    await writeFile(join(repo, "README.md"), "base\n");
    await git(["add", "README.md"], repo);
    await git(["commit", "-m", "Initial"], repo);
    await mkdir(join(repo, "apps", "web", "dist"), { recursive: true });
    await writeFile(join(repo, "apps", "web", "dist", "bundle.js"), "review me\n");

    const patch = await collectWorkspacePatch({ id: "demo", label: "Demo", path: repo });

    expect((await git(["status", "--porcelain"], repo)).stdout).toContain("apps/");
    expect(patch?.diff).toContain("apps/web/dist/bundle.js");
    expect(patch?.diff).toContain("review me");
  });
});

describe("isRetryableGitNetworkError", () => {
  it("recognizes transient git network failures", () => {
    expect(isRetryableGitNetworkError({
      message: "Command failed: git clone",
      stderr: "fatal: unable to access 'https://github.com/example/repo.git/': Failed to connect to github.com port 443 after 135039 ms: Couldn't connect to server"
    })).toBe(true);
  });

  it("does not retry git authentication or repository errors", () => {
    const error = {
      message: "Command failed: git clone",
      stderr: "fatal: could not read Username for 'https://github.com': No such device or address"
    };

    expect(isRetryableGitNetworkError(error)).toBe(false);
    expect(isPermanentGitRemoteError(error)).toBe(true);
  });
});

describe("root repository baselines", () => {
  it("captures a clean baseline and reports a committed-only change", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-root-baseline-"));
    const repo = await gitRemote(root, "service", "before\n");
    const baseline = await captureRootRepoBaselines(root);

    await writeFile(join(repo, "README.md"), "after\n");
    await git(["add", "README.md"], repo);
    await git(["commit", "-m", "Agent change"], repo);

    const changes = await collectRootRepoChanges(root, baseline);

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ name: "service-remote", changeKind: "modified", preexistingChanges: false });
    expect(changes[0].diff).toContain("+after");
    expect((await git(["status", "--porcelain"], repo)).stdout).toBe("");
  });

  it("ignores an unchanged dirty baseline but detects a later edit to the same path", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-root-dirty-"));
    const repo = await gitRemote(root, "service", "before\n");
    await writeFile(join(repo, "README.md"), "already dirty\n");
    const baseline = await captureRootRepoBaselines(root);

    expect(await collectRootRepoChanges(root, baseline)).toEqual([]);

    await writeFile(join(repo, "README.md"), "changed during job\n");
    const changes = await collectRootRepoChanges(root, baseline);

    expect(changes).toHaveLength(1);
    expect(changes[0].preexistingChanges).toBe(true);
    expect(changes[0].diff).toContain("+changed during job");
  });

  it("reports repositories created or removed after the baseline", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-root-presence-"));
    const emptyBaseline = await captureRootRepoBaselines(root);
    const repo = await gitRemote(root, "created", "new repository\n");

    const created = await collectRootRepoChanges(root, emptyBaseline);

    expect(created).toHaveLength(1);
    expect(created[0].changeKind).toBe("created");
    expect(created[0].diff).toContain("+new repository");

    const populatedBaseline = await captureRootRepoBaselines(root);
    await rm(repo, { recursive: true, force: true });
    const removed = await collectRootRepoChanges(root, populatedBaseline);

    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ changeKind: "removed", stat: "Repository removed or moved during the job" });
  });

  it("ignores mutations covered by repository ignore rules", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-dev-team-root-ignored-"));
    const repo = await gitRemote(root, "service", "before\n");
    await writeFile(join(repo, ".gitignore"), "ignored/\n");
    await git(["add", ".gitignore"], repo);
    await git(["commit", "-m", "Ignore runtime files"], repo);
    const baseline = await captureRootRepoBaselines(root);

    await mkdir(join(repo, "ignored"));
    await writeFile(join(repo, "ignored", "runtime.log"), "ignored\n");

    expect(await collectRootRepoChanges(root, baseline)).toEqual([]);
  });
});

async function git(args: string[], cwd: string) {
  return execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "AI Dev Team Test",
      GIT_AUTHOR_EMAIL: "ai-dev-team@example.test",
      GIT_COMMITTER_NAME: "AI Dev Team Test",
      GIT_COMMITTER_EMAIL: "ai-dev-team@example.test"
    },
    maxBuffer: 1024 * 1024
  });
}

async function gitRemote(root: string, name: string, readme: string): Promise<string> {
  const remote = join(root, `${name}-remote`);
  await mkdir(remote, { recursive: true });
  await git(["init"], remote);
  await git(["checkout", "-B", "main"], remote);
  await writeFile(join(remote, "README.md"), readme);
  await git(["add", "README.md"], remote);
  await git(["commit", "-m", "Initial"], remote);
  return remote;
}

function testConfig(): AppConfig {
  return {
    workspaces: [{ id: "homelab", label: "Homelab", path: "/workspaces/homelab" }],
    workspaceIsolation: { mode: "shared", cleanup: "never", subagents: "shared" },
    github: {
      enabled: true,
      commandPrefix: "/ai-dev-team",
      apiBaseUrl: "https://api.github.com",
      publishPullRequests: true,
      requireApprovalForWebhooks: true,
      branchPrefix: "ai-dev-team",
      cloneRoot: "/workspaces/github"
    }
  } as AppConfig;
}
