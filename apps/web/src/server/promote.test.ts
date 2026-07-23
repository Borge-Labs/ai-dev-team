import { describe, expect, it } from "vitest";
import type { JobEvent, JobWithSteps } from "@borge-labs/ai-dev-team-core";
import { continueSessionPrompt, planArtifactText, promotePlanPrompt } from "./promote.js";

describe("plan promotion prompts", () => {
  it("uses substantive plan step summaries instead of generic terminal summaries", () => {
    const job = jobWithSteps([
      {
        role: "orchestrator-deepseek",
        summary:
          "The final navigation implementation plan is to replace the existing header with a stable 3 item nav, add an area selector in the desktop header, move the selector into the mobile drawer, hide dead local navigation when municipality data is unavailable, and add regression tests for iPhone SE width. Modify V3Header.astro, navigation.js, v3.css, and ProductTopNav.jsx in that order."
      },
      {
        role: "local-worker",
        summary:
          "Inventory found V3Header.astro, ProductTopNav.jsx, navigation.js, and v3.css as the relevant files. V3Header currently has seven nav items and ProductTopNav includes Om Example Site in primary navigation, which must move out of primary navigation."
      }
    ]);
    const events = [
      event("pipeline.completed", "Planning completed", {
        mode: "plan",
        summary: "Job finished with status: completed."
      })
    ];

    const artifact = planArtifactText(job, events);
    const prompt = promotePlanPrompt(job, events, "");

    expect(artifact).toContain("The final navigation implementation plan");
    expect(artifact).toContain("Inventory found V3Header.astro");
    expect(artifact).not.toContain("Job finished with status: completed.");
    expect(prompt.indexOf("Final plan/report:")).toBeLessThan(prompt.indexOf("Original planning request"));
    expect(prompt).toContain("Treat the final plan/report as the source of truth");
    expect(prompt).toContain("Do not create or commit generated planning artifact files");
    expect(prompt).toContain("docs/planning-artifacts/**");
    expect(prompt).toContain("Modify V3Header.astro, navigation.js, v3.css, and ProductTopNav.jsx");
  });

  it("marks the build blocked when no substantive plan artifact exists", () => {
    const job = jobWithSteps([]);
    const prompt = promotePlanPrompt(job, [event("pipeline.completed", "Planning completed", { summary: "Job finished with status: completed." })], "");

    expect(prompt).toContain("MISSING_SUBSTANTIVE_PLAN_ARTIFACT");
    expect(prompt).toContain("blocked_plan_artifact_missing");
  });

  it("curates noisy planning transcripts into a bounded build packet", () => {
    const repeatedDetail = "- Keep desktop nav to Hjem, Lokalt, Nasjonalt; move Om to footer; verify mobile drawer behavior.\n".repeat(90);
    const job = jobWithSteps([
      {
        role: "orchestrator-deepseek",
        summary: [
          "Now let me read the files. Now I have enough context.",
          "## Implementation Plan - Summary",
          "Modify V3Header.astro, ProductTopNav.jsx, navigation.js, and v3.css.",
          repeatedDetail,
          "## Acceptance, Risk, and Test Plan",
          "Acceptance: iPhone SE width works, long municipality names do not wrap badly, and no dead Lokalt link appears for missing coverage."
        ].join("\n")
      },
      {
        role: "planner-mimo",
        summary: [
          "Let me verify a few claims.",
          "## Review: Intent Brief",
          "The plan is buildable. Watch the mismatch between coverage_status values and existing route availability."
        ].join("\n")
      },
      {
        role: "local-worker",
        summary: [
          "Now let me search everything.",
          "## Handoff: Navigation/Header Inventory Complete",
          "V3Header.astro is the public header and ProductTopNav.jsx is the authenticated product header."
        ].join("\n")
      }
    ]);

    const artifact = planArtifactText(job, []);
    const prompt = promotePlanPrompt(job, [], "");

    expect(artifact.length).toBeLessThanOrEqual(14000);
    expect(prompt.length).toBeLessThan(18000);
    expect(artifact).toContain("## Implementation Plan - Summary");
    expect(artifact).toContain("## Acceptance, Risk, and Test Plan");
    expect(artifact).toContain("## Review: Intent Brief");
    expect(artifact).not.toContain("Now let me");
    expect(artifact).not.toContain("Let me verify");
  });

  it("builds continuation prompts from compact session context and the next user turn", () => {
    const job = jobWithSteps([
      {
        role: "orchestrator-deepseek",
        summary: "Implemented the upload flow and left reconciliation tests failing because supplier rules still need review."
      }
    ]);
    const prompt = continueSessionPrompt(job, [
      event("user.message", "Can you also check the review inbox?", {}),
      event("pipeline.completed", "Run complete", { summary: "Completed with one failing invariant test." })
    ], "Fix the invariant and rerun the focused tests.");

    expect(prompt).toContain("Continue the AI Dev Team browser session");
    expect(prompt).toContain("Implemented the upload flow");
    expect(prompt).toContain("Can you also check the review inbox?");
    expect(prompt).toContain("Latest user message:");
    expect(prompt).toContain("Fix the invariant and rerun the focused tests.");
    expect(prompt).toContain("Source job: plan-job-1");
  });
});

function jobWithSteps(steps: Array<{ role: string; summary: string }>): JobWithSteps {
  return {
    job: {
      id: "plan-job-1",
      workspaceId: "repo",
      workspacePath: "/repo",
      title: "Original planning title",
      prompt: "Original planning request should be background only.",
      mode: "plan",
      workflowProfile: null,
      status: "completed",
      currentStep: null,
      errorMessage: null,
      createdAt: "2026-06-03T00:00:00.000Z",
      updatedAt: "2026-06-03T00:00:00.000Z"
    },
    steps: steps.map((step, index) => ({
      id: `step-${index}`,
      jobId: "plan-job-1",
      role: step.role,
      status: "completed",
      modelProvider: null,
      modelName: null,
      sessionFile: null,
      summary: step.summary,
      errorMessage: null,
      startedAt: "2026-06-03T00:00:00.000Z",
      completedAt: "2026-06-03T00:00:00.000Z"
    }))
  };
}

function event(type: string, message: string, payload: Record<string, unknown>): JobEvent {
  return {
    id: 1,
    jobId: "plan-job-1",
    stepId: null,
    role: null,
    type,
    message,
    payload,
    createdAt: "2026-06-03T00:00:00.000Z"
  };
}
