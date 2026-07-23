import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { parse } from "yaml";
import { DEFAULT_PIPELINE, EXTERNAL_ACTIONS, type AgentKind, type AppConfig, type BenchmarkConfig, type BudgetConfig, type ExternalAction, type ExternalActionPolicyConfig, type GitHubConfig, type HookCommandConfig, type LoopEngineeringConfig, type LoopExecutorKind, type LoopHumanGate, type LoopProjectStatus, type LoopSpecLevel, type McpConfig, type McpServerConfig, type MemoryConfig, type ModelRoutingConfig, type ModelRoutingRule, type PiResourcesConfig, type RoleConfig, type RoleId, type SlashCommandConfig, type TandemBuildConfig, type ReproTestConfig, type TandemPlanningConfig, type TandemReviewConfig, type VisualVerificationConfig, type VisualViewport, type WorkflowClassifierConfig, type WorkflowConfig, type WorkflowProfileConfig, type WorkflowProfileMatchConfig, type WorkflowScoutConfig, type WorkspaceConfig, type WorkspaceIsolationConfig, type WorkspaceVerificationCommand, type WorkspaceVerificationContainer } from "./types.js";

const DEFAULT_TANDEM_BUILD_KEYWORDS = [
  "architecture",
  "auth",
  "authorization",
  "billing",
  "concurrency",
  "database",
  "flaky",
  "migration",
  "multi-tenant",
  "performance",
  "refactor",
  "schema",
  "security"
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deep-merge an overlay onto a base config object. Nested objects merge recursively; scalars and
 * arrays in the overlay REPLACE the base (so e.g. `workspaces: [...]` is overridden wholesale, not
 * concatenated). Keeps the shared base authoritative while letting an overlay change a few fields.
 */
export function deepMergeConfig(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const existing = out[key];
    out[key] = isPlainObject(existing) && isPlainObject(value) ? deepMergeConfig(existing, value) : value;
  }
  return out;
}

export async function loadAppConfig(configPath = process.env.AI_DEV_TEAM_CONFIG ?? "ai-dev-team.yaml"): Promise<AppConfig> {
  const resolvedPath = resolve(configPath);
  const baseDir = dirname(resolvedPath);
  let raw = parse(await readFile(resolvedPath, "utf8")) as Record<string, unknown>;

  // Optional overlay deep-merged on top of the base config. Environments (e.g. the benchmark
  // namespace) share ONE base config and override only what is strictly different via a tiny
  // overlay file, instead of duplicating the whole config and silently drifting on workflow/roles.
  const overlayPath = process.env.AI_DEV_TEAM_CONFIG_OVERLAY?.trim();
  if (overlayPath) {
    const overlayRaw = parse(await readFile(resolve(overlayPath), "utf8")) as Record<string, unknown>;
    raw = deepMergeConfig(raw, overlayRaw);
  }

  const workspaceIsolation = readWorkspaceIsolationDefaults(raw.workspaceIsolation);
  const workspaces = readWorkspaces(raw.workspaces);
  const workspaceRoot = readWorkspaceRoot(raw.workspaceRoot);
  const roles = await readRoles(raw.roles, baseDir);
  const pipeline = readPipeline(raw.pipeline, roles);
  const workflow = readWorkflow(raw.workflow, roles, pipeline);
  const workflowProfiles = readWorkflowProfiles(raw.workflowProfiles);
  const budget = readBudget(raw.budget);
  const hooks = readHooks(raw.hooks);
  const memory = readMemory(raw.memory);
  const mcp = readMcp(raw.mcp);
  const slashCommands = readSlashCommands(raw.slashCommands);
  const routing = readRouting(raw.routing, roles);
  const github = readGitHub(raw.github, workspaces);
  const loopEngineering = readLoopEngineering(raw.loopEngineering);
  const externalActions = readExternalActions(raw.externalActions);
  const toolPolicy = optionalBenchmarkToolPolicy(raw.toolPolicy, "toolPolicy") ?? "warn";
  const benchmark = readBenchmark(raw.benchmark);

  return {
    configPath: resolvedPath,
    workspaceRoot,
    workspaces,
    pipeline,
    roles,
    workflow,
    workflowProfiles,
    budget,
    workspaceIsolation,
    hooks,
    memory,
    mcp,
    slashCommands,
    routing,
    github,
    loopEngineering,
    externalActions,
    toolPolicy,
    benchmark
  };
}

function readWorkflowProfiles(value: unknown): WorkflowClassifierConfig {
  if (value === undefined || value === null) return defaultWorkflowProfiles();
  const raw = expectRecord(value, "workflowProfiles");
  const defaults = defaultWorkflowProfiles();
  const rawProfiles = raw.profiles === undefined || raw.profiles === null
    ? defaults.profiles
    : Object.fromEntries(
      Object.entries(expectRecord(raw.profiles, "workflowProfiles.profiles"))
        .map(([id, profile]) => [id, readWorkflowProfile(id, profile)])
    );
  const defaultProfile = optionalString(raw.defaultProfile, "workflowProfiles.defaultProfile") ?? defaults.defaultProfile;
  if (!rawProfiles[defaultProfile]) {
    throw new Error(`config.workflowProfiles.defaultProfile references unknown profile: ${defaultProfile}`);
  }
  return {
    enabled: optionalBoolean(raw.enabled, "workflowProfiles.enabled") ?? true,
    defaultProfile,
    profiles: rawProfiles
  };
}

function readWorkflowProfile(id: string, value: unknown): WorkflowProfileConfig {
  const raw = expectRecord(value, `workflowProfiles.profiles.${id}`);
  return {
    id,
    description: optionalString(raw.description, `workflowProfiles.profiles.${id}.description`),
    priority: optionalNonNegativeInteger(raw.priority, `workflowProfiles.profiles.${id}.priority`) ?? 0,
    match: readWorkflowProfileMatch(raw.match, `workflowProfiles.profiles.${id}.match`),
    tandemPlanning: optionalBoolean(raw.tandemPlanning, `workflowProfiles.profiles.${id}.tandemPlanning`) ?? false,
    tandemReview: optionalBoolean(raw.tandemReview, `workflowProfiles.profiles.${id}.tandemReview`) ?? false,
    tandemBuild: optionalTandemBuildMode(raw.tandemBuild, `workflowProfiles.profiles.${id}.tandemBuild`) ?? "off",
    frontierGate: optionalFrontierGateMode(raw.frontierGate, `workflowProfiles.profiles.${id}.frontierGate`) ?? "off",
    humanApprovalRequired: optionalBoolean(raw.humanApprovalRequired, `workflowProfiles.profiles.${id}.humanApprovalRequired`) ?? false,
    maxReviewIterations: optionalPositiveInteger(raw.maxReviewIterations, `workflowProfiles.profiles.${id}.maxReviewIterations`) ?? 1,
    hardCapUsd: optionalNullableNonNegativeNumber(raw.hardCapUsd, `workflowProfiles.profiles.${id}.hardCapUsd`) ?? null,
    finalSmokeTest: optionalBoolean(raw.finalSmokeTest, `workflowProfiles.profiles.${id}.finalSmokeTest`) ?? false,
    riskLabels: optionalStringArray(raw.riskLabels, `workflowProfiles.profiles.${id}.riskLabels`) ?? []
  };
}

function readWorkflowProfileMatch(value: unknown, path: string): WorkflowProfileMatchConfig {
  const raw = value === undefined || value === null ? {} : expectRecord(value, path);
  return {
    promptIncludes: optionalStringArray(raw.promptIncludes, `${path}.promptIncludes`) ?? [],
    minPromptChars: optionalPositiveInteger(raw.minPromptChars, `${path}.minPromptChars`),
    maxPromptChars: optionalPositiveInteger(raw.maxPromptChars, `${path}.maxPromptChars`)
  };
}

function defaultWorkflowProfiles(): WorkflowClassifierConfig {
  const profiles = Object.fromEntries([
    profile("default", {
      description: "Provider-neutral linear workflow with configured planning and review roles.",
      priority: 0,
      match: { promptIncludes: [] },
      tandemPlanning: false,
      tandemReview: false,
      tandemBuild: "off",
      frontierGate: "off",
      humanApprovalRequired: false,
      maxReviewIterations: 2,
      hardCapUsd: null,
      finalSmokeTest: false,
      riskLabels: []
    })
  ].map((item) => [item.id, item]));
  return {
    enabled: false,
    defaultProfile: "default",
    profiles
  };
}

function profile(id: string, value: Omit<WorkflowProfileConfig, "id">): WorkflowProfileConfig {
  return { id, ...value };
}

// The single working root the agent operates in. It is used in place (no per-job worktree),
// because it is a directory of repositories rather than one git repo.
function readWorkspaceRoot(value: unknown): WorkspaceConfig {
  const isolation: WorkspaceIsolationConfig = { mode: "shared", cleanup: "never", subagents: "shared" };
  if (value === undefined || value === null) {
    return { id: "root", label: "Workspace root", path: "/workspaces", isolation };
  }
  const record = expectRecord(value, "workspaceRoot");
  return {
    id: "root",
    label: optionalString(record.label, "workspaceRoot.label") ?? "Workspace root",
    path: expectString(record.path, "workspaceRoot.path"),
    isolation
  };
}

function readWorkspaces(value: unknown): WorkspaceConfig[] {
  // Optional: repos live as subfolders under workspaceRoot. Entries here are informational
  // (labels shown to the chat, memory scoping) and may be omitted entirely.
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error("config.workspaces must be a list");
  }
  const seenIds = new Set<string>();
  return value.map((item, index) => {
    const record = expectRecord(item, `workspaces[${index}]`);
    const id = expectString(record.id, `workspaces[${index}].id`);
    if (id === "root" || id === "auto" || id === "__auto__" || id.startsWith("github:") || id.startsWith("multi:")) {
      throw new Error(`config.workspaces[${index}].id "${id}" is reserved for internal workspace routing`);
    }
    if (seenIds.has(id)) {
      throw new Error(`config.workspaces[${index}].id duplicates workspace id: ${id}`);
    }
    seenIds.add(id);
    const label = expectString(record.label, `workspaces[${index}].label`);
    const path = expectString(record.path, `workspaces[${index}].path`);
    const workspace: WorkspaceConfig = { id, label, path };
    const isolation = readWorkspaceIsolation(record.isolation, `workspaces[${index}].isolation`);
    const instructionFiles = optionalStringArray(record.instructionFiles, `workspaces[${index}].instructionFiles`);
    const verification = readWorkspaceVerification(record.verification, `workspaces[${index}].verification`);
    const verificationContainer = readWorkspaceVerificationContainer(record.verificationContainer, `workspaces[${index}].verificationContainer`);
    const visualVerification = readPartialVisualVerification(record.visualVerification, `workspaces[${index}].visualVerification`);
    if (isolation) workspace.isolation = isolation;
    if (instructionFiles) workspace.instructionFiles = instructionFiles;
    if (verification) workspace.verification = verification;
    if (verificationContainer) workspace.verificationContainer = verificationContainer;
    if (visualVerification) workspace.visualVerification = visualVerification;
    return workspace;
  });
}

function readWorkspaceVerification(value: unknown, path: string): WorkspaceVerificationCommand[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`config.${path} must be a non-empty command list when set`);
  }
  return value.map((item, index) => {
    const record = expectRecord(item, `${path}[${index}]`);
    const command = expectString(record.command, `${path}[${index}].command`);
    const label = optionalString(record.label, `${path}[${index}].label`) ?? command;
    const args = optionalStringArray(record.args, `${path}[${index}].args`) ?? [];
    const timeoutMs = optionalPositiveInteger(record.timeoutMs, `${path}[${index}].timeoutMs`) ?? 10 * 60_000;
    return { label, command, args, timeoutMs };
  });
}

function readWorkspaceVerificationContainer(value: unknown, path: string): WorkspaceVerificationContainer | undefined {
  if (value === undefined || value === null) return undefined;
  const record = expectRecord(value, path);
  const container: WorkspaceVerificationContainer = { image: expectString(record.image, `${path}.image`) };
  const setup = optionalString(record.setup, `${path}.setup`);
  const envPath = optionalString(record.envPath, `${path}.envPath`);
  const testStyle = optionalString(record.testStyle, `${path}.testStyle`);
  if (setup) container.setup = setup;
  if (envPath) container.envPath = envPath;
  if (testStyle === "pytest" || testStyle === "django") container.testStyle = testStyle;
  return container;
}

function readPipeline(value: unknown, roles: Record<RoleId, RoleConfig>): RoleId[] {
  if (!Object.keys(roles).length) throw new Error("config.roles must contain at least one role");
  if (value === undefined) {
    const defaultRoles = DEFAULT_PIPELINE.filter((role) => roles[role]);
    return defaultRoles.length ? defaultRoles : [Object.keys(roles)[0]];
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("config.pipeline must be a non-empty role list");
  }
  return value.map((role, index) => {
    const roleId = expectRoleId(role, `pipeline[${index}]`);
    if (!roles[roleId]) throw new Error(`config.pipeline[${index}] references unknown role: ${roleId}`);
    return roleId;
  });
}

async function readRoles(value: unknown, baseDir: string): Promise<Record<RoleId, RoleConfig>> {
  const rawRoles = expectRecord(value, "roles");
  const entries = await Promise.all(
    Object.entries(rawRoles).map(async ([role, rawValue]) => {
      const roleId = expectRoleId(role, `roles.${role}`);
      const raw = expectRecord(rawValue, `roles.${role}`);
      const systemPromptPath = expectString(raw.systemPromptPath, `roles.${role}.systemPromptPath`);
      const promptPath = isAbsolute(systemPromptPath) ? systemPromptPath : resolve(baseDir, systemPromptPath);
      const config: RoleConfig = {
        id: roleId,
        description: optionalString(raw.description, `roles.${role}.description`),
        kind: optionalAgentKind(raw.kind, `roles.${role}.kind`),
        provider: expectString(raw.provider, `roles.${role}.provider`),
        model: expectString(raw.model, `roles.${role}.model`),
        baseUrl: optionalEnvBackedString(raw.baseUrl, raw.baseUrlEnv, `roles.${role}.baseUrl`),
        baseUrlEnv: optionalString(raw.baseUrlEnv, `roles.${role}.baseUrlEnv`),
        apiKeyEnv: optionalString(raw.apiKeyEnv, `roles.${role}.apiKeyEnv`),
        tools: optionalStringArray(raw.tools, `roles.${role}.tools`),
        thinkingLevel: optionalThinkingLevel(raw.thinkingLevel, `roles.${role}.thinkingLevel`),
        systemPromptPath: promptPath,
        systemPrompt: await readFile(promptPath, "utf8"),
        pi: readPiResources(raw.pi, baseDir, `roles.${role}.pi`),
        mcpServers: optionalStringArray(raw.mcpServers, `roles.${role}.mcpServers`)
      };
      return [roleId, config] as const;
    })
  );
  return Object.fromEntries(entries) as Record<RoleId, RoleConfig>;
}

function readWorkflow(value: unknown, roles: Record<RoleId, RoleConfig>, pipeline: RoleId[]): WorkflowConfig {
  const raw = value === undefined || value === null ? {} : expectRecord(value, "workflow");
  const planner = optionalRoleRef(raw.planner, roles, "workflow.planner") ?? findRoleByKind(roles, "planner") ?? pipeline[0];
  const orchestrator = optionalRoleRef(raw.orchestrator, roles, "workflow.orchestrator") ?? findRoleByKind(roles, "orchestrator") ?? pipeline[1] ?? pipeline[0];
  const reviewer = optionalRoleRef(raw.reviewer, roles, "workflow.reviewer") ?? findRoleByKind(roles, "reviewer") ?? pipeline.find((role) => role.includes("review")) ?? pipeline[pipeline.length - 1];
  const tester = optionalRoleRef(raw.tester, roles, "workflow.tester") ?? findRoleByKind(roles, "tester") ?? pipeline.find((role) => role.includes("test"));
  const chat = optionalRoleRef(raw.chat, roles, "workflow.chat") ?? orchestrator;
  const delegateAgents = optionalStringArray(raw.delegateAgents, "workflow.delegateAgents")
    ?.map((role, index) => {
      if (!roles[role]) throw new Error(`config.workflow.delegateAgents[${index}] references unknown role: ${role}`);
      return role;
    }) ?? Object.values(roles)
      .filter((role) => role.kind === "worker")
      .map((role) => role.id);

  for (const [name, role] of Object.entries({ planner, orchestrator, reviewer, tester, chat })) {
    if (role && !roles[role]) throw new Error(`config.workflow.${name} references unknown role: ${role}`);
  }

  return {
    planner,
    orchestrator,
    reviewer,
    tester,
    chat,
    delegateAgents,
    maxDelegationsPerPass: optionalPositiveInteger(raw.maxDelegationsPerPass, "workflow.maxDelegationsPerPass") ?? 4,
    maxReviewIterations: optionalPositiveInteger(raw.maxReviewIterations, "workflow.maxReviewIterations") ?? 3,
    deliverBestEffortOnReviewExhaustion: optionalBoolean(raw.deliverBestEffortOnReviewExhaustion, "workflow.deliverBestEffortOnReviewExhaustion") ?? true,
    finalSmokeTest: optionalBoolean(raw.finalSmokeTest, "workflow.finalSmokeTest") ?? false,
    visualVerification: readVisualVerification(raw.visualVerification, "workflow.visualVerification"),
    scout: readWorkflowScout(raw.scout, roles, delegateAgents),
    planning: readTandemPlanning(raw.planning, roles, planner),
    build: readTandemBuild(raw.build, roles),
    review: readTandemReview(raw.review, roles),
    reproTest: readReproTest(raw.reproTest, roles),
    acceptanceTest: readAcceptanceTest(raw.acceptanceTest, roles)
  };
}

function readWorkflowScout(value: unknown, roles: Record<RoleId, RoleConfig>, defaultAgents: RoleId[]): WorkflowScoutConfig {
  const raw = value === undefined || value === null ? {} : expectRecord(value, "workflow.scout");
  const agents = optionalStringArray(raw.agents, "workflow.scout.agents")
    ?.map((role, index) => {
      if (!roles[role]) throw new Error(`config.workflow.scout.agents[${index}] references unknown role: ${role}`);
      return role;
    }) ?? [];
  const fallbackAgents = defaultAgents.filter((role) => roles[role]?.kind === "worker");
  return {
    enabled: optionalBoolean(raw.enabled, "workflow.scout.enabled") ?? agents.length > 0,
    agents: agents.length ? agents : fallbackAgents,
    maxAgents: optionalPositiveInteger(raw.maxAgents, "workflow.scout.maxAgents") ?? 1,
    synthesisRole: optionalRoleRef(raw.synthesisRole, roles, "workflow.scout.synthesisRole"),
    synthesisMaxChars: optionalPositiveInteger(raw.synthesisMaxChars, "workflow.scout.synthesisMaxChars") ?? 6000
  };
}

function readTandemPlanning(value: unknown, roles: Record<RoleId, RoleConfig>, defaultPlanner: RoleId): TandemPlanningConfig {
  const raw = value === undefined || value === null ? {} : expectRecord(value, "workflow.planning");
  return {
    enabled: optionalBoolean(raw.enabled, "workflow.planning.enabled") ?? Boolean(raw.partner || raw.finalGate),
    primary: optionalRoleRef(raw.primary, roles, "workflow.planning.primary") ?? defaultPlanner,
    partner: optionalRoleRef(raw.partner, roles, "workflow.planning.partner"),
    maxIterations: optionalNonNegativeInteger(raw.maxIterations, "workflow.planning.maxIterations") ?? 1,
    finalGate: optionalRoleRef(raw.finalGate, roles, "workflow.planning.finalGate"),
    finalGateMaxRetries: optionalNonNegativeInteger(raw.finalGateMaxRetries, "workflow.planning.finalGateMaxRetries") ?? 1
  };
}

function readTandemBuild(value: unknown, roles: Record<RoleId, RoleConfig>): TandemBuildConfig {
  const raw = value === undefined || value === null ? {} : expectRecord(value, "workflow.build");
  const mode = optionalString(raw.mode, "workflow.build.mode") ?? (raw.tandemRole ? "policy_triggered" : "off");
  if (mode !== "off" && mode !== "policy_triggered" && mode !== "model_triggered" && mode !== "parallel_worktree" && mode !== "patch_tournament" && mode !== "protected_patch_tournament" && mode !== "portfolio_tournament") {
    throw new Error("config.workflow.build.mode must be one of off, policy_triggered, model_triggered, parallel_worktree, patch_tournament, protected_patch_tournament, portfolio_tournament");
  }
  const tandemRole = optionalRoleRef(raw.tandemRole, roles, "workflow.build.tandemRole");
  const candidateRoles = optionalStringArray(raw.candidateRoles, "workflow.build.candidateRoles")
    ?.map((role, index) => {
      if (!roles[role]) throw new Error(`config.workflow.build.candidateRoles[${index}] references unknown role: ${role}`);
      return role;
    }) ?? (tandemRole ? [tandemRole] : []);
  return {
    tandemRole,
    mode,
    candidateExecution: optionalTandemCandidateExecution(raw.candidateExecution, "workflow.build.candidateExecution") ?? (mode === "model_triggered" ? "adaptive" : "enabled"),
    candidateRoles,
    candidateTimeoutMs: optionalPositiveInteger(raw.candidateTimeoutMs, "workflow.build.candidateTimeoutMs"),
    judgeRole: optionalRoleRef(raw.judgeRole, roles, "workflow.build.judgeRole"),
    policyPromptIncludes: optionalStringArray(raw.policyPromptIncludes, "workflow.build.policyPromptIncludes") ?? DEFAULT_TANDEM_BUILD_KEYWORDS,
    policyMinPromptChars: optionalPositiveInteger(raw.policyMinPromptChars, "workflow.build.policyMinPromptChars") ?? 1200,
    portfolioPolicyPromptIncludes: optionalStringArray(raw.portfolioPolicyPromptIncludes, "workflow.build.portfolioPolicyPromptIncludes"),
    portfolioPolicyMinPromptChars: optionalPositiveInteger(raw.portfolioPolicyMinPromptChars, "workflow.build.portfolioPolicyMinPromptChars")
  };
}

function readReproTest(value: unknown, roles: Record<RoleId, RoleConfig>): ReproTestConfig | undefined {
  return readGeneratedTestStage(value, roles, "reproTest", {
    command: "sh",
    args: ["-lc", 'if command -v python >/dev/null 2>&1; then exec python -m pytest -x -q "$@"; else exec python3 -m pytest -x -q "$@"; fi', "repro-test"]
  }, ".ai-dev-team-repro/test_reproduction.py");
}

// Spec-derived acceptance-test stage shares ReproTestConfig's shape (a role writes an
// independent, git-excluded test that gates verification). Default runner is vitest since
// acceptance tests target greenfield/JS builds; override per-repo as needed.
function readAcceptanceTest(value: unknown, roles: Record<RoleId, RoleConfig>): ReproTestConfig | undefined {
  // Non-dot directory on purpose: vitest (and many JS runners) skip dot-directories during
  // collection, so a dot-path acceptance file would never run. It is still kept out of the
  // exported patch via the same git-exclude path the reproduction test uses.
  return readGeneratedTestStage(value, roles, "acceptanceTest", {
    command: "npx",
    args: ["vitest", "run"]
  }, "ai-dev-team-acceptance/acceptance.test.ts");
}

function readGeneratedTestStage(
  value: unknown,
  roles: Record<RoleId, RoleConfig>,
  key: "reproTest" | "acceptanceTest",
  defaultRunner: ReproTestConfig["runner"],
  defaultPath: string
): ReproTestConfig | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = expectRecord(value, `workflow.${key}`);
  const enabled = optionalBoolean(raw.enabled, `workflow.${key}.enabled`) ?? false;
  const role = optionalString(raw.role, `workflow.${key}.role`);
  if (role && !roles[role]) throw new Error(`config.workflow.${key}.role references unknown role: ${role}`);
  let runner: ReproTestConfig["runner"] = defaultRunner;
  if (raw.runner !== undefined && raw.runner !== null) {
    const rawRunner = expectRecord(raw.runner, `workflow.${key}.runner`);
    runner = {
      command: expectString(rawRunner.command, `workflow.${key}.runner.command`),
      args: optionalStringArray(rawRunner.args, `workflow.${key}.runner.args`) ?? []
    };
  }
  const path = optionalString(raw.path, `workflow.${key}.path`) ?? defaultPath;
  if (path.startsWith("/") || path.includes("..")) throw new Error(`config.workflow.${key}.path must be a workspace-relative path`);
  return {
    enabled,
    role,
    maxAttempts: optionalPositiveInteger(raw.maxAttempts, `workflow.${key}.maxAttempts`) ?? 2,
    timeoutMs: optionalPositiveInteger(raw.timeoutMs, `workflow.${key}.timeoutMs`) ?? 180_000,
    samples: optionalPositiveInteger(raw.samples, `workflow.${key}.samples`),
    runner,
    path
  };
}

function readVisualVerification(value: unknown, path: string): VisualVerificationConfig | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = expectRecord(value, path);
  const enabled = optionalBoolean(raw.enabled, `${path}.enabled`) ?? false;
  const mode = optionalString(raw.mode, `${path}.mode`) ?? "advisory";
  if (mode !== "advisory" && mode !== "required") {
    throw new Error(`config.${path}.mode must be one of advisory, required`);
  }
  const routes = optionalStringArray(raw.routes, `${path}.routes`) ?? ["/"];
  if (!routes.length) throw new Error(`config.${path}.routes must be a non-empty string list`);
  const viewports = readVisualViewports(raw.viewports, `${path}.viewports`);
  const readyPath = optionalString(raw.readyPath, `${path}.readyPath`) ?? "/";
  const readyTimeoutMs = optionalPositiveInteger(raw.readyTimeoutMs, `${path}.readyTimeoutMs`) ?? 30_000;
  const captureTimeoutMs = optionalPositiveInteger(raw.captureTimeoutMs, `${path}.captureTimeoutMs`) ?? 30_000;
  const baseUrl = optionalString(raw.baseUrl, `${path}.baseUrl`) ?? "http://127.0.0.1";
  const port = optionalPositiveInteger(raw.port, `${path}.port`);
  const artifactsRoot = optionalString(raw.artifactsRoot, `${path}.artifactsRoot`);
  let serverCommand: VisualVerificationConfig["serverCommand"] | undefined;
  if (raw.serverCommand !== undefined && raw.serverCommand !== null) {
    const sc = expectRecord(raw.serverCommand, `${path}.serverCommand`);
    serverCommand = {
      label: expectString(sc.label, `${path}.serverCommand.label`),
      command: expectString(sc.command, `${path}.serverCommand.command`),
      args: optionalStringArray(sc.args, `${path}.serverCommand.args`) ?? []
    };
  }
  return { enabled, mode, routes, viewports, readyPath, readyTimeoutMs, captureTimeoutMs, baseUrl, ...(port !== undefined ? { port } : {}), ...(serverCommand !== undefined ? { serverCommand } : {}), ...(artifactsRoot !== undefined ? { artifactsRoot } : {}) };
}

function readPartialVisualVerification(value: unknown, path: string): Partial<VisualVerificationConfig> | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = expectRecord(value, path);
  const result: Partial<VisualVerificationConfig> = {};
  if (raw.enabled !== undefined) result.enabled = optionalBoolean(raw.enabled, `${path}.enabled`) ?? false;
  if (raw.mode !== undefined) {
    const mode = optionalString(raw.mode, `${path}.mode`) ?? "advisory";
    if (mode !== "advisory" && mode !== "required") throw new Error(`config.${path}.mode must be one of advisory, required`);
    result.mode = mode;
  }
  if (raw.routes !== undefined) {
    const routes = optionalStringArray(raw.routes, `${path}.routes`) ?? ["/"];
    if (!routes.length) throw new Error(`config.${path}.routes must be a non-empty string list`);
    result.routes = routes;
  }
  if (raw.viewports !== undefined) result.viewports = readVisualViewports(raw.viewports, `${path}.viewports`);
  if (raw.readyPath !== undefined) result.readyPath = optionalString(raw.readyPath, `${path}.readyPath`) ?? "/";
  if (raw.readyTimeoutMs !== undefined) result.readyTimeoutMs = optionalPositiveInteger(raw.readyTimeoutMs, `${path}.readyTimeoutMs`) ?? 30_000;
  if (raw.captureTimeoutMs !== undefined) result.captureTimeoutMs = optionalPositiveInteger(raw.captureTimeoutMs, `${path}.captureTimeoutMs`) ?? 30_000;
  if (raw.baseUrl !== undefined) result.baseUrl = optionalString(raw.baseUrl, `${path}.baseUrl`) ?? "http://127.0.0.1";
  if (raw.port !== undefined) result.port = optionalPositiveInteger(raw.port, `${path}.port`);
  if (raw.artifactsRoot !== undefined) result.artifactsRoot = optionalString(raw.artifactsRoot, `${path}.artifactsRoot`);
  if (raw.serverCommand !== undefined && raw.serverCommand !== null) {
    const sc = expectRecord(raw.serverCommand, `${path}.serverCommand`);
    result.serverCommand = {
      label: expectString(sc.label, `${path}.serverCommand.label`),
      command: expectString(sc.command, `${path}.serverCommand.command`),
      args: optionalStringArray(sc.args, `${path}.serverCommand.args`) ?? []
    };
  }
  return Object.keys(result).length ? result : undefined;
}

function readVisualViewports(value: unknown, path: string): VisualViewport[] {
  if (value === undefined || value === null) return [
    { id: "mobile", label: "Mobile", width: 390, height: 844 },
    { id: "desktop", label: "Desktop", width: 1280, height: 800 }
  ];
  if (!Array.isArray(value) || !value.length) throw new Error(`config.${path} must be a non-empty viewport list`);
  return value.map((item, index) => {
    const raw = expectRecord(item, `${path}[${index}]`);
    const id = expectString(raw.id, `${path}[${index}].id`);
    return {
      id,
      label: optionalString(raw.label, `${path}[${index}].label`) ?? id,
      width: optionalPositiveInteger(raw.width, `${path}[${index}].width`) ?? 390,
      height: optionalPositiveInteger(raw.height, `${path}[${index}].height`) ?? 844
    };
  });
}

function readTandemReview(value: unknown, roles: Record<RoleId, RoleConfig>): TandemReviewConfig {
  const raw = value === undefined || value === null ? {} : expectRecord(value, "workflow.review");
  const partnerMode = optionalString(raw.partnerMode, "workflow.review.partnerMode") ?? "blocking";
  if (partnerMode !== "blocking" && partnerMode !== "advisory") {
    throw new Error("config.workflow.review.partnerMode must be one of blocking, advisory");
  }
  return {
    partner: optionalRoleRef(raw.partner, roles, "workflow.review.partner"),
    partnerMode,
    finalGate: optionalRoleRef(raw.finalGate, roles, "workflow.review.finalGate"),
    finalGateMaxRetries: optionalNonNegativeInteger(raw.finalGateMaxRetries, "workflow.review.finalGateMaxRetries") ?? 1
  };
}

function readWorkspaceIsolationDefaults(value: unknown): WorkspaceIsolationConfig {
  return readWorkspaceIsolation(value, "workspaceIsolation") ?? {
    mode: "shared",
    cleanup: "never",
    subagents: "shared"
  };
}

function readWorkspaceIsolation(value: unknown, path: string): WorkspaceIsolationConfig | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = expectRecord(value, path);
  const mode = optionalString(raw.mode, `${path}.mode`) ?? "shared";
  if (mode !== "shared" && mode !== "worktree") {
    throw new Error(`config.${path}.mode must be one of shared, worktree`);
  }
  const cleanup = optionalString(raw.cleanup, `${path}.cleanup`) ?? "never";
  if (cleanup !== "never" && cleanup !== "on_success" && cleanup !== "always") {
    throw new Error(`config.${path}.cleanup must be one of never, on_success, always`);
  }
  const subagents = optionalString(raw.subagents, `${path}.subagents`) ?? (mode === "worktree" ? "worktree" : "shared");
  if (subagents !== "shared" && subagents !== "worktree") {
    throw new Error(`config.${path}.subagents must be one of shared, worktree`);
  }
  return {
    mode,
    root: optionalString(raw.root, `${path}.root`),
    branchPrefix: optionalString(raw.branchPrefix, `${path}.branchPrefix`),
    cleanup,
    subagents
  };
}

function readHooks(value: unknown): Record<string, HookCommandConfig[]> {
  if (value === undefined || value === null) return {};
  const raw = expectRecord(value, "hooks");
  return Object.fromEntries(
    Object.entries(raw).map(([eventName, commands]) => {
      const name = expectString(eventName, `hooks.${eventName}`);
      const items = Array.isArray(commands) ? commands : [commands];
      return [name, items.map((item, index) => readHookCommand(item, `hooks.${eventName}[${index}]`))];
    })
  );
}

function readHookCommand(value: unknown, path: string): HookCommandConfig {
  if (typeof value === "string") {
    return { command: expectString(value, path), timeoutSeconds: 30, failureMode: "warn" };
  }
  const raw = expectRecord(value, path);
  const failureMode = optionalString(raw.failureMode, `${path}.failureMode`) ?? "warn";
  if (failureMode !== "warn" && failureMode !== "fail") {
    throw new Error(`config.${path}.failureMode must be one of warn, fail`);
  }
  return {
    command: expectString(raw.command, `${path}.command`),
    timeoutSeconds: optionalPositiveInteger(raw.timeoutSeconds, `${path}.timeoutSeconds`) ?? 30,
    failureMode
  };
}

function readMemory(value: unknown): MemoryConfig {
  const defaults = defaultMemory();
  if (value === undefined || value === null) {
    return defaults;
  }
  const raw = expectRecord(value, "memory");
  return {
    enabled: optionalBoolean(raw.enabled, "memory.enabled") ?? true,
    instructionFiles: optionalStringArray(raw.instructionFiles, "memory.instructionFiles") ?? defaults.instructionFiles,
    maxBytes: optionalPositiveInteger(raw.maxBytes, "memory.maxBytes") ?? defaults.maxBytes,
    failurePatterns: optionalStringArray(raw.failurePatterns, "memory.failurePatterns") ?? defaults.failurePatterns
  };
}

function defaultMemory(): MemoryConfig {
  return {
    enabled: true,
    instructionFiles: ["AGENTS.md", "AI_DEV_TEAM.md", ".ai-dev-team/instructions.md"],
    maxBytes: 65536,
    failurePatterns: []
  };
}

function readMcp(value: unknown): McpConfig {
  if (value === undefined || value === null) return { servers: {} };
  const raw = expectRecord(value, "mcp");
  const serversValue = raw.servers === undefined ? raw : raw.servers;
  const servers = expectRecord(serversValue, "mcp.servers");
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([id, server]) => {
        const config = readMcpServer(id, server);
        return [config.id, config];
      })
    )
  };
}

function readMcpServer(id: string, value: unknown): McpServerConfig {
  const raw = expectRecord(value, `mcp.servers.${id}`);
  const url = optionalString(raw.url, `mcp.servers.${id}.url`);
  const command = optionalString(raw.command, `mcp.servers.${id}.command`);
  if (!url && !command) {
    throw new Error(`config.mcp.servers.${id} requires either url or command`);
  }
  return {
    id: expectRoleId(id, `mcp.servers.${id}`),
    url,
    command,
    args: optionalStringArray(raw.args, `mcp.servers.${id}.args`) ?? [],
    env: optionalStringRecord(raw.env, `mcp.servers.${id}.env`) ?? {},
    timeoutSeconds: optionalPositiveInteger(raw.timeoutSeconds, `mcp.servers.${id}.timeoutSeconds`) ?? 30
  };
}

function readSlashCommands(value: unknown): SlashCommandConfig[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return value.map((item, index) => readSlashCommand(item, `slashCommands[${index}]`));
  }
  const raw = expectRecord(value, "slashCommands");
  return Object.entries(raw).map(([name, item]) => readSlashCommandWithName(name, item, `slashCommands.${name}`));
}

function readSlashCommand(value: unknown, path: string): SlashCommandConfig {
  const raw = expectRecord(value, path);
  return readSlashCommandWithName(expectString(raw.name, `${path}.name`), raw, path);
}

function readSlashCommandWithName(nameValue: string, value: unknown, path: string): SlashCommandConfig {
  const name = normalizeSlashCommandName(nameValue, path);
  if (typeof value === "string") return { name, prompt: value };
  const raw = expectRecord(value, path);
  return {
    name,
    description: optionalString(raw.description, `${path}.description`),
    prompt: expectString(raw.prompt, `${path}.prompt`)
  };
}

function readRouting(value: unknown, roles: Record<RoleId, RoleConfig>): ModelRoutingConfig {
  if (value === undefined || value === null) return { rules: [] };
  const raw = expectRecord(value, "routing");
  const rulesValue = raw.rules ?? [];
  if (!Array.isArray(rulesValue)) throw new Error("config.routing.rules must be a list");
  return { rules: rulesValue.map((item, index) => readRoutingRule(item, index, roles)) };
}

function readRoutingRule(value: unknown, index: number, roles: Record<RoleId, RoleConfig>): ModelRoutingRule {
  const raw = expectRecord(value, `routing.rules[${index}]`);
  const role = optionalRoleRef(raw.role, roles, `routing.rules[${index}].role`);
  const kind = optionalAgentKind(raw.kind, `routing.rules[${index}].kind`);
  const match = readRoutingMatch(raw.match, `routing.rules[${index}].match`);
  return {
    name: optionalString(raw.name, `routing.rules[${index}].name`),
    role,
    kind,
    match,
    provider: expectString(raw.provider, `routing.rules[${index}].provider`),
    model: expectString(raw.model, `routing.rules[${index}].model`),
    baseUrl: optionalEnvBackedString(raw.baseUrl, raw.baseUrlEnv, `routing.rules[${index}].baseUrl`),
    baseUrlEnv: optionalString(raw.baseUrlEnv, `routing.rules[${index}].baseUrlEnv`),
    apiKeyEnv: optionalString(raw.apiKeyEnv, `routing.rules[${index}].apiKeyEnv`),
    thinkingLevel: optionalThinkingLevel(raw.thinkingLevel, `routing.rules[${index}].thinkingLevel`)
  };
}

function readExternalActions(value: unknown): ExternalActionPolicyConfig {
  if (value === undefined || value === null) {
    return {
      requireApproval: ["merge_pull_request", "deploy", "paid_action", "public_exposure"],
      allowAutonomous: ["push_branch", "open_pull_request"]
    };
  }
  const raw = expectRecord(value, "externalActions");
  return {
    requireApproval: optionalExternalActionArray(raw.requireApproval, "externalActions.requireApproval") ?? ["merge_pull_request", "deploy", "paid_action", "public_exposure"],
    allowAutonomous: optionalExternalActionArray(raw.allowAutonomous, "externalActions.allowAutonomous") ?? ["push_branch", "open_pull_request"]
  };
}

function readBudget(value: unknown): BudgetConfig {
  if (value === undefined || value === null) {
    return {
      jobSoftCapUsd: null,
      jobHardCapUsd: null
    };
  }
  const raw = expectRecord(value, "budget");
  const jobSoftCapUsd = optionalNullableNonNegativeNumber(raw.jobSoftCapUsd, "budget.jobSoftCapUsd");
  const jobHardCapUsd = optionalNullableNonNegativeNumber(raw.jobHardCapUsd, "budget.jobHardCapUsd");
  if (jobSoftCapUsd !== undefined && jobSoftCapUsd !== null && jobHardCapUsd !== undefined && jobHardCapUsd !== null && jobSoftCapUsd > jobHardCapUsd) {
    throw new Error("config.budget.jobSoftCapUsd must be less than or equal to budget.jobHardCapUsd");
  }
  return {
    jobSoftCapUsd: jobSoftCapUsd ?? null,
    jobHardCapUsd: jobHardCapUsd ?? null
  };
}

function readBenchmark(value: unknown): BenchmarkConfig {
  if (value === undefined || value === null) {
    return {
      enabled: false,
      disableProductSurfaces: true,
      toolPolicy: "strict",
      persistentCrossTaskMemory: false,
      maxWallTimeMinutes: null,
      outputDirectory: ".ai-dev-team/bench",
      totalBudgetUsd: null,
      maxContextTokensPerStep: null,
      maxOutputTokensPerStep: null,
      sampleSize: null,
      profiles: [],
      frontierGates: false,
      budgets: defaultBenchmarkBudgets(),
      disabledForMicroEval: defaultBenchmarkDisabled(),
      artifacts: defaultBenchmarkArtifacts()
    };
  }
  const raw = expectRecord(value, "benchmark");
  return {
    enabled: optionalBoolean(raw.enabled, "benchmark.enabled") ?? false,
    disableProductSurfaces: optionalBoolean(raw.disableProductSurfaces, "benchmark.disableProductSurfaces") ?? true,
    persistentCrossTaskMemory: optionalBoolean(raw.persistentCrossTaskMemory, "benchmark.persistentCrossTaskMemory") ?? false,
    toolPolicy: optionalBenchmarkToolPolicy(raw.toolPolicy, "benchmark.toolPolicy") ?? "strict",
    maxWallTimeMinutes: optionalNullableNonNegativeNumber(raw.maxWallTimeMinutes, "benchmark.maxWallTimeMinutes") ?? null,
    outputDirectory: optionalString(raw.outputDirectory, "benchmark.outputDirectory") ?? ".ai-dev-team/bench",
    totalBudgetUsd: optionalNullableNonNegativeNumber(raw.totalBudgetUsd, "benchmark.totalBudgetUsd") ?? null,
    maxContextTokensPerStep: optionalNullableNonNegativeInteger(raw.maxContextTokensPerStep, "benchmark.maxContextTokensPerStep") ?? null,
    maxOutputTokensPerStep: optionalNullableNonNegativeInteger(raw.maxOutputTokensPerStep, "benchmark.maxOutputTokensPerStep") ?? null,
    sampleSize: optionalNullableNonNegativeInteger(raw.sampleSize, "benchmark.sampleSize") ?? null,
    profiles: optionalStringArray(raw.profiles, "benchmark.profiles") ?? [],
    frontierGates: optionalBoolean(raw.frontierGates, "benchmark.frontierGates") ?? false,
    budgets: readBenchmarkBudgets(raw.budgets),
    disabledForMicroEval: readBenchmarkDisabled(raw.disabledForMicroEval),
    artifacts: readBenchmarkArtifacts(raw.artifacts)
  };
}

function readBenchmarkBudgets(value: unknown): BenchmarkConfig["budgets"] {
  if (value === undefined || value === null) return defaultBenchmarkBudgets();
  const raw = expectRecord(value, "benchmark.budgets");
  const smallJobHardCapUsd = optionalNullableNonNegativeNumber(raw.smallJobHardCapUsd, "benchmark.budgets.smallJobHardCapUsd");
  const standardJobHardCapUsd = optionalNullableNonNegativeNumber(raw.standardJobHardCapUsd, "benchmark.budgets.standardJobHardCapUsd");
  const hardJobHardCapUsd = optionalNullableNonNegativeNumber(raw.hardJobHardCapUsd, "benchmark.budgets.hardJobHardCapUsd");
  const frontierGateCapUsd = optionalNullableNonNegativeNumber(raw.frontierGateCapUsd, "benchmark.budgets.frontierGateCapUsd");
  const maxTandemBuildTriggerRate = optionalNullableRate(raw.maxTandemBuildTriggerRate, "benchmark.budgets.maxTandemBuildTriggerRate");
  const stopProfileIfAvgCostExceedsUsd = optionalNullableNonNegativeNumber(raw.stopProfileIfAvgCostExceedsUsd, "benchmark.budgets.stopProfileIfAvgCostExceedsUsd");
  return {
    smallJobHardCapUsd: smallJobHardCapUsd === undefined ? 0.5 : smallJobHardCapUsd,
    standardJobHardCapUsd: standardJobHardCapUsd === undefined ? 1.5 : standardJobHardCapUsd,
    hardJobHardCapUsd: hardJobHardCapUsd === undefined ? 3 : hardJobHardCapUsd,
    frontierGateCapUsd: frontierGateCapUsd === undefined ? 0.5 : frontierGateCapUsd,
    maxRepairLoops: optionalNonNegativeInteger(raw.maxRepairLoops, "benchmark.budgets.maxRepairLoops") ?? 2,
    maxTandemBuildTriggerRate: maxTandemBuildTriggerRate === undefined ? 0.25 : maxTandemBuildTriggerRate,
    stopProfileIfAvgCostExceedsUsd: stopProfileIfAvgCostExceedsUsd === undefined ? 2 : stopProfileIfAvgCostExceedsUsd,
    wallTimeRepairGraceMinutes: optionalNonNegativeInteger(raw.wallTimeRepairGraceMinutes, "benchmark.budgets.wallTimeRepairGraceMinutes") ?? 0,
    retryNonCompleted: optionalNonNegativeInteger(raw.retryNonCompleted, "benchmark.budgets.retryNonCompleted") ?? 0
  };
}

function defaultBenchmarkBudgets(): BenchmarkConfig["budgets"] {
  return {
    smallJobHardCapUsd: 0.5,
    standardJobHardCapUsd: 1.5,
    hardJobHardCapUsd: 3,
    frontierGateCapUsd: 0.5,
    maxRepairLoops: 2,
    maxTandemBuildTriggerRate: 0.25,
    stopProfileIfAvgCostExceedsUsd: 2,
    wallTimeRepairGraceMinutes: 0,
    retryNonCompleted: 0
  };
}

function readBenchmarkDisabled(value: unknown): BenchmarkConfig["disabledForMicroEval"] {
  if (value === undefined || value === null) return defaultBenchmarkDisabled();
  const raw = expectRecord(value, "benchmark.disabledForMicroEval");
  return {
    tandemBuild: optionalBoolean(raw.tandemBuild, "benchmark.disabledForMicroEval.tandemBuild") ?? true,
    frontierGates: optionalBoolean(raw.frontierGates, "benchmark.disabledForMicroEval.frontierGates") ?? true,
    broadWebAccess: optionalBoolean(raw.broadWebAccess, "benchmark.disabledForMicroEval.broadWebAccess") ?? true,
    longHorizonRetries: optionalBoolean(raw.longHorizonRetries, "benchmark.disabledForMicroEval.longHorizonRetries") ?? true
  };
}

function defaultBenchmarkDisabled(): BenchmarkConfig["disabledForMicroEval"] {
  return {
    tandemBuild: true,
    frontierGates: true,
    broadWebAccess: true,
    longHorizonRetries: true
  };
}

function readBenchmarkArtifacts(value: unknown): BenchmarkConfig["artifacts"] {
  if (value === undefined || value === null) return defaultBenchmarkArtifacts();
  const raw = expectRecord(value, "benchmark.artifacts");
  return {
    costLogging: optionalBoolean(raw.costLogging, "benchmark.artifacts.costLogging") ?? true,
    eventLogging: optionalBoolean(raw.eventLogging, "benchmark.artifacts.eventLogging") ?? true,
    patchExport: optionalBoolean(raw.patchExport, "benchmark.artifacts.patchExport") ?? true,
    contextPackExport: optionalBoolean(raw.contextPackExport, "benchmark.artifacts.contextPackExport") ?? true,
    officialEvalOutput: optionalBoolean(raw.officialEvalOutput, "benchmark.artifacts.officialEvalOutput") ?? true
  };
}

function defaultBenchmarkArtifacts(): BenchmarkConfig["artifacts"] {
  return {
    costLogging: true,
    eventLogging: true,
    patchExport: true,
    contextPackExport: true,
    officialEvalOutput: true
  };
}

function optionalBenchmarkToolPolicy(value: unknown, path: string): BenchmarkConfig["toolPolicy"] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const allowed = ["strict", "warn", "off"];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`config.${path} must be one of ${allowed.join(", ")}`);
  }
  return value as BenchmarkConfig["toolPolicy"];
}

function readRoutingMatch(value: unknown, path: string): ModelRoutingRule["match"] {
  if (value === undefined || value === null) return undefined;
  const raw = expectRecord(value, path);
  return {
    promptIncludes: optionalStringArray(raw.promptIncludes, `${path}.promptIncludes`),
    minPromptChars: optionalPositiveInteger(raw.minPromptChars, `${path}.minPromptChars`),
    maxPromptChars: optionalPositiveInteger(raw.maxPromptChars, `${path}.maxPromptChars`),
    purposeIncludes: optionalStringArray(raw.purposeIncludes, `${path}.purposeIncludes`)
  };
}

function readGitHub(value: unknown, workspaces: WorkspaceConfig[]): GitHubConfig {
  if (value === undefined || value === null) {
    return {
      enabled: false,
      commandPrefix: "/ai-dev-team",
      apiBaseUrl: "https://api.github.com",
      publishPullRequests: true,
      requireApprovalForWebhooks: true,
      branchPrefix: "ai-dev-team"
    };
  }
  const raw = expectRecord(value, "github");
  const defaultWorkspaceId = optionalString(raw.defaultWorkspaceId, "github.defaultWorkspaceId");
  if (defaultWorkspaceId && !workspaces.some((workspace) => workspace.id === defaultWorkspaceId)) {
    throw new Error(`config.github.defaultWorkspaceId references unknown workspace: ${defaultWorkspaceId}`);
  }
  return {
    enabled: optionalBoolean(raw.enabled, "github.enabled") ?? false,
    webhookSecretEnv: optionalString(raw.webhookSecretEnv, "github.webhookSecretEnv"),
    appIdEnv: optionalString(raw.appIdEnv, "github.appIdEnv"),
    privateKeyEnv: optionalString(raw.privateKeyEnv, "github.privateKeyEnv"),
    privateKeyFileEnv: optionalString(raw.privateKeyFileEnv, "github.privateKeyFileEnv"),
    defaultWorkspaceId,
    commandPrefix: optionalString(raw.commandPrefix, "github.commandPrefix") ?? "/ai-dev-team",
    tokenEnv: optionalString(raw.tokenEnv, "github.tokenEnv"),
    apiBaseUrl: optionalString(raw.apiBaseUrl, "github.apiBaseUrl") ?? "https://api.github.com",
    cloneRoot: optionalString(raw.cloneRoot, "github.cloneRoot"),
    publishPullRequests: optionalBoolean(raw.publishPullRequests, "github.publishPullRequests") ?? true,
    requireApprovalForWebhooks: optionalBoolean(raw.requireApprovalForWebhooks, "github.requireApprovalForWebhooks") ?? true,
    branchPrefix: optionalString(raw.branchPrefix, "github.branchPrefix") ?? "ai-dev-team"
  };
}

function readLoopEngineering(value: unknown): LoopEngineeringConfig {
  const defaults = defaultLoopEngineering();
  if (value === undefined || value === null) return defaults;
  const raw = expectRecord(value, "loopEngineering");
  const github = raw.github === undefined || raw.github === null ? {} : expectRecord(raw.github, "loopEngineering.github");
  const defaultsRaw = raw.defaults === undefined || raw.defaults === null ? {} : expectRecord(raw.defaults, "loopEngineering.defaults");
  const executorsRaw = raw.executors === undefined || raw.executors === null ? {} : expectRecord(raw.executors, "loopEngineering.executors");
  const stewardRaw = raw.repoInstructionSteward === undefined || raw.repoInstructionSteward === null
    ? {}
    : expectRecord(raw.repoInstructionSteward, "loopEngineering.repoInstructionSteward");
  const contextRaw = raw.context === undefined || raw.context === null ? {} : expectRecord(raw.context, "loopEngineering.context");
  const mfsRaw = contextRaw.mfs === undefined || contextRaw.mfs === null ? {} : expectRecord(contextRaw.mfs, "loopEngineering.context.mfs");
  const externalCommandRaw = executorsRaw.externalCommand === undefined || executorsRaw.externalCommand === null
    ? {}
    : expectRecord(executorsRaw.externalCommand, "loopEngineering.executors.externalCommand");
  const contextProvider = optionalString(contextRaw.provider, "loopEngineering.context.provider") ?? defaults.context.provider;
  if (contextProvider !== "builtin" && contextProvider !== "mfs" && contextProvider !== "both") {
    throw new Error("config.loopEngineering.context.provider must be one of builtin, mfs, both");
  }
  return {
    enabled: optionalBoolean(raw.enabled, "loopEngineering.enabled") ?? false,
    github: {
      organization: optionalString(github.organization, "loopEngineering.github.organization"),
      projectNumber: optionalPositiveInteger(github.projectNumber, "loopEngineering.github.projectNumber"),
      allowedRepos: optionalStringArray(github.allowedRepos, "loopEngineering.github.allowedRepos") ?? []
    },
    statuses: {
      ...defaults.statuses,
      ...optionalLoopStatusRecord(raw.statuses, "loopEngineering.statuses")
    },
    defaults: {
      specLevel: optionalLoopSpecLevel(defaultsRaw.specLevel, "loopEngineering.defaults.specLevel") ?? defaults.defaults.specLevel,
      executor: optionalLoopExecutorKind(defaultsRaw.executor, "loopEngineering.defaults.executor") ?? defaults.defaults.executor,
      agentProfile: optionalString(defaultsRaw.agentProfile, "loopEngineering.defaults.agentProfile") ?? defaults.defaults.agentProfile,
      humanGate: optionalLoopHumanGate(defaultsRaw.humanGate, "loopEngineering.defaults.humanGate") ?? defaults.defaults.humanGate,
      costCapUsd: optionalNullableNonNegativeNumber(defaultsRaw.costCapUsd, "loopEngineering.defaults.costCapUsd") ?? defaults.defaults.costCapUsd
    },
    executors: {
      internal: readEnabledBlock(executorsRaw.internal, "loopEngineering.executors.internal", defaults.executors.internal.enabled),
      mock: readEnabledBlock(executorsRaw.mock, "loopEngineering.executors.mock", defaults.executors.mock.enabled),
      externalCommand: {
        enabled: optionalBoolean(externalCommandRaw.enabled, "loopEngineering.executors.externalCommand.enabled") ?? defaults.executors.externalCommand.enabled,
        command: optionalString(externalCommandRaw.command, "loopEngineering.executors.externalCommand.command"),
        args: optionalStringArray(externalCommandRaw.args, "loopEngineering.executors.externalCommand.args") ?? []
      },
      codexSdk: readEnabledBlock(executorsRaw.codexSdk, "loopEngineering.executors.codexSdk", defaults.executors.codexSdk.enabled),
      claudeAgentSdk: readEnabledBlock(executorsRaw.claudeAgentSdk, "loopEngineering.executors.claudeAgentSdk", defaults.executors.claudeAgentSdk.enabled)
    },
    repoInstructionSteward: {
      enabled: optionalBoolean(stewardRaw.enabled, "loopEngineering.repoInstructionSteward.enabled") ?? defaults.repoInstructionSteward.enabled,
      defaultMode: optionalRepoInstructionMode(stewardRaw.defaultMode, "loopEngineering.repoInstructionSteward.defaultMode") ?? defaults.repoInstructionSteward.defaultMode,
      createPullRequests: optionalBoolean(stewardRaw.createPullRequests, "loopEngineering.repoInstructionSteward.createPullRequests") ?? defaults.repoInstructionSteward.createPullRequests
    },
    context: {
      provider: contextProvider,
      mfs: {
        enabled: optionalBoolean(mfsRaw.enabled, "loopEngineering.context.mfs.enabled") ?? defaults.context.mfs.enabled,
        serverUrl: optionalString(mfsRaw.serverUrl, "loopEngineering.context.mfs.serverUrl")
      }
    }
  };
}

function defaultLoopEngineering(): LoopEngineeringConfig {
  return {
    enabled: false,
    github: { allowedRepos: [] },
    statuses: {
      inbox: "Inbox",
      triage: "Triage",
      needsSpec: "Needs Spec",
      specReview: "Spec Review",
      readyForDev: "Ready for Dev",
      claimed: "Claimed by Agent",
      inProgress: "In Progress",
      prOpen: "PR Open",
      repair: "CI/Review Repair",
      humanReview: "Human Review",
      readyToMerge: "Ready to Merge",
      done: "Done",
      blocked: "Blocked",
      wontDo: "Won't Do"
    },
    defaults: {
      specLevel: "mini",
      executor: "internal",
      agentProfile: "default",
      humanGate: "before-dev",
      costCapUsd: 3
    },
    executors: {
      internal: { enabled: true },
      mock: { enabled: false },
      externalCommand: { enabled: false, args: [] },
      codexSdk: { enabled: false },
      claudeAgentSdk: { enabled: false }
    },
    repoInstructionSteward: {
      enabled: true,
      defaultMode: "import",
      createPullRequests: false
    },
    context: {
      provider: "builtin",
      mfs: { enabled: false }
    }
  };
}

function readEnabledBlock(value: unknown, path: string, defaultEnabled: boolean): { enabled: boolean } {
  if (value === undefined || value === null) return { enabled: defaultEnabled };
  const raw = expectRecord(value, path);
  return { enabled: optionalBoolean(raw.enabled, `${path}.enabled`) ?? defaultEnabled };
}


export function workspaceById(config: AppConfig, workspaceId: string): WorkspaceConfig {
  const workspace = config.workspaces.find((item) => item.id === workspaceId);
  if (workspace) return workspace;
  // The single working root (chat-first default) is held in config.workspaceRoot, not the
  // config.workspaces list, so follow-ups on a root-scoped job (continue session, promote, send
  // message) must resolve it here too - matching resolveJobWorkspace on the runner side.
  if (config.workspaceRoot && config.workspaceRoot.id === workspaceId) return config.workspaceRoot;
  throw new Error(`unknown workspace: ${workspaceId}`);
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`config.${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function expectString(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`config.${path} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`config.${path} must be a string`);
  return value.trim();
}

function optionalEnvBackedString(value: unknown, envValue: unknown, path: string): string | undefined {
  const fallback = optionalString(value, path);
  const envName = optionalString(envValue, `${path}Env`);
  if (!envName) return fallback;
  const resolved = process.env[envName]?.trim();
  return resolved || fallback;
}

function optionalNullableString(value: unknown, path: string): string | null | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new Error(`config.${path} must be a string or null`);
  return value.trim();
}

function optionalStringArray(value: unknown, path: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`config.${path} must be a string list`);
  return value.map((item, index) => expectString(item, `${path}[${index}]`));
}

function optionalExternalActionArray(value: unknown, path: string): ExternalAction[] | undefined {
  const items = optionalStringArray(value, path);
  if (!items) return undefined;
  return items.map((item, index) => {
    if (!(EXTERNAL_ACTIONS as readonly string[]).includes(item)) {
      throw new Error(`config.${path}[${index}] must be one of ${EXTERNAL_ACTIONS.join(", ")}`);
    }
    return item as ExternalAction;
  });
}

function optionalLoopStatusRecord(value: unknown, path: string): Record<string, LoopProjectStatus | string> | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = expectRecord(value, path);
  return Object.fromEntries(Object.entries(raw).map(([key, item]) => [key, expectString(item, `${path}.${key}`)]));
}

function optionalStringRecord(value: unknown, path: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = expectRecord(value, path);
  return Object.fromEntries(
    Object.entries(raw).map(([key, item]) => [key, expectString(item, `${path}.${key}`)])
  );
}

function normalizeSlashCommandName(value: string, path: string): string {
  const name = value.trim().replace(/^\//, "");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(name)) {
    throw new Error(`config.${path}.name must be a simple slash command name`);
  }
  return name;
}

function optionalPathArray(value: unknown, baseDir: string, path: string): string[] | undefined {
  const items = optionalStringArray(value, path);
  if (!items) return undefined;
  return items.map((item) => isAbsolute(item) ? item : resolve(baseDir, item));
}

function optionalThinkingLevel(value: unknown, path: string): RoleConfig["thinkingLevel"] {
  if (value === undefined || value === null || value === "") return undefined;
  const allowed = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`config.${path} must be one of ${allowed.join(", ")}`);
  }
  return value as RoleConfig["thinkingLevel"];
}

function optionalAgentKind(value: unknown, path: string): AgentKind | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const allowed = ["planner", "orchestrator", "worker", "reviewer", "tester"];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`config.${path} must be one of ${allowed.join(", ")}`);
  }
  return value as AgentKind;
}

function optionalTandemBuildMode(value: unknown, path: string): TandemBuildConfig["mode"] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const allowed = ["off", "policy_triggered", "model_triggered", "parallel_worktree", "patch_tournament", "protected_patch_tournament", "portfolio_tournament"];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`config.${path} must be one of ${allowed.join(", ")}`);
  }
  return value as TandemBuildConfig["mode"];
}

function optionalTandemCandidateExecution(value: unknown, path: string): TandemBuildConfig["candidateExecution"] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const allowed = ["enabled", "prompt_only", "adaptive"];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`config.${path} must be one of ${allowed.join(", ")}`);
  }
  return value as TandemBuildConfig["candidateExecution"];
}

function optionalFrontierGateMode(value: unknown, path: string): WorkflowProfileConfig["frontierGate"] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const allowed = ["off", "optional", "required"];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`config.${path} must be one of ${allowed.join(", ")}`);
  }
  return value as WorkflowProfileConfig["frontierGate"];
}

function optionalLoopSpecLevel(value: unknown, path: string): LoopSpecLevel | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const allowed = ["none", "mini", "full"];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`config.${path} must be one of ${allowed.join(", ")}`);
  }
  return value as LoopSpecLevel;
}

function optionalLoopExecutorKind(value: unknown, path: string): LoopExecutorKind | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const allowed = ["mock", "internal", "external-command", "codex-sdk", "claude-agent-sdk"];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`config.${path} must be one of ${allowed.join(", ")}`);
  }
  return value as LoopExecutorKind;
}

function optionalLoopHumanGate(value: unknown, path: string): LoopHumanGate | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const allowed = ["none", "before-dev", "before-pr", "before-merge"];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`config.${path} must be one of ${allowed.join(", ")}`);
  }
  return value as LoopHumanGate;
}

function optionalRepoInstructionMode(value: unknown, path: string): LoopEngineeringConfig["repoInstructionSteward"]["defaultMode"] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const allowed = ["copy", "symlink", "import"];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`config.${path} must be one of ${allowed.join(", ")}`);
  }
  return value as LoopEngineeringConfig["repoInstructionSteward"]["defaultMode"];
}

function optionalPositiveInteger(value: unknown, path: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`config.${path} must be a positive integer`);
  }
  return value;
}

function optionalNonNegativeInteger(value: unknown, path: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`config.${path} must be a non-negative integer`);
  }
  return value;
}

function optionalNullableNonNegativeInteger(value: unknown, path: string): number | null | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`config.${path} must be a non-negative integer or null`);
  }
  return value;
}

function optionalNullableNonNegativeNumber(value: unknown, path: string): number | null | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`config.${path} must be a non-negative number or null`);
  }
  return value;
}

function optionalNullableRate(value: unknown, path: string): number | null | undefined {
  const result = optionalNullableNonNegativeNumber(value, path);
  if (result !== undefined && result !== null && result > 1) {
    throw new Error(`config.${path} must be a number between 0 and 1 or null`);
  }
  return result;
}

function readPiResources(value: unknown, baseDir: string, path: string): PiResourcesConfig | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = expectRecord(value, path);
  return {
    extensions: optionalPathArray(raw.extensions, baseDir, `${path}.extensions`),
    skills: optionalPathArray(raw.skills, baseDir, `${path}.skills`),
    promptTemplates: optionalPathArray(raw.promptTemplates, baseDir, `${path}.promptTemplates`),
    themes: optionalPathArray(raw.themes, baseDir, `${path}.themes`),
    noExtensions: optionalBoolean(raw.noExtensions, `${path}.noExtensions`),
    noSkills: optionalBoolean(raw.noSkills, `${path}.noSkills`),
    noPromptTemplates: optionalBoolean(raw.noPromptTemplates, `${path}.noPromptTemplates`),
    noThemes: optionalBoolean(raw.noThemes, `${path}.noThemes`),
    noContextFiles: optionalBoolean(raw.noContextFiles, `${path}.noContextFiles`),
    appendSystemPrompt: optionalStringArray(raw.appendSystemPrompt, `${path}.appendSystemPrompt`)
  };
}

function optionalBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "boolean") throw new Error(`config.${path} must be a boolean`);
  return value;
}

function optionalRoleRef(value: unknown, roles: Record<RoleId, RoleConfig>, path: string): RoleId | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const role = expectRoleId(value, path);
  if (!roles[role]) throw new Error(`config.${path} references unknown role: ${role}`);
  return role;
}

function findRoleByKind(roles: Record<RoleId, RoleConfig>, kind: AgentKind): RoleId | undefined {
  return Object.values(roles).find((role) => role.kind === kind)?.id;
}

function expectRoleId(value: unknown, path: string): RoleId {
  const role = expectString(value, path);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(role)) {
    throw new Error(`config.${path} must be a simple role id`);
  }
  return role;
}
