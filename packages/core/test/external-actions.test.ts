import { describe, expect, it } from "vitest";
import { evaluateExternalActionPolicy, type ExternalActionPolicyConfig } from "../src/index.js";

const policy: ExternalActionPolicyConfig = {
  allowAutonomous: ["push_branch"],
  requireApproval: ["open_pull_request"]
};

describe("evaluateExternalActionPolicy", () => {
  it.each([
    ["push_branch", null, "allow", "autonomous"],
    ["open_pull_request", null, "require_approval", "approval_missing"],
    ["open_pull_request", "pending", "require_approval", "approval_pending"],
    ["open_pull_request", "denied", "require_approval", "approval_denied"],
    ["open_pull_request", "approved", "allow", "approved"],
    ["merge_pull_request", null, "deny", "not_allowed"]
  ] as const)("evaluates %s with approval %s", (action, approval, decision, reason) => {
    expect(evaluateExternalActionPolicy(policy, action, approval)).toEqual({ action, decision, reason });
  });

  it("requires approval when an action is accidentally present in both lists", () => {
    const overlap: ExternalActionPolicyConfig = {
      allowAutonomous: ["push_branch"],
      requireApproval: ["push_branch"]
    };

    expect(evaluateExternalActionPolicy(overlap, "push_branch", null).decision).toBe("require_approval");
    expect(evaluateExternalActionPolicy(overlap, "push_branch", "approved").decision).toBe("allow");
  });
});
