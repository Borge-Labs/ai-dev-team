import type { ApprovalStatus, ExternalAction, ExternalActionPolicyConfig } from "./types.js";

export type ExternalActionPolicyDecision = "allow" | "require_approval" | "deny";

export interface ExternalActionPolicyEvaluation {
  action: ExternalAction;
  decision: ExternalActionPolicyDecision;
  reason: "approved" | "autonomous" | "approval_missing" | "approval_pending" | "approval_denied" | "not_allowed";
}

/**
 * Evaluate one external action without side effects.
 *
 * Approval-required takes precedence if an action appears in both policy lists,
 * and an action in neither list is denied. This makes malformed or incomplete
 * policy fail closed rather than silently granting authority.
 */
export function evaluateExternalActionPolicy(
  policy: ExternalActionPolicyConfig,
  action: ExternalAction,
  approvalStatus: ApprovalStatus | null = null
): ExternalActionPolicyEvaluation {
  if (policy.requireApproval.includes(action)) {
    if (approvalStatus === "approved") return { action, decision: "allow", reason: "approved" };
    if (approvalStatus === "pending") return { action, decision: "require_approval", reason: "approval_pending" };
    if (approvalStatus === "denied") return { action, decision: "require_approval", reason: "approval_denied" };
    return { action, decision: "require_approval", reason: "approval_missing" };
  }
  if (policy.allowAutonomous.includes(action)) {
    return { action, decision: "allow", reason: "autonomous" };
  }
  return { action, decision: "deny", reason: "not_allowed" };
}
