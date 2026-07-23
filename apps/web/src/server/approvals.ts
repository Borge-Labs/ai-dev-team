import type { Approval, ApprovalStatus, JobStore } from "@borge-labs/ai-dev-team-core";

type ApprovalDecision = Exclude<ApprovalStatus, "pending">;

export class ApprovalDecisionError extends Error {
  constructor(readonly status: 404 | 409, readonly code: "job_not_found" | "approval_not_pending", message: string) {
    super(message);
  }
}

export async function decidePendingApproval(
  store: JobStore,
  input: {
    jobId: string;
    approvalId: string;
    decision: ApprovalDecision;
    actor: string | null;
    reason: string;
  }
): Promise<Approval> {
  const job = await store.getJob(input.jobId);
  if (!job) {
    throw new ApprovalDecisionError(404, "job_not_found", "Job not found");
  }
  const requested = await store.getApprovalById(input.approvalId, input.jobId);
  if (!requested || requested.status !== "pending") {
    throw new ApprovalDecisionError(409, "approval_not_pending", "The requested approval is not pending");
  }

  const approval = requested.action
    ? await store.resolveActionApprovalById(
      input.approvalId,
      input.jobId,
      input.decision,
      input.actor,
      input.reason
    )
    : await store.resolveJobApprovalById(
      input.approvalId,
      input.jobId,
      input.decision,
      input.actor,
      input.reason
    );
  if (!approval) {
    const current = await store.getJob(input.jobId);
    throw new ApprovalDecisionError(
      409,
      "approval_not_pending",
      requested.action
        ? input.decision === "approved" && (current?.job.status === "aborted" || current?.job.status === "failed")
          ? `The requested action cannot be approved while the job is ${current.job.status}`
          : "The requested approval was already resolved"
        : `The requested approval cannot be resolved while the job is ${job.job.status}`
    );
  }

  if (approval.action) {
    await store.appendEvent({
      jobId: input.jobId,
      type: input.decision === "approved" ? "external_action.approved" : "external_action.denied",
      message: input.reason,
      payload: { actor: input.actor, action: approval.action, approvalId: approval.id }
    });
    return approval;
  }

  if (input.decision === "approved") {
    await store.appendEvent({
      jobId: input.jobId,
      type: "job.approved",
      message: input.reason,
      payload: { actor: input.actor, approvalId: approval.id }
    });
  } else {
    await store.appendEvent({
      jobId: input.jobId,
      type: "job.denied",
      message: input.reason,
      payload: { actor: input.actor, approvalId: approval.id }
    });
  }
  return approval;
}
