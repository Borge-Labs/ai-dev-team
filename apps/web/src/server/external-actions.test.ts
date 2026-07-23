import { describe, expect, it } from "vitest";
import { InMemoryJobStore, type ExternalActionPolicyConfig, type WorkspaceConfig } from "@borge-labs/ai-dev-team-core";
import { requestExternalAction } from "./external-actions.js";

const workspace: WorkspaceConfig = { id: "demo", label: "Demo", path: "/tmp/demo" };
const policy: ExternalActionPolicyConfig = {
  allowAutonomous: ["push_branch"],
  requireApproval: ["open_pull_request"]
};

describe("requestExternalAction", () => {
  it("allows only explicitly autonomous actions without creating an approval", async () => {
    const { store, jobId } = await jobStore();

    await expect(requestExternalAction(store, policy, {
      jobId,
      action: "push_branch",
      requestedBy: "web",
      metadata: {}
    })).resolves.toMatchObject({ status: "allowed", reason: "autonomous", approval: null });
    await expect(store.getApprovalForAction(jobId, "push_branch")).resolves.toBeNull();
  });

  it("creates and reuses an action-specific pending approval", async () => {
    const { store, jobId } = await jobStore();
    const input = { jobId, action: "open_pull_request" as const, requestedBy: "web", metadata: { source: "test" } };

    const first = await requestExternalAction(store, policy, input);
    const second = await requestExternalAction(store, policy, input);

    expect(first).toMatchObject({ status: "pending", created: true });
    expect(second).toMatchObject({ status: "pending", created: false });
    if (first.status !== "pending" || second.status !== "pending") throw new Error("unexpected policy result");
    expect(second.approval.id).toBe(first.approval.id);
  });

  it("creates exactly one pending approval under concurrent requests", async () => {
    const { store, jobId } = await jobStore();
    const input = { jobId, action: "open_pull_request" as const, requestedBy: "web", metadata: {} };

    const results = await Promise.all([
      requestExternalAction(store, policy, input),
      requestExternalAction(store, policy, input)
    ]);

    expect(results).toHaveLength(2);
    expect(results.every((result) => result.status === "pending")).toBe(true);
    const pending = results.filter((result) => result.status === "pending");
    expect(new Set(pending.map((result) => result.approval.id)).size).toBe(1);
    expect(pending.filter((result) => result.created)).toHaveLength(1);
  });

  it("denies an action that is in neither policy list", async () => {
    const { store, jobId } = await jobStore();

    await expect(requestExternalAction(store, policy, {
      jobId,
      action: "deploy",
      requestedBy: "web",
      metadata: {}
    })).resolves.toEqual({ status: "denied", reason: "not_allowed" });
    await expect(store.getApprovalForAction(jobId, "deploy")).resolves.toBeNull();
  });

  it.each(["aborted", "failed"] as const)("denies all action requests for a %s job", async (status) => {
    const { store, jobId } = await jobStore();
    await store.transitionJobStatus(jobId, "queued", status, { errorMessage: status });

    await expect(requestExternalAction(store, policy, {
      jobId,
      action: "push_branch",
      requestedBy: "web",
      metadata: {}
    })).resolves.toEqual({ status: "denied", reason: "job_inactive" });
    await expect(store.getApprovalForAction(jobId, "push_branch")).resolves.toBeNull();
  });

  it("does not reuse an earlier approved action after the job is aborted", async () => {
    const { store, jobId } = await jobStore();
    const approval = await store.createApproval({ jobId, source: "web", action: "open_pull_request" });
    await store.resolveActionApprovalById(approval.id, jobId, "approved", "reviewer", "Approved");
    await store.transitionJobStatus(jobId, "queued", "aborted", { errorMessage: "Stopped" });

    await expect(requestExternalAction(store, policy, {
      jobId,
      action: "open_pull_request",
      requestedBy: "web",
      metadata: {}
    })).resolves.toEqual({ status: "denied", reason: "job_inactive" });
  });

  it("allows an approved action for a completed job", async () => {
    const { store, jobId } = await jobStore();
    const approval = await store.createApproval({ jobId, source: "web", action: "open_pull_request" });
    await store.transitionJobStatus(jobId, "queued", "running");
    await store.transitionJobStatus(jobId, "running", "completed");
    await store.resolveActionApprovalById(approval.id, jobId, "approved", "reviewer", "Approved");

    await expect(requestExternalAction(store, policy, {
      jobId,
      action: "open_pull_request",
      requestedBy: "web",
      metadata: {}
    })).resolves.toMatchObject({ status: "allowed", reason: "approved", approval: { id: approval.id } });
  });
});

async function jobStore() {
  const store = new InMemoryJobStore();
  const job = await store.createJob({ workspaceId: workspace.id, title: "Demo", prompt: "Demo" }, workspace, ["orchestrator"]);
  return { store, jobId: job.job.id };
}
