import type { CodingEngine, EngineEvent, EngineRunInput, EngineRunResult } from "@borge-labs/ai-dev-team-core";

const ROLE_OUTPUTS: Record<string, string> = {
  planner: "Plan drafted. Inspect the relevant files, make a small change, then run targeted verification.",
  orchestrator: "Mock orchestrator completed without editing files. Switch AI_DEV_TEAM_ENGINE=pi for real repository changes.",
  "local-worker": "Mock local worker completed its delegated subtask.",
  reviewer: "Review completed. No mock diff issues were found.\n\nAI_DEV_TEAM_REVIEW_STATUS: clean",
  tester: "Test pass simulated. No commands were run by the mock engine."
};

export class MockEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    const output = mockOutput(input);
    yield event("engine.start", `${input.role} started`, { model: input.roleConfig.model });
    if (input.abortSignal?.aborted) {
      yield event("engine.aborted", `${input.role} aborted`);
      return {
        summary: `${input.role} aborted`,
        sessionFile: undefined,
        usage: {
          inputTokens: input.prompt.length,
          outputTokens: 0,
          totalCostUsd: 0
        }
      };
    }
    const queued = await input.getQueuedUserMessages?.();
    for (const message of queued ?? []) {
      if (input.abortSignal?.aborted) {
        yield event("engine.aborted", `${input.role} aborted`);
        return {
          summary: `${input.role} aborted`,
          sessionFile: undefined,
          usage: {
            inputTokens: input.prompt.length,
            outputTokens: 0,
            totalCostUsd: 0
          }
        };
      }
      yield event("user.message.delivered", "Queued user message delivered to mock engine", { messageId: message.id });
    }
    if (input.abortSignal?.aborted) {
      yield event("engine.aborted", `${input.role} aborted`);
      return {
        summary: `${input.role} aborted`,
        sessionFile: undefined,
        usage: {
          inputTokens: input.prompt.length,
          outputTokens: 0,
          totalCostUsd: 0
        }
      };
    }
    yield event("message", output);
    yield event("engine.end", `${input.role} completed`);
    return {
      summary: output,
      sessionFile: undefined,
      usage: {
        inputTokens: input.prompt.length,
        outputTokens: output.length,
        totalCostUsd: 0
      }
    };
  }
}

function mockOutput(input: EngineRunInput): string {
  if (input.purpose === "chat") return mockChatOutput(input.prompt);
  if ((input.roleConfig.kind === "planner" || input.role === "planner") && input.purpose?.startsWith("planning-artifact:")) {
    const artifact = input.purpose.slice("planning-artifact:".length);
    if (artifact === "intent-brief") return "Plan drafted: intent, scope, constraints, and non-goals captured for the sample task.";
    if (artifact === "implementation-plan") return "Plan drafted: inspect the relevant files, preserve behavior, then run targeted verification.";
    if (artifact === "acceptance-risk-test-plan") return "Plan drafted: acceptance requires runner-observed install and test commands to pass.";
  }
  return ROLE_OUTPUTS[input.role] ?? (input.roleConfig.kind ? ROLE_OUTPUTS[input.roleConfig.kind] : undefined) ?? "Mock role completed";
}

// Deterministic chat reply. Tests can use ESCALATE_<INTENT>; the starter demo can
// explicitly ask to "run the configured workflow" without exposing a test sentinel.
// Everything else stays a plain chat answer so the team is never launched by accident.
function mockChatOutput(prompt: string): string {
  const intent = /ESCALATE_BUILD/.test(prompt) || /\brun the configured workflow\b/i.test(prompt) ? "build"
    : /ESCALATE_PLAN/.test(prompt) ? "plan"
    : /ESCALATE_REVIEW/.test(prompt) ? "review"
    : /ESCALATE_CLARIFY/.test(prompt) ? "clarify"
    : "chat";
  const reply = intent === "chat"
    ? "Mock chat reply. Switch AI_DEV_TEAM_ENGINE=pi for a real conversation."
    : `Mock chat reply acknowledging the request before escalating to ${intent}.`;
  return `${reply}\n\nAI_DEV_TEAM_INTENT: ${intent}`;
}

function event(type: string, message: string, payload: Record<string, unknown> = {}): EngineEvent {
  return { type, message, payload };
}
