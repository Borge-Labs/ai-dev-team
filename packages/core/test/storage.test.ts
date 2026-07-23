import { describe, expect, it } from "vitest";
import { InMemoryJobStore } from "../src/storage.js";

describe("InMemoryJobStore", () => {
  it("claims queued jobs oldest-first and returns null when drained", async () => {
    const store = new InMemoryJobStore();
    const workspace = { id: "demo", label: "Demo", path: "/repo/demo" };
    const first = await store.createJob({ workspaceId: "demo", title: "First", prompt: "First" }, workspace, ["planner"]);
    const second = await store.createJob({ workspaceId: "demo", title: "Second", prompt: "Second" }, workspace, ["planner"]);

    expect((await store.claimNextJob())?.job.id).toBe(first.job.id);
    expect((await store.claimNextJob())?.job.id).toBe(second.job.id);
    expect(await store.claimNextJob()).toBeNull();
  });

  it("persists explicit workflow profile requests", async () => {
    const store = new InMemoryJobStore();
    const workspace = { id: "demo", label: "Demo", path: "/repo/demo" };
    const job = await store.createJob({ workspaceId: "demo", title: "Cheap", prompt: "Run cheaply", workflowProfile: "cheap" }, workspace, ["planner"]);

    expect(job.job.workflowProfile).toBe("cheap");
    expect((await store.getJob(job.job.id))?.job.workflowProfile).toBe("cheap");
  });

  it("fails interrupted running jobs on recovery and leaves queued jobs alone", async () => {
    const store = new InMemoryJobStore();
    const workspace = { id: "demo", label: "Demo", path: "/repo/demo" };
    const running = await store.createJob({ workspaceId: "demo", title: "Running", prompt: "Running" }, workspace, ["planner"]);
    const queued = await store.createJob({ workspaceId: "demo", title: "Queued", prompt: "Queued" }, workspace, ["planner"]);

    await store.claimNextJob();
    const recovered = await store.recoverInterruptedRunningJobs({ reason: "runner restarted" });

    expect(recovered).toBe(1);
    expect((await store.getJob(queued.job.id))?.job.status).toBe("queued");
    const failed = await store.getJob(running.job.id);
    expect(failed?.job.status).toBe("failed");
    expect(failed?.job.errorMessage).toBe("runner restarted");
    expect((await store.listRecentEvents(running.job.id)).at(-1)).toMatchObject({
      type: "runner.recovered_interrupted_job",
      message: "Runner marked interrupted job failed on startup"
    });
  });

  it("tracks external action approvals independently from job approvals", async () => {
    const store = new InMemoryJobStore();
    const workspace = { id: "demo", label: "Demo", path: "/repo/demo" };
    const job = await store.createJob({ workspaceId: "demo", title: "Deploy", prompt: "Deploy" }, workspace, ["planner"]);

    const approval = await store.createApproval({
      jobId: job.job.id,
      source: "web",
      action: "deploy",
      requestedBy: "admin",
      metadata: { environment: "prod" }
    });

    expect((await store.getApprovalForAction(job.job.id, "deploy"))?.id).toBe(approval.id);
    await store.resolveActionApprovalById(approval.id, job.job.id, "approved", "admin", "Approved");
    expect((await store.getApprovalForAction(job.job.id, "deploy"))?.status).toBe("approved");
  });

  it("conditionally transitions a job without overwriting a concurrent terminal state", async () => {
    const store = new InMemoryJobStore();
    const workspace = { id: "demo", label: "Demo", path: "/repo/demo" };
    const job = await store.createJob({ workspaceId: "demo", title: "Race", prompt: "Race" }, workspace, ["planner"]);

    expect(await store.transitionJobStatus(job.job.id, "queued", "running")).toBe(true);
    expect(await store.transitionJobStatus(job.job.id, "running", "aborted", { errorMessage: "Stopped" })).toBe(true);
    expect(await store.transitionJobStatus(job.job.id, "running", "completed")).toBe(false);
    expect((await store.getJob(job.job.id))?.job).toMatchObject({ status: "aborted", errorMessage: "Stopped" });
  });

  it("atomically resolves only the exact non-action approval while the job awaits approval", async () => {
    const store = new InMemoryJobStore();
    const workspace = { id: "demo", label: "Demo", path: "/repo/demo" };
    const job = await store.createJob(
      { workspaceId: "demo", title: "Approval", prompt: "Approval", status: "pending_approval" },
      workspace,
      ["planner"]
    );
    const first = await store.createApproval({ jobId: job.job.id, source: "web" });
    const second = await store.createApproval({ jobId: job.job.id, source: "web" });

    const resolved = await store.resolveJobApprovalById(first.id, job.job.id, "approved", "admin", "Approved");

    expect(resolved).toMatchObject({ id: first.id, status: "approved" });
    expect((await store.getJob(job.job.id))?.job.status).toBe("queued");
    expect(await store.getApprovalById(second.id, job.job.id)).toMatchObject({ status: "pending" });
    expect(await store.resolveJobApprovalById(second.id, job.job.id, "approved", "admin", "Replay")).toBeNull();
    expect((await store.getJob(job.job.id))?.job.status).toBe("queued");
  });

  it("atomically checks job state when resolving an action approval", async () => {
    const store = new InMemoryJobStore();
    const workspace = { id: "demo", label: "Demo", path: "/repo/demo" };
    const job = await store.createJob({ workspaceId: "demo", title: "Deploy", prompt: "Deploy" }, workspace, ["planner"]);
    const approval = await store.createApproval({ jobId: job.job.id, source: "web", action: "deploy" });

    await store.transitionJobStatus(job.job.id, "queued", "aborted", { errorMessage: "Stopped" });

    expect(await store.resolveActionApprovalById(approval.id, job.job.id, "approved", "admin", "Too late")).toBeNull();
    expect(await store.getApprovalById(approval.id, job.job.id)).toMatchObject({ status: "pending" });
    expect(await store.resolveActionApprovalById(approval.id, job.job.id, "denied", "admin", "Stopped")).toMatchObject({ status: "denied" });
  });

  it.each(["pending_approval", "queued", "running", "completed", "aborted"] as const)(
    "refuses to reset a %s job for retry",
    async (status) => {
      const store = new InMemoryJobStore();
      const workspace = { id: "demo", label: "Demo", path: "/repo/demo" };
      const job = await store.createJob(
        { workspaceId: "demo", title: "Retry", prompt: "Retry", status },
        workspace,
        ["planner"]
      );

      expect(await store.resetFailedJobForRetry(job.job.id, ["orchestrator"])).toBe(false);
      expect((await store.getJob(job.job.id))?.job.status).toBe(status);
      expect((await store.getJob(job.job.id))?.steps.map((step) => step.role)).toEqual(["planner"]);
    }
  );

  it("atomically retries a failed job once and invalidates stale action approvals", async () => {
    const store = new InMemoryJobStore();
    const workspace = { id: "demo", label: "Demo", path: "/repo/demo" };
    const job = await store.createJob({ workspaceId: "demo", title: "Retry", prompt: "Retry" }, workspace, ["planner"]);
    const approval = await store.createApproval({ jobId: job.job.id, source: "web", action: "deploy" });
    await store.resolveActionApprovalById(approval.id, job.job.id, "approved", "admin", "Approved");
    await store.transitionJobStatus(job.job.id, "queued", "failed", { errorMessage: "Build failed" });

    const results = await Promise.all([
      store.resetFailedJobForRetry(job.job.id, ["orchestrator", "reviewer"]),
      store.resetFailedJobForRetry(job.job.id, ["orchestrator", "reviewer"])
    ]);

    expect(results.sort()).toEqual([false, true]);
    expect((await store.getJob(job.job.id))?.job).toMatchObject({ status: "queued", errorMessage: null });
    expect((await store.getJob(job.job.id))?.steps.map((step) => step.role)).toEqual(["orchestrator", "reviewer"]);
    expect(await store.getApprovalById(approval.id, job.job.id)).toMatchObject({
      status: "denied",
      decidedBy: "system:retry",
      reason: "Invalidated by failed-job retry"
    });
  });

  it("lists GitHub repositories alphabetically", async () => {
    const store = new InMemoryJobStore();
    await store.upsertGitHubRepository({
      repositoryId: 2,
      installationId: 7,
      fullName: "borge-labs/zeta",
      private: true,
      defaultBranch: "main",
      cloneUrl: "https://github.com/borge-labs/zeta.git",
      htmlUrl: "https://github.com/borge-labs/zeta"
    });
    await store.upsertGitHubRepository({
      repositoryId: 1,
      installationId: 7,
      fullName: "borge-labs/alpha",
      private: true,
      defaultBranch: "main",
      cloneUrl: "https://github.com/borge-labs/alpha.git",
      htmlUrl: "https://github.com/borge-labs/alpha"
    });

    expect((await store.listGitHubRepositories()).map((repo) => repo.fullName)).toEqual(["borge-labs/alpha", "borge-labs/zeta"]);
  });

  it("saves and overwrites per-repo memory", async () => {
    const store = new InMemoryJobStore();
    expect(await store.getRepoMemory({ repoId: "borge-labs/ai-dev-team" })).toBeNull();

    await store.saveRepoMemory({
      repoId: "borge-labs/ai-dev-team",
      learnings: "- OK - build with pnpm; tests via vitest"
    });
    const first = await store.getRepoMemory({ repoId: "borge-labs/ai-dev-team" });
    expect(first?.learnings).toBe("- OK - build with pnpm; tests via vitest");

    await store.saveRepoMemory({
      repoId: "borge-labs/ai-dev-team",
      learnings: "- OK - build with pnpm; tests via vitest\n- verify: lint clean"
    });
    const second = await store.getRepoMemory({ repoId: "borge-labs/ai-dev-team" });
    expect(second?.learnings).toContain("verify: lint clean");

    expect(await store.getRepoMemory({ repoId: "borge-labs/other" })).toBeNull();
  });
});
