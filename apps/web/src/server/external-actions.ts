import {
  evaluateExternalActionPolicy,
  type Approval,
  type ExternalAction,
  type ExternalActionPolicyConfig,
  type JobStore
} from "@borge-labs/ai-dev-team-core";

export type ExternalActionRequestResult =
  | { status: "allowed"; approval: Approval | null; reason: "approved" | "autonomous" }
  | { status: "pending"; approval: Approval; created: boolean }
  | { status: "denied"; reason: "not_allowed" | "job_inactive" };

export async function requestExternalAction(
  store: JobStore,
  policy: ExternalActionPolicyConfig,
  input: {
    jobId: string;
    action: ExternalAction;
    requestedBy: string;
    metadata: Record<string, unknown>;
  }
): Promise<ExternalActionRequestResult> {
  const job = await store.getJob(input.jobId);
  if (!job || job.job.status === "aborted" || job.job.status === "failed") {
    return { status: "denied", reason: "job_inactive" };
  }
  const existing = await store.getApprovalForAction(input.jobId, input.action);
  const evaluation = evaluateExternalActionPolicy(policy, input.action, existing?.status ?? null);
  if (evaluation.decision === "allow") {
    const reason = evaluation.reason === "approved" ? "approved" : "autonomous";
    return {
      status: "allowed",
      approval: reason === "approved" ? existing : null,
      reason
    };
  }
  if (evaluation.decision === "deny") {
    return { status: "denied", reason: "not_allowed" };
  }
  if (existing?.status === "pending") {
    return { status: "pending", approval: existing, created: false };
  }
  const pending = await store.getOrCreatePendingActionApproval({
    jobId: input.jobId,
    source: "web",
    action: input.action,
    requestedBy: input.requestedBy,
    metadata: input.metadata
  });
  return { status: "pending", approval: pending.approval, created: pending.created };
}
