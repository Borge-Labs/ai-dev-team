import { InMemoryJobStore, type JobStatus, type WorkspaceConfig } from "@borge-labs/ai-dev-team-core";
import { describe, expect, it } from "vitest";
import { decidePendingApproval } from "./approvals.js";

const workspace: WorkspaceConfig = { id: "demo", label: "Demo", path: "/tmp/demo" };

async function jobStore(status: JobStatus = "pending_approval") {
  const store = new InMemoryJobStore();
  const created = await store.createJob(
    { workspaceId: workspace.id, title: "Demo", prompt: "Demo", status },
    workspace,
    ["planner"]
  );
  return { store, jobId: created.job.id };
}

describe("decidePendingApproval", () => {
  it("queues a job exactly once for its matching pending approval", async () => {
    const { store, jobId } = await jobStore();
    const pending = await store.createApproval({ jobId, source: "web" });

    await decidePendingApproval(store, { jobId, approvalId: pending.id, decision: "approved", actor: "reviewer", reason: "Approved" });

    expect((await store.getJob(jobId))?.job.status).toBe("queued");
    await expect(
      decidePendingApproval(store, { jobId, approvalId: pending.id, decision: "approved", actor: "reviewer", reason: "Replay" })
    ).rejects.toMatchObject({ status: 409, code: "approval_not_pending" });
    expect((await store.getJob(jobId))?.job.status).toBe("queued");
    expect((await store.listEvents(jobId)).filter((event) => event.type === "job.approved")).toHaveLength(1);
  });

  it.each<JobStatus>(["running", "completed"])(
    "does not resolve or requeue a non-action approval while a job is %s",
    async (status) => {
      const { store, jobId } = await jobStore(status);
      const pending = await store.createApproval({ jobId, source: "web" });

      await expect(
        decidePendingApproval(store, { jobId, approvalId: pending.id, decision: "approved", actor: "reviewer", reason: "Late approval" })
      ).rejects.toMatchObject({ status: 409, code: "approval_not_pending" });

      expect((await store.getJob(jobId))?.job.status).toBe(status);
      expect((await store.getPendingApproval(jobId))?.id).toBe(pending.id);
    }
  );

  it("does not abort a completed job when denial is replayed without a pending approval", async () => {
    const { store, jobId } = await jobStore("completed");
    const pending = await store.createApproval({ jobId, source: "web" });

    await expect(
      decidePendingApproval(store, { jobId, approvalId: pending.id, decision: "denied", actor: "reviewer", reason: "Late denial" })
    ).rejects.toMatchObject({ status: 409, code: "approval_not_pending" });

    expect((await store.getJob(jobId))?.job.status).toBe("completed");
  });

  it("resolves a matching external-action approval without rewriting job status", async () => {
    const { store, jobId } = await jobStore("running");
    const pending = await store.createApproval({ jobId, source: "web", action: "deploy" });

    const resolved = await decidePendingApproval(store, {
      jobId,
      approvalId: pending.id,
      decision: "approved",
      actor: "reviewer",
      reason: "Approve deployment"
    });

    expect(resolved).toMatchObject({ id: pending.id, action: "deploy", status: "approved" });
    expect((await store.getJob(jobId))?.job.status).toBe("running");
    expect((await store.listEvents(jobId)).at(-1)).toMatchObject({ type: "external_action.approved" });
  });

  it.each<JobStatus>(["aborted", "failed"])(
    "does not approve an action while its job is %s",
    async (status) => {
      const { store, jobId } = await jobStore(status);
      const pending = await store.createApproval({ jobId, source: "web", action: "deploy" });

      await expect(decidePendingApproval(store, {
        jobId,
        approvalId: pending.id,
        decision: "approved",
        actor: "reviewer",
        reason: "Too late"
      })).rejects.toMatchObject({ status: 409, code: "approval_not_pending" });

      expect(await store.getApprovalById(pending.id, jobId)).toMatchObject({ status: "pending" });
      expect((await store.getJob(jobId))?.job.status).toBe(status);
    }
  );

  it("allows denying an action after abort so a stale request can be closed", async () => {
    const { store, jobId } = await jobStore("aborted");
    const pending = await store.createApproval({ jobId, source: "web", action: "deploy" });

    await expect(decidePendingApproval(store, {
      jobId,
      approvalId: pending.id,
      decision: "denied",
      actor: "reviewer",
      reason: "Job stopped"
    })).resolves.toMatchObject({ id: pending.id, status: "denied", action: "deploy" });
  });

  it("keeps post-completion action approvals available", async () => {
    const { store, jobId } = await jobStore("completed");
    const pending = await store.createApproval({ jobId, source: "web", action: "deploy" });

    await expect(decidePendingApproval(store, {
      jobId,
      approvalId: pending.id,
      decision: "approved",
      actor: "reviewer",
      reason: "Approved release"
    })).resolves.toMatchObject({ id: pending.id, status: "approved", action: "deploy" });
    expect((await store.getJob(jobId))?.job.status).toBe("completed");
  });

  it("cannot approve an action when abort wins the decision race", async () => {
    const { store, jobId } = await jobStore("running");
    const pending = await store.createApproval({ jobId, source: "web", action: "deploy" });

    const [aborted, approval] = await Promise.all([
      store.transitionJobStatus(jobId, "running", "aborted", { errorMessage: "Stopped" }),
      decidePendingApproval(store, {
        jobId,
        approvalId: pending.id,
        decision: "approved",
        actor: "reviewer",
        reason: "Too late"
      }).catch((error) => error)
    ]);

    expect(aborted).toBe(true);
    expect(approval).toMatchObject({ status: 409, code: "approval_not_pending" });
    expect(await store.getApprovalById(pending.id, jobId)).toMatchObject({ status: "pending" });
  });

  it("binds each decision to the exact approval when job and action approvals are both pending", async () => {
    const { store, jobId } = await jobStore();
    const jobApproval = await store.createApproval({ jobId, source: "web" });
    const actionApproval = await store.createApproval({ jobId, source: "web", action: "deploy" });

    const resolvedJob = await decidePendingApproval(store, {
      jobId,
      approvalId: jobApproval.id,
      decision: "approved",
      actor: "reviewer",
      reason: "Start the job"
    });

    expect(resolvedJob).toMatchObject({ id: jobApproval.id, action: null, status: "approved" });
    expect(await store.getApprovalById(actionApproval.id, jobId)).toMatchObject({ status: "pending", action: "deploy" });
    expect((await store.getJob(jobId))?.job.status).toBe("queued");

    const resolvedAction = await decidePendingApproval(store, {
      jobId,
      approvalId: actionApproval.id,
      decision: "denied",
      actor: "reviewer",
      reason: "Do not deploy"
    });
    expect(resolvedAction).toMatchObject({ id: actionApproval.id, action: "deploy", status: "denied" });
    expect((await store.getJob(jobId))?.job.status).toBe("queued");
  });

  it("resolves a replayed concurrent decision exactly once", async () => {
    const { store, jobId } = await jobStore();
    const pending = await store.createApproval({ jobId, source: "web" });
    const decision = () => decidePendingApproval(store, {
      jobId,
      approvalId: pending.id,
      decision: "approved" as const,
      actor: "reviewer",
      reason: "Approved"
    });

    const results = await Promise.allSettled([decision(), decision()]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await store.getJob(jobId))?.job.status).toBe("queued");
    expect((await store.listEvents(jobId)).filter((event) => event.type === "job.approved")).toHaveLength(1);
  });

  it("cannot resurrect a job when abort wins the approval race", async () => {
    const { store, jobId } = await jobStore();
    const pending = await store.createApproval({ jobId, source: "web" });

    const [aborted, approval] = await Promise.all([
      store.transitionJobStatus(jobId, "pending_approval", "aborted", { errorMessage: "Stopped" }),
      decidePendingApproval(store, {
        jobId,
        approvalId: pending.id,
        decision: "approved",
        actor: "reviewer",
        reason: "Too late"
      }).catch((error) => error)
    ]);

    expect(aborted).toBe(true);
    expect(approval).toMatchObject({ status: 409, code: "approval_not_pending" });
    expect((await store.getJob(jobId))?.job.status).toBe("aborted");
    expect(await store.getApprovalById(pending.id, jobId)).toMatchObject({ status: "pending" });
  });
});
