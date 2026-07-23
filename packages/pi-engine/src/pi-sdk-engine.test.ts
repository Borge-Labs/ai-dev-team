import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineEvent, RoleConfig } from "@borge-labs/ai-dev-team-core";
import { accumulateEngineUsage, PiSdkEngine, canDowngradeBlockedToolPolicy, customProviderConfigForRole, modelWithRolePricingOverrides, normalizePiEvent, piResourceLoadingOptions, piSettingsOverridesFromEnv, providerErrorFromMessageEndEvent, toolPolicyDecisionForPiToolCall } from "./pi-sdk-engine.js";

afterEach(() => {
  vi.doUnmock("@earendil-works/pi-ai");
  vi.doUnmock("@earendil-works/pi-coding-agent");
  vi.restoreAllMocks();
});

describe("accumulateEngineUsage", () => {
  it("sums per-message usage across a run", () => {
    let usage = accumulateEngineUsage(undefined, { inputTokens: 100, outputTokens: 20, totalCostUsd: 0.003 });
    usage = accumulateEngineUsage(usage, { inputTokens: 250, outputTokens: 40, totalCostUsd: 0.006 });
    usage = accumulateEngineUsage(usage, { inputTokens: 75, outputTokens: 10, totalCostUsd: 0.002 });
    expect(usage?.inputTokens).toBe(425);
    expect(usage?.outputTokens).toBe(70);
    expect(usage?.totalCostUsd).toBeCloseTo(0.011, 10);
  });

  it("treats missing fields as zero without inventing values", () => {
    const usage = accumulateEngineUsage({ inputTokens: 10 }, { outputTokens: 5 });
    expect(usage).toEqual({ inputTokens: 10, outputTokens: 5, totalCostUsd: undefined });
  });
});

describe("piResourceLoadingOptions", () => {
  it("keeps ambient Pi resources disabled by default", () => {
    expect(piResourceLoadingOptions(undefined)).toEqual({
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true
    });
  });

  it("allows explicitly configured Pi resource paths", () => {
    expect(piResourceLoadingOptions({
      extensions: ["./pi/extensions"],
      skills: ["./pi/skills"],
      promptTemplates: ["./pi/prompts"],
      themes: ["./pi/themes"]
    })).toEqual({
      noExtensions: false,
      noSkills: false,
      noPromptTemplates: false,
      noThemes: false,
      noContextFiles: true
    });
  });

  it("honors explicit Pi resource suppression flags", () => {
    expect(piResourceLoadingOptions({
      extensions: ["./pi/extensions"],
      noExtensions: true,
      noContextFiles: false
    })).toMatchObject({
      noExtensions: true,
      noContextFiles: false
    });
  });
});

describe("canDowngradeBlockedToolPolicy", () => {
  it("keeps secret, destructive, and release blocks hard even in warn mode", () => {
    const base = {
      action: "block" as const,
      reason: "blocked",
      toolName: "bash",
      command: "example"
    };

    expect(canDowngradeBlockedToolPolicy({ ...base, category: "secret_touching" })).toBe(false);
    expect(canDowngradeBlockedToolPolicy({ ...base, category: "destructive" })).toBe(false);
    expect(canDowngradeBlockedToolPolicy({ ...base, category: "release" })).toBe(false);
    expect(canDowngradeBlockedToolPolicy({ ...base, category: "dependency_change" })).toBe(true);
  });
});

describe("piSettingsOverridesFromEnv", () => {
  it("does not override Pi settings when no retry environment is configured", () => {
    expect(piSettingsOverridesFromEnv({})).toBeNull();
  });

  it("maps AI Dev Team retry environment into Pi settings", () => {
    expect(piSettingsOverridesFromEnv({
      AI_DEV_TEAM_PI_PROVIDER_TIMEOUT_MS: "180000",
      AI_DEV_TEAM_PI_PROVIDER_MAX_RETRIES: "0",
      AI_DEV_TEAM_PI_PROVIDER_MAX_RETRY_DELAY_MS: "10000",
      AI_DEV_TEAM_PI_AUTO_RETRIES: "1",
      AI_DEV_TEAM_PI_AUTO_RETRY_BASE_DELAY_MS: "2000"
    })).toEqual({
      retry: {
        maxRetries: 1,
        baseDelayMs: 2000,
        provider: {
          timeoutMs: 180000,
          maxRetries: 0,
          maxRetryDelayMs: 10000
        }
      }
    });
  });

  it("rejects invalid retry environment values", () => {
    expect(() => piSettingsOverridesFromEnv({
      AI_DEV_TEAM_PI_AUTO_RETRIES: "0"
    })).toThrow("AI_DEV_TEAM_PI_AUTO_RETRIES must be an integer greater than or equal to 1.");

    expect(() => piSettingsOverridesFromEnv({
      AI_DEV_TEAM_PI_PROVIDER_MAX_RETRIES: "-1"
    })).toThrow("AI_DEV_TEAM_PI_PROVIDER_MAX_RETRIES must be an integer greater than or equal to 0.");
  });
});

describe("customProviderConfigForRole", () => {
  it("registers baseUrl roles as OpenAI-compatible custom providers", () => {
    const role: RoleConfig = {
      id: "local-worker",
      kind: "worker",
      provider: "local",
      model: "local-ai",
      baseUrl: "http://local-ai/v1",
      apiKeyEnv: "LOCAL_AI_API_KEY",
      tools: ["read"],
      thinkingLevel: "medium",
      systemPromptPath: "local-worker.md",
      systemPrompt: "You are a local worker."
    };

    const config = customProviderConfigForRole(role);

    expect(config).toMatchObject({
      baseUrl: "http://local-ai/v1",
      apiKey: "LOCAL_AI_API_KEY",
      api: "openai-completions"
    });
    expect(config?.models).toEqual([
      expect.objectContaining({
        id: "local-ai",
        api: "openai-completions",
        reasoning: false,
        compat: expect.objectContaining({ supportsReasoningEffort: false }),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      })
    ]);
  });

  it("registers custom DeepSeek V4 endpoints with max-effort thinking support", () => {
    const role: RoleConfig = {
      id: "deepseek-pro",
      kind: "orchestrator",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      baseUrl: "https://api.deepseek.com/v1",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      tools: ["read", "bash"],
      thinkingLevel: "max",
      systemPromptPath: "orchestrator.md",
      systemPrompt: "Build."
    };

    const config = customProviderConfigForRole(role);

    expect(config?.models).toEqual([
      expect.objectContaining({
        id: "deepseek-v4-pro",
        reasoning: true,
        thinkingLevelMap: {
          minimal: null,
          low: null,
          medium: "high",
          high: "high",
          xhigh: "max"
        },
        contextWindow: 1_000_000,
        maxTokens: 384000,
        compat: expect.objectContaining({
          supportsReasoningEffort: true,
          thinkingFormat: "deepseek"
        })
      })
    ]);
  });

  it("registers OpenRouter GLM custom providers with reasoning and pay-as-you-go pricing", () => {
    const role: RoleConfig = {
      id: "orchestrator-glm",
      kind: "orchestrator",
      provider: "openrouter",
      model: "z-ai/glm-5.2",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKeyEnv: "OPENROUTER_API_KEY",
      tools: ["read", "bash"],
      thinkingLevel: "xhigh",
      systemPromptPath: "orchestrator.md",
      systemPrompt: "Build."
    };

    const config = customProviderConfigForRole(role);

    expect(config?.models).toEqual([
      expect.objectContaining({
        id: "z-ai/glm-5.2",
        reasoning: true,
        thinkingLevelMap: {
          minimal: null,
          low: null,
          medium: "high",
          high: "high",
          xhigh: "xhigh"
        },
        cost: { input: 1.4, output: 4.4, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 65536,
        compat: expect.objectContaining({
          supportsReasoningEffort: true
        })
      })
    ]);
  });

  it("leaves built-in provider roles alone when they have no baseUrl", () => {
    const role: RoleConfig = {
      id: "reviewer-deepseek",
      kind: "reviewer",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      systemPromptPath: "reviewer.md",
      systemPrompt: "Review."
    };

    expect(customProviderConfigForRole(role)).toBeNull();
  });
});

describe("modelWithRolePricingOverrides", () => {
  it("updates stale Xiaomi MiMo Pro pay-as-you-go pricing from Pi's bundled registry", () => {
    const role: RoleConfig = {
      id: "orchestrator-mimo",
      kind: "orchestrator",
      provider: "xiaomi",
      model: "mimo-v2.5-pro",
      apiKeyEnv: "XIAOMI_API_KEY",
      systemPromptPath: "orchestrator.md",
      systemPrompt: "Build."
    };
    const bundledModel = {
      provider: "xiaomi",
      id: "mimo-v2.5-pro",
      cost: { input: 1, output: 3, cacheRead: 0.2, cacheWrite: 0 },
      contextWindow: 1048576
    };

    const updated = modelWithRolePricingOverrides(role, bundledModel);

    expect(updated).not.toBe(bundledModel);
    expect(updated.cost).toEqual({ input: 0.435, output: 0.87, cacheRead: 0.0036, cacheWrite: 0 });
    expect(updated.contextWindow).toBe(1048576);
  });

  it("adds OpenRouter GLM pricing when Pi's registry has zero-cost metadata", () => {
    const role: RoleConfig = {
      id: "orchestrator-glm",
      kind: "orchestrator",
      provider: "openrouter",
      model: "z-ai/glm-5.2",
      apiKeyEnv: "OPENROUTER_API_KEY",
      systemPromptPath: "orchestrator.md",
      systemPrompt: "Build."
    };
    const bundledModel = {
      provider: "openrouter",
      id: "z-ai/glm-5.2",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_048_576
    };

    const updated = modelWithRolePricingOverrides(role, bundledModel);

    expect(updated).not.toBe(bundledModel);
    expect(updated.cost).toEqual({ input: 1.4, output: 4.4, cacheRead: 0, cacheWrite: 0 });
    expect(updated.contextWindow).toBe(1_048_576);
  });

  it("leaves unrelated providers and token-plan Xiaomi providers unchanged", () => {
    const baseModel = {
      provider: "deepseek",
      id: "deepseek-v4-pro",
      cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 }
    };
    const deepseekRole: RoleConfig = {
      id: "orchestrator-deepseek",
      kind: "orchestrator",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      systemPromptPath: "orchestrator.md",
      systemPrompt: "Build."
    };
    const tokenPlanRole: RoleConfig = {
      id: "orchestrator-mimo",
      kind: "orchestrator",
      provider: "xiaomi-token-plan-ams",
      model: "mimo-v2.5-pro",
      systemPromptPath: "orchestrator.md",
      systemPrompt: "Build."
    };

    expect(modelWithRolePricingOverrides(deepseekRole, baseModel)).toBe(baseModel);
    expect(modelWithRolePricingOverrides(tokenPlanRole, baseModel)).toBe(baseModel);
  });
});

describe("toolPolicyDecisionForPiToolCall", () => {
  it("blocks secret-looking file reads before Pi executes the tool", () => {
    expect(toolPolicyDecisionForPiToolCall("read", { path: ".env" })).toMatchObject({
      action: "block",
      category: "secret_touching"
    });
  });

  it("blocks environment dumps before Pi executes bash", () => {
    expect(toolPolicyDecisionForPiToolCall("bash", { command: "env" })).toMatchObject({
      action: "block",
      category: "secret_touching"
    });
  });

  it("allows source-code searches for secret-related identifiers", () => {
    const command = [
      "cd /workspaces/repo",
      "&& grep -rn \"env_true\\|env_configured_secret\\|env_list\\|env_not_false\\|UNCONFIGURED_SECRET\" src/*.py",
      "| grep -v \"api_runtime_config.py\" | head -10"
    ].join(" ");

    expect(toolPolicyDecisionForPiToolCall("bash", { command })).toMatchObject({
      action: "allow"
    });
  });

  it("allows safe filename discovery", () => {
    expect(toolPolicyDecisionForPiToolCall("find", { path: ".", pattern: ".env*" })).toMatchObject({
      action: "allow"
    });
  });

  it("blocks shell expansion of secret-looking env vars", () => {
    expect(toolPolicyDecisionForPiToolCall("bash", { command: "echo $OPENAI_API_KEY" })).toMatchObject({
      action: "block",
      category: "secret_touching"
    });
  });

  it("blocks credential-helper token extraction before Pi executes bash", () => {
    expect(toolPolicyDecisionForPiToolCall("bash", {
      command: "python3 - <<'PY'\ncred = subprocess.run(['git', 'credential', 'fill'], stdout=subprocess.PIPE)\nfields = dict(line.split('=', 1) for line in cred.stdout.decode().splitlines() if '=' in line)\ntoken = fields['password']\nPY"
    })).toMatchObject({
      action: "block",
      category: "secret_touching"
    });
  });

  it("blocks manual git push publishing before Pi executes bash", () => {
    expect(toolPolicyDecisionForPiToolCall("bash", {
      command: "git push origin dogfood/ai-dev-team-redesign"
    })).toMatchObject({
      action: "block",
      category: "release"
    });
  });

  it("blocks manual GitHub CLI publishing before Pi executes bash", () => {
    expect(toolPolicyDecisionForPiToolCall("bash", {
      command: "gh pr create --title 'Dogfood redesign' --body 'AI Dev Team'"
    })).toMatchObject({
      action: "block",
      category: "release"
    });
  });

  it("allows reading deployment documentation", () => {
    expect(toolPolicyDecisionForPiToolCall("read", { path: "docs/deployment.md" })).toMatchObject({
      action: "allow"
    });
  });

  it("allows workspace writes even when file content contains destructive-looking text", () => {
    expect(toolPolicyDecisionForPiToolCall("write", {
      path: "src/schema.sql",
      content: "create table audit_log (id text primary key);\n-- rollback: drop table audit_log;\n"
    })).toMatchObject({
      action: "allow",
      category: "workspace_write"
    });
  });
});

describe("normalizePiEvent", () => {
  it("keeps displayable text and thinking deltas", () => {
    expect(normalizePiEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "hello" }
    })).toEqual([{ type: "message.delta", message: "hello", payload: { piType: "message_update" } }]);

    expect(normalizePiEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "thinking" }
    })).toEqual([{ type: "thinking.delta", message: "thinking", payload: { piType: "message_update" } }]);
  });

  it("drops noisy non-display message updates instead of storing full Pi snapshots", () => {
    expect(normalizePiEvent({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_delta",
        delta: "partial tool args",
        partial: {
          content: [{ type: "toolCall", arguments: { command: "npm test" } }]
        }
      },
      message: {
        content: ["large partial assistant state"]
      }
    })).toEqual([]);
  });

  it("drops noisy Pi lifecycle events while keeping semantic tool events", () => {
    expect(normalizePiEvent({ type: "message_start" })).toEqual([]);
    expect(normalizePiEvent({ type: "turn_start" })).toEqual([]);
    expect(normalizePiEvent({ type: "turn_end" })).toEqual([]);
    expect(normalizePiEvent({ type: "tool_execution_update", toolName: "bash" })).toEqual([]);

    expect(normalizePiEvent({ type: "tool_execution_start", toolName: "bash" })).toEqual([
      expect.objectContaining({ type: "tool.start", message: "Tool bash started" })
    ]);
    expect(normalizePiEvent({ type: "tool_execution_end", toolName: "bash", isError: false })).toEqual([
      expect.objectContaining({ type: "tool.end", message: "Tool bash completed" })
    ]);
  });

  it("keeps assistant provider errors on message end events", () => {
    const [event] = normalizePiEvent({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "openrouter",
        model: "qwen/qwen3.7-plus",
        stopReason: "error",
        errorMessage: "Request timed out.",
        usage: { input: 0, output: 0 }
      }
    });

    expect(event).toEqual({
      type: "message.end",
      message: "Message completed",
      payload: {
        role: "assistant",
        provider: "openrouter",
        model: "qwen/qwen3.7-plus",
        stopReason: "error",
        errorMessage: "Request timed out.",
        usage: { input: 0, output: 0 }
      }
    });
    expect(providerErrorFromMessageEndEvent(event)).toBe("Provider returned stopReason=error: Request timed out.");
  });
});

describe("PiSdkEngine", () => {
  it("passes max thinking through Pi's supported xhigh session level", async () => {
    const previousApiKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-deepseek-key";
    const model = {
      provider: "deepseek",
      id: "deepseek-v4-pro",
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com",
      maxTokens: 4096
    };
    let listener: ((event: unknown) => void) | null = null;
    const setRuntimeApiKey = vi.fn();
    const createAgentSession = vi.fn(async () => ({
      session: {
        sessionFile: "session.json",
        subscribe(nextListener: (event: unknown) => void) {
          listener = nextListener;
          return () => undefined;
        },
        async prompt() {
          listener?.({ type: "message_delta", delta: "done" });
          listener?.({
            type: "message_end",
            message: {
              role: "assistant",
              provider: "deepseek",
              model: "deepseek-v4-pro",
              stopReason: "stop",
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }
            }
          });
        },
        async abort() {
          return undefined;
        },
        dispose() {
          return undefined;
        }
      }
    }));

    vi.doMock("@earendil-works/pi-ai", () => ({ getModel: () => model }));
    vi.doMock("@earendil-works/pi-coding-agent", () => ({
      AuthStorage: { create: () => ({ setRuntimeApiKey }) },
      ModelRegistry: { create: () => ({ find: () => model, registerProvider: vi.fn() }) },
      SettingsManager: { inMemory: (settings: unknown) => settings },
      DefaultResourceLoader: class {
        async reload() {
          return undefined;
        }
      },
      SessionManager: { create: () => ({}) },
      createAgentSession
    }));

    const engine = new PiSdkEngine();
    try {
      for await (const _event of engine.run({
        job: { id: "job-1" },
        step: { id: "step-1" },
        role: "orchestrator-deepseek",
        roleConfig: {
          id: "orchestrator-deepseek",
          provider: "deepseek",
          model: "deepseek-v4-pro",
          baseUrl: "https://api.deepseek.com/v1",
          apiKeyEnv: "DEEPSEEK_API_KEY",
          thinkingLevel: "max",
          systemPromptPath: "orchestrator.md",
          systemPrompt: "Build."
        },
        workspace: { id: "workspace", label: "Workspace", path: "/tmp/workspace" },
        prompt: "Fix it.",
        context: {}
      } as any)) {
        // Drain the async generator.
      }
    } finally {
      if (previousApiKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previousApiKey;
    }

    expect(setRuntimeApiKey).toHaveBeenCalledWith("deepseek", "test-deepseek-key");
    expect(setRuntimeApiKey).toHaveBeenCalledWith("DEEPSEEK_API_KEY", "test-deepseek-key");
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      thinkingLevel: "xhigh"
    }));
  });

  it("fails the run when Pi reports a provider error", async () => {
    const rawEvents = [{
      type: "message_end",
      message: {
        role: "assistant",
        provider: "openrouter",
        model: "qwen/qwen3.7-plus",
        stopReason: "error",
        errorMessage: "Request timed out.",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { total: 0 }
        }
      }
    }];
    const model = {
      provider: "openrouter",
      id: "qwen/qwen3.7-plus",
      api: "openai-completions",
      baseUrl: "https://openrouter.ai/api/v1",
      maxTokens: 4096
    };

    vi.doMock("@earendil-works/pi-ai", () => ({ getModel: () => model }));
    vi.doMock("@earendil-works/pi-coding-agent", () => ({
      AuthStorage: { create: () => ({ setRuntimeApiKey: vi.fn() }) },
      ModelRegistry: { create: () => ({ find: () => model, registerProvider: vi.fn() }) },
      SettingsManager: { inMemory: (settings: unknown) => settings },
      DefaultResourceLoader: class {
        async reload() {
          return undefined;
        }
      },
      SessionManager: { create: () => ({}) },
      createAgentSession: async () => {
        let listener: ((event: unknown) => void) | null = null;
        return {
          session: {
            sessionFile: "session.json",
            subscribe(nextListener: (event: unknown) => void) {
              listener = nextListener;
              return () => undefined;
            },
            async prompt() {
              for (const event of rawEvents) listener?.(event);
            },
            async abort() {
              return undefined;
            },
            dispose() {
              return undefined;
            }
          }
        };
      }
    }));

    const engine = new PiSdkEngine();
    const events: EngineEvent[] = [];

    await expect(async () => {
      for await (const event of engine.run({
        job: { id: "job-1" },
        step: { id: "step-1" },
        role: "scout",
        roleConfig: {
          id: "scout",
          provider: "openrouter",
          model: "qwen/qwen3.7-plus",
          systemPromptPath: "scout.md",
          systemPrompt: "Scout."
        },
        workspace: { id: "workspace", label: "Workspace", path: "/tmp/workspace" },
        prompt: "Inspect the repo.",
        context: {}
      } as any)) {
        events.push(event);
      }
    }).rejects.toThrow("scout provider error: Provider returned stopReason=error: Request timed out.");

    expect(events.map((event) => event.type)).toContain("message.end");
    expect(events.map((event) => event.type)).toContain("engine.error");
    expect(events.map((event) => event.type)).not.toContain("engine.end");
  });
});
