import { resolve } from "node:path";
import { evaluateToolPolicyInput, type CodingEngine, type DelegationRequest, type EngineEvent, type EngineRunInput, type EngineRunResult, type RoleConfig, type ToolPolicyDecision } from "@borge-labs/ai-dev-team-core";
import { callMcpTool, listMcpTools } from "./mcp-client.js";

type EnvLike = Record<string, string | undefined>;

export type PiSettingsOverrides = {
  retry?: {
    maxRetries?: number;
    baseDelayMs?: number;
    provider?: {
      timeoutMs?: number;
      maxRetries?: number;
      maxRetryDelayMs?: number;
    };
  };
};

type ModelCost = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

const XIAOMI_PAYG_COST_OVERRIDES: Record<string, ModelCost> = {
  "mimo-v2.5-pro": { input: 0.435, output: 0.87, cacheRead: 0.0036, cacheWrite: 0 },
  "mimo-v2-pro": { input: 0.435, output: 0.87, cacheRead: 0.0036, cacheWrite: 0 },
  "mimo-v2.5": { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
  "mimo-v2-omni": { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 }
};

const OPENROUTER_PAYG_COST_OVERRIDES: Record<string, ModelCost> = {
  "z-ai/glm-5.2": { input: 1.4, output: 4.4, cacheRead: 0, cacheWrite: 0 }
};

export class PiSdkEngine implements CodingEngine {
  async *run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void> {
    const pi = await import("@earendil-works/pi-coding-agent") as Record<string, any>;
    const piAi = await import("@earendil-works/pi-ai") as Record<string, any>;

    const authStorage = pi.AuthStorage.create();
    if (input.roleConfig.apiKeyEnv) {
      const key = process.env[input.roleConfig.apiKeyEnv];
      if (key) {
        authStorage.setRuntimeApiKey(input.roleConfig.provider, key);
        const customProviderConfig = customProviderConfigForRole(input.roleConfig);
        const apiKeyId = typeof customProviderConfig?.apiKey === "string" ? customProviderConfig.apiKey : null;
        if (apiKeyId && apiKeyId !== input.roleConfig.provider) {
          authStorage.setRuntimeApiKey(apiKeyId, key);
        }
      }
    }

    const modelRegistry = pi.ModelRegistry.create(authStorage);
    registerRoleProvider(modelRegistry, input.roleConfig);
    const resolvedModel =
      modelRegistry.find(input.roleConfig.provider, input.roleConfig.model) ??
      piAi.getModel(input.roleConfig.provider, input.roleConfig.model);

    if (!resolvedModel) {
      throw new Error(`Pi model not found: ${input.roleConfig.provider}/${input.roleConfig.model}`);
    }
    const model = modelWithRolePricingOverrides(input.roleConfig, resolvedModel);

    const queue: EngineEvent[] = [];
    const customTools = createCustomTools(piAi, input, queue);
    const activeTools = activeToolNames(input.roleConfig.tools, customTools);
    const toolPolicyExtension = createToolPolicyExtension(input, queue);
    const settingsOverrides = piSettingsOverridesFromEnv();
    const settingsManager = settingsOverrides ? pi.SettingsManager.inMemory(settingsOverrides) : undefined;
    const resourceOptions = piResourceLoadingOptions(input.roleConfig.pi);

    const loader = new pi.DefaultResourceLoader({
      cwd: input.workspace.path,
      agentDir: resolve(input.workspace.path, ".ai-dev-team", "pi-agent"),
      settingsManager,
      additionalExtensionPaths: input.roleConfig.pi?.extensions,
      additionalSkillPaths: input.roleConfig.pi?.skills,
      additionalPromptTemplatePaths: input.roleConfig.pi?.promptTemplates,
      additionalThemePaths: input.roleConfig.pi?.themes,
      noExtensions: resourceOptions.noExtensions,
      noSkills: resourceOptions.noSkills,
      noPromptTemplates: resourceOptions.noPromptTemplates,
      noThemes: resourceOptions.noThemes,
      noContextFiles: resourceOptions.noContextFiles,
      extensionFactories: toolPolicyExtension ? [toolPolicyExtension] : undefined,
      appendSystemPrompt: input.roleConfig.pi?.appendSystemPrompt,
      systemPromptOverride: () => input.roleConfig.systemPrompt
    });
    await loader.reload();

    const sessionManager = pi.SessionManager.create(input.workspace.path);
    const { session } = await pi.createAgentSession({
      cwd: input.workspace.path,
      authStorage,
      modelRegistry,
      model,
      thinkingLevel: piThinkingLevel(input.roleConfig.thinkingLevel),
      tools: activeTools,
      customTools,
      resourceLoader: loader,
      sessionManager,
      settingsManager
    });

    let finalText = "";
    let usage: EngineRunResult["usage"] | undefined;
    let providerError: string | null = null;
    const unsubscribe = session.subscribe((rawEvent: unknown) => {
      const events = normalizePiEvent(rawEvent);
      for (const event of events) {
        if (event.type === "message.delta") {
          finalText += event.message;
        }
        const payload = event.payload ?? {};
        if (payload.usage && typeof payload.usage === "object") {
          // Pi reports usage per assistant message (each message is a separately billed API
          // request). The run total is the SUM across messages - overwriting here made every
          // multi-message run report only its final message, undercounting cost ~20x and
          // making budget caps nearly inert.
          usage = accumulateEngineUsage(usage, usageFromPayload(payload.usage as Record<string, unknown>));
        }
        const messageEndError = providerErrorFromMessageEndEvent(event);
        if (messageEndError) providerError = messageEndError;
        else if (isSuccessfulAssistantMessageEnd(event)) providerError = null;
        queue.push(event);
      }
    });

    let abortRequested = Boolean(input.abortSignal?.aborted);
    const abortSession = () => {
      abortRequested = true;
      void session.abort().catch(() => undefined);
    };
    input.abortSignal?.addEventListener("abort", abortSession, { once: true });

    try {
      yield {
        type: "engine.start",
        message: `${input.role} started`,
        payload: {
          provider: input.roleConfig.provider,
          model: input.roleConfig.model,
          retry: settingsOverrides?.retry ?? null
        }
      };
      const promptPromise = session.prompt(input.prompt);
      let promptSettled = false;
      void promptPromise.then(
        () => {
          promptSettled = true;
        },
        () => {
          promptSettled = true;
        }
      );
      while (true) {
        if (abortRequested || input.abortSignal?.aborted) {
          await session.abort().catch(() => undefined);
          break;
        }
        if (!promptSettled && input.getQueuedUserMessages) {
          const messages = await input.getQueuedUserMessages();
          for (const message of messages) {
            await session.prompt(message.message, { streamingBehavior: "steer" });
            yield {
              type: "user.message.delivered",
              message: "Queued user message delivered to active Pi session",
              payload: { messageId: message.id }
            };
          }
        }
        while (queue.length) {
          yield queue.shift() as EngineEvent;
        }
        const settled = await Promise.race([
          promptPromise
            .then(() => true)
            .catch((error: unknown) => {
              if (abortRequested || input.abortSignal?.aborted) return true;
              throw error;
            }),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100))
        ]);
        if (settled) break;
      }
      while (queue.length) {
        yield queue.shift() as EngineEvent;
      }
      if (abortRequested || input.abortSignal?.aborted) {
        yield { type: "engine.aborted", message: `${input.role} aborted` };
        return {
          summary: `${input.role} aborted`,
          sessionFile: session.sessionFile,
          usage
        };
      }
      if (providerError) {
        yield {
          type: "engine.error",
          message: providerError,
          payload: { role: input.role, provider: input.roleConfig.provider, model: input.roleConfig.model }
        };
        throw new Error(`${input.role} provider error: ${providerError}`);
      }
      yield { type: "engine.end", message: `${input.role} completed` };
      return {
        summary: finalText.trim() || `${input.role} completed`,
        sessionFile: session.sessionFile,
        usage
      };
    } finally {
      input.abortSignal?.removeEventListener("abort", abortSession);
      unsubscribe();
      session.dispose();
    }
  }
}

export function piResourceLoadingOptions(piConfig: RoleConfig["pi"]): {
  noExtensions: boolean;
  noSkills: boolean;
  noPromptTemplates: boolean;
  noThemes: boolean;
  noContextFiles: boolean;
} {
  return {
    noExtensions: piConfig?.noExtensions ?? !hasConfiguredPaths(piConfig?.extensions),
    noSkills: piConfig?.noSkills ?? !hasConfiguredPaths(piConfig?.skills),
    noPromptTemplates: piConfig?.noPromptTemplates ?? !hasConfiguredPaths(piConfig?.promptTemplates),
    noThemes: piConfig?.noThemes ?? !hasConfiguredPaths(piConfig?.themes),
    noContextFiles: piConfig?.noContextFiles ?? true
  };
}

function hasConfiguredPaths(paths: string[] | undefined): boolean {
  return Boolean(paths?.some((path) => path.trim()));
}

export function piSettingsOverridesFromEnv(env: EnvLike = process.env): PiSettingsOverrides | null {
  const provider: NonNullable<NonNullable<PiSettingsOverrides["retry"]>["provider"]> = {};
  const retry: NonNullable<PiSettingsOverrides["retry"]> = {};

  const timeoutMs = optionalIntegerEnv(env, "AI_DEV_TEAM_PI_PROVIDER_TIMEOUT_MS", 1);
  const providerMaxRetries = optionalIntegerEnv(env, "AI_DEV_TEAM_PI_PROVIDER_MAX_RETRIES", 0);
  const providerMaxRetryDelayMs = optionalIntegerEnv(env, "AI_DEV_TEAM_PI_PROVIDER_MAX_RETRY_DELAY_MS", 0);
  const autoMaxRetries = optionalIntegerEnv(env, "AI_DEV_TEAM_PI_AUTO_RETRIES", 1);
  const autoBaseDelayMs = optionalIntegerEnv(env, "AI_DEV_TEAM_PI_AUTO_RETRY_BASE_DELAY_MS", 0);

  if (timeoutMs !== undefined) provider.timeoutMs = timeoutMs;
  if (providerMaxRetries !== undefined) provider.maxRetries = providerMaxRetries;
  if (providerMaxRetryDelayMs !== undefined) provider.maxRetryDelayMs = providerMaxRetryDelayMs;
  if (Object.keys(provider).length) retry.provider = provider;
  if (autoMaxRetries !== undefined) retry.maxRetries = autoMaxRetries;
  if (autoBaseDelayMs !== undefined) retry.baseDelayMs = autoBaseDelayMs;

  return Object.keys(retry).length ? { retry } : null;
}

function optionalIntegerEnv(env: EnvLike, key: string, min: number): number | undefined {
  const raw = env[key]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${key} must be an integer greater than or equal to ${min}.`);
  }
  return value;
}

export function customProviderConfigForRole(roleConfig: RoleConfig): Record<string, unknown> | null {
  if (!roleConfig.baseUrl) return null;
  const deepseekV4 = isDeepSeekV4(roleConfig);
  const openRouterGlm52 = isOpenRouterGlm52(roleConfig);
  const reasoningModel = deepseekV4 || openRouterGlm52;
  const cost = costOverrideForRole(roleConfig) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    name: roleConfig.description ?? roleConfig.provider,
    baseUrl: roleConfig.baseUrl,
    apiKey: roleConfig.apiKeyEnv ?? `${roleConfig.provider}-api-key`,
    api: "openai-completions",
    models: [{
      id: roleConfig.model,
      name: roleConfig.model,
      api: "openai-completions",
      reasoning: reasoningModel,
      ...(reasoningModel ? {
        thinkingLevelMap: openRouterGlm52 ? {
          minimal: null,
          low: null,
          medium: "high",
          high: "high",
          xhigh: "xhigh"
        } : {
          minimal: null,
          low: null,
          medium: "high",
          high: "high",
          xhigh: "max"
        }
      } : {}),
      input: ["text"],
      cost,
      contextWindow: deepseekV4 || openRouterGlm52 ? 1_000_000 : 128000,
      maxTokens: deepseekV4 ? 384000 : openRouterGlm52 ? 65536 : 16384,
      compat: {
        supportsDeveloperRole: false,
        supportsReasoningEffort: reasoningModel,
        supportsStore: false,
        maxTokensField: "max_tokens",
        ...(deepseekV4 ? { thinkingFormat: "deepseek" } : {})
      }
    }]
  };
}

function piThinkingLevel(level: RoleConfig["thinkingLevel"]): string {
  return level === "max" ? "xhigh" : level ?? "medium";
}

function isDeepSeekV4(roleConfig: RoleConfig): boolean {
  const model = roleConfig.model.toLowerCase();
  return model.includes("deepseek-v4-");
}

function isOpenRouterGlm52(roleConfig: RoleConfig): boolean {
  return roleConfig.provider.toLowerCase() === "openrouter" && roleConfig.model.toLowerCase() === "z-ai/glm-5.2";
}

export function modelWithRolePricingOverrides(roleConfig: RoleConfig, model: Record<string, any>): Record<string, any> {
  const cost = costOverrideForRole(roleConfig);
  if (!cost) return model;
  return {
    ...model,
    cost: {
      ...(model.cost ?? {}),
      ...cost
    }
  };
}

function costOverrideForRole(roleConfig: RoleConfig): ModelCost | null {
  const provider = roleConfig.provider.toLowerCase();
  const model = roleConfig.model.toLowerCase();
  if (provider === "xiaomi") return XIAOMI_PAYG_COST_OVERRIDES[model] ?? null;
  if (provider === "openrouter") return OPENROUTER_PAYG_COST_OVERRIDES[model] ?? null;
  return null;
}

function registerRoleProvider(modelRegistry: Record<string, any>, roleConfig: RoleConfig): void {
  const providerConfig = customProviderConfigForRole(roleConfig);
  if (!providerConfig) return;
  modelRegistry.registerProvider(roleConfig.provider, providerConfig);
}

export function toolPolicyDecisionForPiToolCall(toolName: string, toolInput: Record<string, unknown>, options: { workspacePath?: string | null } = {}): ToolPolicyDecision | null {
  const normalizedTool = toolName.toLowerCase();
  if ((normalizedTool === "write" || normalizedTool === "edit") && !hasExplicitCommandInput(toolInput)) {
    return {
      action: "allow",
      category: "workspace_write",
      reason: "Tool policy allowed a workspace write tool call",
      toolName,
      command: null
    };
  }
  return evaluateToolPolicyInput({
    eventType: "tool_call",
    message: `Tool ${toolName} requested`,
    toolName,
    command: typeof toolInput.command === "string" ? toolInput.command : null,
    payload: { toolName, ...toolInput },
    workspacePath: options.workspacePath
  });
}

function hasExplicitCommandInput(toolInput: Record<string, unknown>): boolean {
  return ["command", "cmd", "script"].some((key) => typeof toolInput[key] === "string" && toolInput[key].trim());
}

function createToolPolicyExtension(input: EngineRunInput, queue: EngineEvent[]): ((pi: Record<string, any>) => void) | undefined {
  const mode = input.toolPolicy ?? "strict";
  if (mode === "off") return undefined;
  return (pi: Record<string, any>) => {
    pi.on("tool_call", (event: Record<string, unknown>) => {
      const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
      const toolInput = isRecord(event.input) ? event.input : { input: event.input };
      const decision = toolPolicyDecisionForPiToolCall(toolName, toolInput, { workspacePath: input.workspace.path });
      if (!decision || decision.action !== "block") return undefined;

      const effectiveDecision = mode === "warn" && canDowngradeBlockedToolPolicy(decision)
        ? { ...decision, action: "warn" as const, reason: decision.reason.replace("blocked", "warned") }
        : decision;
      queue.push({
        type: effectiveDecision.action === "warn" ? "tool.policy.checked" : "tool.policy.denied",
        message: effectiveDecision.reason,
        payload: {
          ...effectiveDecision,
          command: redactCommand(effectiveDecision.command),
          source: "pi_preflight",
          toolCallId: typeof event.toolCallId === "string" ? event.toolCallId : null
        }
      });

      if (effectiveDecision.action === "warn") return undefined;
      return {
        block: true,
        reason: toolPolicyBlockReason(decision)
      };
    });
  };
}

export function canDowngradeBlockedToolPolicy(decision: ToolPolicyDecision): boolean {
  return decision.action === "block"
    && decision.category !== "secret_touching"
    && decision.category !== "destructive"
    && decision.category !== "release";
}

function toolPolicyBlockReason(decision: ToolPolicyDecision): string {
  if (decision.category === "secret_touching") {
    return "Blocked by AI Dev Team policy before execution: this tool call may expose secrets. Continue without reading secrets; use safe filenames, examples, docs, code structure, or ask the user for approved context.";
  }
  if (decision.category === "destructive") {
    return "Blocked by AI Dev Team policy before execution: destructive commands are not allowed in this workspace.";
  }
  if (decision.category === "release") {
    return "Blocked by AI Dev Team policy before execution: release, deploy, publish, merge, or force-push actions require an external approval path.";
  }
  return decision.reason;
}

function redactCommand(command: string | null): string | null {
  if (!command) return null;
  return command
    .replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY)[A-Z0-9_]*)=([^\s;&|]+)/gi, "$1=<redacted>")
    .slice(0, 500);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function createCustomTools(piAi: Record<string, any>, input: EngineRunInput, queue: EngineEvent[]): any[] | undefined {
  const tools = [
    ...(createDelegationTools(piAi, input, queue) ?? []),
    ...(createMcpTools(piAi, input, queue) ?? [])
  ];
  return tools.length ? tools : undefined;
}

function createDelegationTools(piAi: Record<string, any>, input: EngineRunInput, queue: EngineEvent[]): any[] | undefined {
  if (!input.runDelegation || !input.delegateAgents?.length) return undefined;
  const Type = piAi.Type;
  if (!Type) return undefined;
  const taskSchema = Type.Object({
    agent: Type.String({ description: "Configured delegate agent id to run" }),
    task: Type.String({ description: "Concrete task for the delegate agent" }),
    reason: Type.Optional(Type.String({ description: "Why this delegate is a good fit" }))
  });

  return [{
    name: "delegate",
    label: "Delegate",
    description: [
      "Spawn configured AI Dev Team worker agents with isolated context and return their summaries.",
      "Use tasks for parallel delegation, or agent/task for a single worker."
    ].join(" "),
    promptSnippet: "delegate: spawn one or more configured worker agents and wait for their summaries",
    promptGuidelines: [
      "Use delegate when a cheaper/local worker can investigate, edit, or verify a focused subtask.",
      "Keep each delegate task concrete and independently executable.",
      "Integrate delegate results after the tool returns."
    ],
    parameters: Type.Object({
      agent: Type.Optional(Type.String({ description: "Configured delegate agent id for single-worker mode" })),
      task: Type.Optional(Type.String({ description: "Concrete task for single-worker mode" })),
      reason: Type.Optional(Type.String({ description: "Why this delegate is a good fit" })),
      tasks: Type.Optional(Type.Array(taskSchema, { description: "Parallel delegate tasks" }))
    }),
    executionMode: "parallel",
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const requests = normalizeToolDelegations(params, input);
      if (typeof requests === "string") {
        return { content: [{ type: "text", text: requests }], details: { ok: false } };
      }
      queue.push({
        type: "delegate.tool.requested",
        message: `Delegate tool requested ${requests.length} subagent task(s)`,
        payload: { delegations: requests }
      });
      const results = await Promise.all(requests.map(async (request) => {
        queue.push({
          type: "delegate.tool.started",
          message: `Spawning ${request.agent}`,
          payload: { ...request }
        });
        const result = await input.runDelegation?.(request);
        queue.push({
          type: "delegate.tool.completed",
          message: `${request.agent} completed`,
          payload: { ...request, summary: result?.summary ?? "" }
        });
        return { request, result };
      }));

      return {
        content: [{
          type: "text",
          text: formatDelegationToolResults(results.map((item) => ({
            request: item.request,
            summary: item.result?.summary ?? "Delegate completed without a summary."
          })))
        }],
        details: {
          ok: true,
          results: results.map((item) => ({
            agent: item.request.agent,
            task: item.request.task,
            reason: item.request.reason,
            summary: item.result?.summary ?? null,
            sessionFile: item.result?.sessionFile ?? null
          }))
        }
      };
    }
  }];
}

function createMcpTools(piAi: Record<string, any>, input: EngineRunInput, queue: EngineEvent[]): any[] | undefined {
  if (!input.mcpServers?.length) return undefined;
  const Type = piAi.Type;
  if (!Type) return undefined;
  return [
    {
      name: "mcp_list_servers",
      label: "List MCP Servers",
      description: "List MCP servers configured for this role.",
      promptSnippet: "mcp_list_servers: list external MCP tool servers available to this agent",
      parameters: Type.Object({}),
      executionMode: "parallel",
      async execute() {
        return {
          content: [{
            type: "text",
            text: input.mcpServers?.map(describeMcpServer).join("\n") || "No MCP servers configured."
          }],
          details: { servers: input.mcpServers?.map((server) => ({ id: server.id, transport: server.url ? "http" : "stdio", url: server.url, command: server.command, args: server.args })) ?? [] }
        };
      }
    },
    {
      name: "mcp_list_tools",
      label: "List MCP Tools",
      description: "List tools exposed by one or all configured MCP servers.",
      promptSnippet: "mcp_list_tools: list tools exposed by configured MCP servers",
      promptGuidelines: [
        "Use mcp_list_tools before mcp_call when you do not know the exact MCP tool name or argument schema.",
        "Prefer targeted MCP calls and summarize only relevant evidence."
      ],
      parameters: Type.Object({
        server: Type.Optional(Type.String({ description: "Optional configured MCP server id" }))
      }),
      executionMode: "parallel",
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        const requestedServer = typeof params.server === "string" ? params.server : undefined;
        const servers = requestedServer
          ? input.mcpServers?.filter((server) => server.id === requestedServer) ?? []
          : input.mcpServers ?? [];
        if (!servers.length) {
          return { content: [{ type: "text", text: "No matching MCP servers configured." }], details: { ok: false } };
        }
        const results = await Promise.allSettled(servers.map(async (server) => ({ server: server.id, tools: await listMcpTools(server) })));
        const payload = results.map((result, index) => result.status === "fulfilled"
          ? result.value
          : { server: servers[index]?.id, error: result.reason instanceof Error ? result.reason.message : String(result.reason) });
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          details: { ok: results.every((result) => result.status === "fulfilled"), results: payload }
        };
      }
    },
    {
      name: "mcp_call",
      label: "Call MCP Tool",
      description: "Call a tool exposed by a configured MCP server.",
      promptSnippet: "mcp_call: call a configured MCP server tool with JSON arguments",
      promptGuidelines: [
        "Use mcp_list_servers first if you need to inspect available server ids.",
        "Use mcp_list_tools first if you do not know the exact tool name or argument schema.",
        "Only call configured MCP servers by id.",
        "Pass arguments as a JSON object. If your provider emits stringified JSON tool arguments, put that JSON string in arguments."
      ],
      parameters: Type.Object({
        server: Type.String({ description: "Configured MCP server id" }),
        tool: Type.String({ description: "MCP tool name to call" }),
        arguments: Type.Optional(Type.Any({ description: "JSON object arguments for the MCP tool, or a stringified JSON object" })),
        args: Type.Optional(Type.Any({ description: "Alias for arguments when a model emits args instead" }))
      }),
      executionMode: "serial",
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        const serverId = typeof params.server === "string" ? params.server : "";
        const tool = typeof params.tool === "string" ? params.tool : "";
        const server = input.mcpServers?.find((item) => item.id === serverId);
        if (!server || !tool) {
          return { content: [{ type: "text", text: "Invalid MCP request. Provide configured server and tool names." }], details: { ok: false } };
        }
        queue.push({ type: "mcp.tool.started", message: `${server.id}:${tool}`, payload: { server: server.id, tool } });
        try {
          const result = await callMcpTool(server, tool, mcpArgumentsFromParams(params));
          queue.push({ type: "mcp.tool.completed", message: `${server.id}:${tool}`, payload: { server: server.id, tool, result } });
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            details: { ok: true, server: server.id, tool, result }
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          queue.push({ type: "mcp.tool.failed", message, payload: { server: server.id, tool } });
          return { content: [{ type: "text", text: message }], details: { ok: false, server: server.id, tool } };
        }
      }
    }
  ];
}

function mcpArgumentsFromParams(params: Record<string, unknown>): unknown {
  if (params.arguments !== undefined) return params.arguments;
  if (params.args !== undefined) return params.args;
  const inline = Object.fromEntries(
    Object.entries(params).filter(([key]) => !["server", "tool", "arguments", "args"].includes(key))
  );
  return Object.keys(inline).length ? inline : undefined;
}

function describeMcpServer(server: NonNullable<EngineRunInput["mcpServers"]>[number]): string {
  if (server.url) return `- ${server.id}: http ${server.url}`;
  return `- ${server.id}: ${server.command ?? "(missing command)"} ${server.args.join(" ")}`.trim();
}

function activeToolNames(configuredTools: string[] | undefined, customTools: any[] | undefined): string[] | undefined {
  if (!configuredTools || !customTools?.length) return configuredTools;
  const toolNames = customTools.map((tool) => String(tool.name));
  return [...new Set([...configuredTools, ...toolNames])];
}

function normalizeToolDelegations(params: Record<string, unknown>, input: EngineRunInput): DelegationRequest[] | string {
  const allowed = new Set((input.delegateAgents ?? []).map((agent) => agent.id));
  if (!allowed.size) return "No delegate agents are configured for this orchestrator.";

  const rawTasks = Array.isArray(params.tasks) ? params.tasks : null;
  const requests = rawTasks
    ? rawTasks.map((item) => delegationFromRecord(item))
    : [delegationFromRecord(params)];

  if (requests.some((request) => !request)) {
    return "Invalid delegate request. Provide either { agent, task } or tasks: [{ agent, task }].";
  }

  const normalized = requests as DelegationRequest[];
  const unknown = normalized.find((request) => !allowed.has(request.agent));
  if (unknown) {
    return `Unknown delegate agent "${unknown.agent}". Available agents: ${[...allowed].join(", ")}.`;
  }
  return normalized;
}

function delegationFromRecord(value: unknown): DelegationRequest | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.agent !== "string" || typeof record.task !== "string") return null;
  const agent = record.agent.trim();
  const task = record.task.trim();
  if (!agent || !task) return null;
  return {
    agent,
    task,
    reason: typeof record.reason === "string" ? record.reason.trim() : undefined
  };
}

function formatDelegationToolResults(results: Array<{ request: DelegationRequest; summary: string }>): string {
  return [
    `Delegated ${results.length} subagent task(s).`,
    ...results.map((item) => [
      `## ${item.request.agent}`,
      `Task: ${item.request.task}`,
      item.request.reason ? `Reason: ${item.request.reason}` : "",
      item.summary
    ].filter(Boolean).join("\n"))
  ].join("\n\n");
}

export function normalizePiEvent(rawEvent: unknown): EngineEvent[] {
  const event = rawEvent as Record<string, unknown>;
  const type = String(event.type ?? "event");
  if (type === "message_update") {
    const update = event.assistantMessageEvent as Record<string, unknown> | undefined;
    if (update?.type === "text_delta" && typeof update.delta === "string") {
      return [{ type: "message.delta", message: update.delta, payload: { piType: type } }];
    }
    if (update?.type === "thinking_delta" && typeof update.delta === "string") {
      return [{ type: "thinking.delta", message: update.delta, payload: { piType: type } }];
    }
    return [];
  }
  if (isNoisyPiLifecycleEvent(type)) return [];
  if (type === "tool_execution_start") {
    return [{
      type: "tool.start",
      message: `Tool ${String(event.toolName ?? "unknown")} started`,
      payload: cleanPayload(event)
    }];
  }
  if (type === "tool_execution_end") {
    return [{
      type: "tool.end",
      message: `Tool ${String(event.toolName ?? "unknown")} ${event.isError ? "failed" : "completed"}`,
      payload: cleanPayload(event)
    }];
  }
  if (type === "message_end") {
    const message = event.message as Record<string, unknown> | undefined;
    return [{
      type: "message.end",
      message: "Message completed",
      payload: {
        role: message?.role,
        usage: message?.usage,
        stopReason: message?.stopReason,
        errorMessage: message?.errorMessage,
        provider: message?.provider,
        model: message?.model
      }
    }];
  }
  return [{ type: `pi.${type}`, message: type, payload: cleanPayload(event) }];
}

export function providerErrorFromMessageEndEvent(event: EngineEvent): string | null {
  if (event.type !== "message.end") return null;
  const payload = event.payload ?? {};
  if (payload.role !== "assistant") return null;
  const stopReason = typeof payload.stopReason === "string" ? payload.stopReason : "";
  if (stopReason !== "error" && stopReason !== "aborted") return null;
  const detail = typeof payload.errorMessage === "string" && payload.errorMessage.trim() ? payload.errorMessage.trim() : "";
  return detail ? `Provider returned stopReason=${stopReason}: ${detail}` : `Provider returned stopReason=${stopReason}.`;
}

function isSuccessfulAssistantMessageEnd(event: EngineEvent): boolean {
  if (event.type !== "message.end") return false;
  const payload = event.payload ?? {};
  if (payload.role !== "assistant") return false;
  const stopReason = typeof payload.stopReason === "string" ? payload.stopReason : "";
  return Boolean(stopReason && stopReason !== "error" && stopReason !== "aborted");
}

function isNoisyPiLifecycleEvent(type: string): boolean {
  return new Set([
    "message_start",
    "tool_execution_update",
    "turn_end",
    "turn_start"
  ]).has(type);
}

function cleanPayload(event: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(event)) as Record<string, unknown>;
}

function usageFromPayload(value: Record<string, unknown>): NonNullable<EngineRunResult["usage"]> {
  const cost = value.cost as Record<string, unknown> | undefined;
  return {
    inputTokens: numberOrUndefined(value.input),
    outputTokens: numberOrUndefined(value.output),
    totalCostUsd: numberOrUndefined(cost?.total)
  };
}

export function accumulateEngineUsage(
  current: EngineRunResult["usage"] | undefined,
  next: NonNullable<EngineRunResult["usage"]>
): NonNullable<EngineRunResult["usage"]> {
  if (!current) return next;
  const add = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  return {
    inputTokens: add(current.inputTokens, next.inputTokens),
    outputTokens: add(current.outputTokens, next.outputTokens),
    totalCostUsd: add(current.totalCostUsd, next.totalCostUsd)
  };
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
