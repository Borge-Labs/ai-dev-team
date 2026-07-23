export const DEFAULT_PIPELINE = ["planner", "orchestrator", "reviewer"] as const;
export type RoleId = string;

export const JOB_STATUSES = ["pending_approval", "queued", "running", "completed", "failed", "aborted"] as const;
export const JOB_MODES = ["chat", "full", "plan", "review", "test"] as const;
export type JobMode = (typeof JOB_MODES)[number];

export type JobStatus = (typeof JOB_STATUSES)[number];

export const STEP_STATUSES = ["pending", "running", "completed", "failed", "skipped", "aborted"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export type EngineMode = "mock" | "pi";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type AgentKind = "planner" | "orchestrator" | "worker" | "reviewer" | "tester";
export const EXTERNAL_ACTIONS = ["push_branch", "open_pull_request", "merge_pull_request", "deploy", "paid_action", "public_exposure"] as const;
export type ExternalAction = (typeof EXTERNAL_ACTIONS)[number];

export interface WorkspaceConfig {
  id: string;
  label: string;
  path: string;
  isolation?: WorkspaceIsolationConfig;
  instructionFiles?: string[];
  verification?: WorkspaceVerificationCommand[];
  verificationContainer?: WorkspaceVerificationContainer;
  visualVerification?: Partial<VisualVerificationConfig>;
  source?: WorkspaceSourceConfig;
}

/**
 * Runs deterministic verification inside a container with the workspace bind-mounted,
 * for repositories whose toolchain cannot run on the host (e.g. SWE-bench env images
 * with per-instance conda environments). The container only ever sees the agent's
 * workspace copy; the commands are whatever the runner already derives or the repro
 * stage wrote - no hidden test material is involved.
 */
export interface WorkspaceVerificationContainer {
  /** Container image with the prepared interpreter/toolchain. */
  image: string;
  /** One-time setup script run inside the container after the workspace is mounted (e.g. `pip install -e .`). */
  setup?: string;
  /** PATH for verification commands inside the container; defaults to the conda `testbed` env layout. */
  envPath?: string;
  /** Convention for deriving targeted test commands from touched files. */
  testStyle?: "pytest" | "django";
}

/**
 * Operator-declared deterministic verification command for a workspace. When configured,
 * these run instead of auto-detected build/test commands, so non-Node stacks (pytest,
 * cargo, go test, make) get an authoritative runner-observed signal.
 */
export interface WorkspaceVerificationCommand {
  label: string;
  command: string;
  args: string[];
  timeoutMs: number;
}

export type WorkspaceSourceConfig =
  | {
      type: "github";
      repository: string;
      cloneUrl: string;
      defaultBranch?: string;
      installationId: number;
      /** Immutable remote commit captured by the runner when it prepares a job worktree. */
      baseSha?: string;
      issueNumber?: number;
      pullRequestNumber?: number;
    };

export interface WorkspaceIsolationConfig {
  mode: "shared" | "worktree";
  root?: string;
  branchPrefix?: string;
  cleanup?: "never" | "on_success" | "always";
  subagents?: "shared" | "worktree";
}

export interface RoleConfig {
  id: RoleId;
  description?: string;
  kind?: AgentKind;
  provider: string;
  model: string;
  baseUrl?: string;
  baseUrlEnv?: string;
  apiKeyEnv?: string;
  tools?: string[];
  thinkingLevel?: ThinkingLevel;
  systemPromptPath: string;
  systemPrompt: string;
  pi?: PiResourcesConfig;
  mcpServers?: string[];
}

export interface PiResourcesConfig {
  extensions?: string[];
  skills?: string[];
  promptTemplates?: string[];
  themes?: string[];
  noExtensions?: boolean;
  noSkills?: boolean;
  noPromptTemplates?: boolean;
  noThemes?: boolean;
  noContextFiles?: boolean;
  appendSystemPrompt?: string[];
}

export interface VisualViewport {
  id: string;
  label: string;
  width: number;
  height: number;
}

export interface VisualVerificationConfig {
  enabled: boolean;
  /** Advisory by default; "required" makes capture failure block publishing. */
  mode: "advisory" | "required";
  /** Routes to capture; defaults to ["/"]. */
  routes: string[];
  /** Viewport presets. */
  viewports: VisualViewport[];
  /** Ready-check path: GET this URL until 2xx/3xx or timeout. Defaults to "/". */
  readyPath: string;
  /** Max ms to wait for server ready. Default 30_000. */
  readyTimeoutMs: number;
  /** Max ms per page capture. Default 30_000. */
  captureTimeoutMs: number;
  /** Explicit server command override. When set, auto-detection is skipped. */
  serverCommand?: { label: string; command: string; args: string[] };
  /** Base URL the dev server is expected on. Default "http://127.0.0.1". */
  baseUrl: string;
  /** Optional fixed port; otherwise an ephemeral free port is chosen. */
  port?: number;
  /** Artifacts root directory; defaults to `<workspace>/.ai-dev-team/visual`. */
  artifactsRoot?: string;
}

export interface WorkflowConfig {
  planner: RoleId;
  orchestrator: RoleId;
  reviewer: RoleId;
  tester?: RoleId;
  /**
   * Conversational role for the default chat entry point. A web prompt starts as a single
   * cheap chat turn (DeepSeek) that answers directly or emits an intent to escalate into
   * plan/build/review. Defaults to the orchestrator role when not configured.
   */
  chat?: RoleId;
  delegateAgents: RoleId[];
  maxDelegationsPerPass: number;
  maxReviewIterations: number;
  /**
   * When the review loop exhausts {@link maxReviewIterations} without a clean review, deliver the
   * best-effort artifact (completed-with-findings) instead of hard-failing - but only when the final
   * iteration had no deterministic/visual verification failure (the code is green; the model reviewer
   * just wants more, e.g. completeness on a large task). A hard verification failure still fails the
   * job so we never ship broken code. Defaults to true.
   */
  deliverBestEffortOnReviewExhaustion?: boolean;
  finalSmokeTest?: boolean;
  frontierGate?: WorkflowProfileConfig["frontierGate"];
  visualVerification?: VisualVerificationConfig;
  scout?: WorkflowScoutConfig;
  planning?: TandemPlanningConfig;
  build?: TandemBuildConfig;
  review?: TandemReviewConfig;
  reproTest?: ReproTestConfig;
  /**
   * Spec-derived acceptance-test stage. Greenfield/feature analogue of {@link reproTest}: a role
   * writes independent acceptance tests for the canonical behavior the task implies (using the
   * built API), git-excluded and joined into deterministic verification, so review can no longer
   * converge "clean" on the build's own (gap-dodging) green tests. Same shape as ReproTestConfig.
   */
  acceptanceTest?: ReproTestConfig;
}

/**
 * Reproduction-test-first workflow: before implementation, a role writes one failing test
 * that encodes its reading of the issue, the runner confirms it fails on the unpatched
 * code, and the test then joins deterministic verification so the repair loop targets the
 * intended behavior instead of whatever weaker checks happen to be visible.
 */
export interface ReproTestConfig {
  enabled: boolean;
  /** Role that writes the reproduction test. Defaults to the orchestrator. */
  role?: RoleId;
  /** Attempts to produce a test that actually fails on the unpatched code. */
  maxAttempts: number;
  timeoutMs: number;
  /** Test runner; the test file path(s) are appended as the final argument(s). */
  runner: { command: string; args: string[] };
  /**
   * Number of independent test samples to generate (acceptance stage only; repro ignores it).
   * >1 runs an ensemble: each sample is written by a fresh generation with a different emphasis,
   * each validated to run, and the union gates verification - so the union is comprehensive even
   * when any single draw is narrow. Defaults to 1.
   */
  samples?: number;
  /**
   * Workspace-relative path the repro test is written to. Must match what the runner can
   * execute (e.g. a .test.ts path for vitest, a .py path for pytest). Avoid dot-directories:
   * many test runners skip them during collection. For ensembles (samples>1) each sample is
   * written next to it with a numeric suffix.
   */
  path: string;
}

export interface WorkflowClassifierConfig {
  enabled: boolean;
  defaultProfile: string;
  profiles: Record<string, WorkflowProfileConfig>;
}

export interface WorkflowProfileConfig {
  id: string;
  description?: string;
  priority: number;
  match: WorkflowProfileMatchConfig;
  tandemPlanning: boolean;
  tandemReview: boolean;
  tandemBuild: TandemBuildConfig["mode"];
  frontierGate: "off" | "optional" | "required";
  humanApprovalRequired: boolean;
  maxReviewIterations: number;
  hardCapUsd: number | null;
  finalSmokeTest: boolean;
  riskLabels: string[];
}

export interface WorkflowProfileMatchConfig {
  promptIncludes: string[];
  minPromptChars?: number;
  maxPromptChars?: number;
}

export interface TandemPlanningConfig {
  enabled: boolean;
  primary: RoleId;
  partner?: RoleId;
  maxIterations: number;
  finalGate?: RoleId;
  finalGateMaxRetries: number;
}

export interface WorkflowScoutConfig {
  enabled: boolean;
  agents: RoleId[];
  maxAgents: number;
  synthesisRole?: RoleId;
  synthesisMaxChars: number;
}

export interface TandemBuildConfig {
  tandemRole?: RoleId;
  mode: "off" | "policy_triggered" | "model_triggered" | "parallel_worktree" | "patch_tournament" | "protected_patch_tournament" | "portfolio_tournament";
  candidateExecution: "enabled" | "prompt_only" | "adaptive";
  candidateRoles: RoleId[];
  candidateTimeoutMs?: number;
  judgeRole?: RoleId;
  policyPromptIncludes: string[];
  policyMinPromptChars: number;
  // Portfolio-tournament gate (mode: portfolio_tournament). The portfolio candidate+judge is a SERIAL
  // extra build pass after the primary, and ~90% of the time the judge keeps the primary anyway
  // (measured). Candidate wins cluster on long/ambiguous UI/feature prompts, never on short bounded
  // asks - so gate the pass on prompt ambiguity: run it when the prompt is long (>= chars) OR matches
  // a frontend/ambiguity keyword; skip the bounded majority. Both unset/empty => always-on (no gate),
  // preserving prior behavior for configs that don't opt in. Distinct from policyPromptIncludes (the
  // patch_tournament risk list), which must NOT gate this - bounded asks legitimately mention api/db.
  portfolioPolicyPromptIncludes?: string[];
  portfolioPolicyMinPromptChars?: number;
}

export type TandemReviewPartnerMode = "blocking" | "advisory";

export interface TandemReviewConfig {
  partner?: RoleId;
  partnerMode: TandemReviewPartnerMode;
  finalGate?: RoleId;
  finalGateMaxRetries: number;
}

export interface AppConfig {
  configPath: string;
  /**
   * The single directory the agent operates in. It holds the repositories as subfolders;
   * the agent reads/edits across any of them and can create fresh ones. There is no
   * per-session repo scope - work can span repos or start a brand-new one.
   */
  workspaceRoot: WorkspaceConfig;
  workspaces: WorkspaceConfig[];
  pipeline: RoleId[];
  roles: Record<RoleId, RoleConfig>;
  workflow: WorkflowConfig;
  workflowProfiles: WorkflowClassifierConfig;
  budget: BudgetConfig;
  workspaceIsolation: WorkspaceIsolationConfig;
  hooks: Record<string, HookCommandConfig[]>;
  memory: MemoryConfig;
  mcp: McpConfig;
  slashCommands: SlashCommandConfig[];
  routing: ModelRoutingConfig;
  github: GitHubConfig;
  loopEngineering: LoopEngineeringConfig;
  externalActions: ExternalActionPolicyConfig;
  toolPolicy: BenchmarkConfig["toolPolicy"];
  benchmark: BenchmarkConfig;
}

export interface BenchmarkConfig {
  enabled: boolean;
  disableProductSurfaces: boolean;
  toolPolicy: "strict" | "warn" | "off";
  persistentCrossTaskMemory: boolean;
  maxWallTimeMinutes: number | null;
  outputDirectory: string;
  totalBudgetUsd: number | null;
  maxContextTokensPerStep: number | null;
  maxOutputTokensPerStep: number | null;
  sampleSize: number | null;
  profiles: string[];
  frontierGates: boolean;
  budgets: BenchmarkBudgetsConfig;
  disabledForMicroEval: BenchmarkDisabledConfig;
  artifacts: BenchmarkArtifactsConfig;
}

export interface BenchmarkBudgetsConfig {
  smallJobHardCapUsd: number | null;
  standardJobHardCapUsd: number | null;
  hardJobHardCapUsd: number | null;
  frontierGateCapUsd: number | null;
  maxRepairLoops: number;
  maxTandemBuildTriggerRate: number | null;
  stopProfileIfAvgCostExceedsUsd: number | null;
  /**
   * One-time wall-cap extension (minutes) granted when the cap fires while the job is
   * mid-repair (runner observed a verification failure or a review-fix pass). Timeouts on
   * actively-repairing jobs are the largest recoverable loss bucket in benchmarks.
   */
  wallTimeRepairGraceMinutes: number;
  /** Fresh-workspace retries for instances that finished without pipeline.completed. */
  retryNonCompleted: number;
}

export interface BenchmarkDisabledConfig {
  tandemBuild: boolean;
  frontierGates: boolean;
  broadWebAccess: boolean;
  longHorizonRetries: boolean;
}

export interface BenchmarkArtifactsConfig {
  costLogging: boolean;
  eventLogging: boolean;
  patchExport: boolean;
  contextPackExport: boolean;
  officialEvalOutput: boolean;
}

export interface HookCommandConfig {
  command: string;
  timeoutSeconds: number;
  failureMode: "warn" | "fail";
}

export interface MemoryConfig {
  enabled: boolean;
  instructionFiles: string[];
  maxBytes: number;
  failurePatterns: string[];
}

export interface McpConfig {
  servers: Record<string, McpServerConfig>;
}

export interface McpServerConfig {
  id: string;
  url?: string;
  command?: string;
  args: string[];
  env: Record<string, string>;
  timeoutSeconds: number;
}

export interface SlashCommandConfig {
  name: string;
  description?: string;
  prompt: string;
}

export interface ModelRoutingConfig {
  rules: ModelRoutingRule[];
}

export interface ModelRoutingRule {
  name?: string;
  role?: RoleId;
  kind?: AgentKind;
  match?: {
    promptIncludes?: string[];
    minPromptChars?: number;
    maxPromptChars?: number;
    purposeIncludes?: string[];
  };
  provider: string;
  model: string;
  baseUrl?: string;
  baseUrlEnv?: string;
  apiKeyEnv?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface ExternalActionPolicyConfig {
  requireApproval: ExternalAction[];
  allowAutonomous: ExternalAction[];
}

export interface GitHubConfig {
  enabled: boolean;
  webhookSecretEnv?: string;
  appIdEnv?: string;
  privateKeyEnv?: string;
  privateKeyFileEnv?: string;
  defaultWorkspaceId?: string;
  commandPrefix: string;
  tokenEnv?: string;
  apiBaseUrl: string;
  cloneRoot?: string;
  publishPullRequests: boolean;
  requireApprovalForWebhooks: boolean;
  branchPrefix: string;
}

export type LoopSpecLevel = "none" | "mini" | "full";
export type LoopReadiness = "inbox" | "triage" | "needs_spec" | "spec_review" | "ready_for_dev" | "blocked";
export type LoopRisk = "low" | "medium" | "high" | "dangerous";
export type LoopHumanGate = "none" | "before-dev" | "before-pr" | "before-merge";
export type LoopProjectStatus =
  | "Inbox"
  | "Triage"
  | "Needs Spec"
  | "Spec Review"
  | "Ready for Dev"
  | "Claimed by Agent"
  | "In Progress"
  | "PR Open"
  | "CI/Review Repair"
  | "Human Review"
  | "Ready to Merge"
  | "Done"
  | "Blocked"
  | "Won't Do";

export type LoopExecutorKind = "mock" | "internal" | "external-command" | "codex-sdk" | "claude-agent-sdk";

export interface LoopEngineeringConfig {
  enabled: boolean;
  github: {
    organization?: string;
    projectNumber?: number;
    allowedRepos: string[];
  };
  statuses: Record<string, LoopProjectStatus | string>;
  defaults: {
    specLevel: LoopSpecLevel;
    executor: LoopExecutorKind;
    agentProfile: string;
    humanGate: LoopHumanGate;
    costCapUsd: number | null;
  };
  executors: {
    internal: { enabled: boolean };
    mock: { enabled: boolean };
    externalCommand: { enabled: boolean; command?: string; args: string[] };
    codexSdk: { enabled: boolean };
    claudeAgentSdk: { enabled: boolean };
  };
  repoInstructionSteward: {
    enabled: boolean;
    defaultMode: "copy" | "symlink" | "import";
    createPullRequests: boolean;
  };
  context: {
    provider: "builtin" | "mfs" | "both";
    mfs: { enabled: boolean; serverUrl?: string };
  };
}

export interface BudgetConfig {
  jobSoftCapUsd: number | null;
  jobHardCapUsd: number | null;
}

export interface Job {
  id: string;
  workspaceId: string;
  workspacePath: string;
  title: string;
  prompt: string;
  mode: JobMode;
  workflowProfile: string | null;
  status: JobStatus;
  currentStep: RoleId | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobStep {
  id: string;
  jobId: string;
  role: RoleId;
  status: StepStatus;
  modelProvider: string | null;
  modelName: string | null;
  sessionFile: string | null;
  summary: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface JobEvent {
  id: number;
  jobId: string;
  stepId: string | null;
  role: RoleId | null;
  type: string;
  message: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface JobWithSteps {
  job: Job;
  steps: JobStep[];
  events?: JobEvent[];
}

export interface NewJobInput {
  workspaceId: string;
  title: string;
  prompt: string;
  mode?: JobMode;
  workflowProfile?: string | null;
  status?: JobStatus;
}

export type ApprovalStatus = "pending" | "approved" | "denied";

export interface Approval {
  id: string;
  jobId: string;
  status: ApprovalStatus;
  source: "ai_team" | "github" | "web" | "api";
  action: ExternalAction | null;
  externalId: string | null;
  requestedBy: string | null;
  decidedBy: string | null;
  reason: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  decidedAt: string | null;
}

export interface NewApprovalInput {
  jobId: string;
  source: Approval["source"];
  action?: ExternalAction | null;
  externalId?: string | null;
  requestedBy?: string | null;
  metadata?: Record<string, unknown>;
}

export interface GitHubInstallation {
  installationId: number;
  accountLogin: string;
  accountType: string;
  appSlug: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GitHubRepository {
  repositoryId: number;
  installationId: number;
  fullName: string;
  private: boolean;
  defaultBranch: string | null;
  cloneUrl: string;
  htmlUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EngineRunInput {
  job: Job;
  step: JobStep;
  role: RoleId;
  roleConfig: RoleConfig;
  workspace: WorkspaceConfig;
  prompt: string;
  purpose?: string;
  context: PipelineContext;
  getQueuedUserMessages?: () => Promise<QueuedUserMessage[]>;
  delegateAgents?: DelegateAgentInfo[];
  runDelegation?: (request: DelegationRequest) => Promise<EngineRunResult>;
  mcpServers?: McpServerConfig[];
  toolPolicy?: BenchmarkConfig["toolPolicy"];
  abortSignal?: AbortSignal;
}

export interface EngineEvent {
  type: string;
  message: string;
  payload?: Record<string, unknown>;
}

export interface EngineRunResult {
  summary: string;
  sessionFile?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalCostUsd?: number;
  };
}

export type BudgetStatus = "under_soft_cap" | "over_soft_cap" | "over_hard_cap";

export interface ModelUsageMetric {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  stepCount: number;
  usageUnavailableCount: number;
}

export interface PipelineMetrics {
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  stepCount: number;
  usageUnavailableCount: number;
  delegateCount: number;
  toolEventCount: number;
  messageEventCount: number;
  budgetStatus: BudgetStatus;
  models: Record<string, ModelUsageMetric>;
}

export type PipelineVerificationStatus = "not_run" | "skipped" | "passed" | "failed";

export interface PipelineVerificationCommandResult {
  label: string;
  command: string;
  /**
   * environment_skipped marks a test command that could not produce evidence about the
   * patch (import/collection failure of the surrounding environment); it is neither a
   * green nor a red signal and must not trigger repair loops.
   */
  status: "passed" | "failed" | "environment_skipped";
  durationMs: number;
}

export interface PipelineVerificationSummary {
  status: PipelineVerificationStatus;
  iteration: number | null;
  runnerObserved: true;
  commands: PipelineVerificationCommandResult[];
  summary: string;
  failedCommand?: string;
}

export interface CodingEngine {
  run(input: EngineRunInput): AsyncGenerator<EngineEvent, EngineRunResult, void>;
  abort?(sessionId: string): Promise<void>;
}

export interface PipelineContext {
  originalPrompt: string;
  outputs: Partial<Record<RoleId, string>>;
  history: AgentRunRecord[];
  delegations: DelegationRunRecord[];
  reviewIterations: number;
  lastUserMessageId: number;
  projectMemory: string;
  repoMemory: string;
  metrics: PipelineMetrics;
  /** Frozen body of the planner's acceptance-risk-test-plan artifact, when planning ran. Anchors
   * the spec-derived acceptance-test stage to the planner's enumerated acceptance criteria so its
   * coverage is comprehensive and consistent rather than improvised per run. */
  acceptancePlan?: string | null;
  verification: PipelineVerificationSummary | null;
  /** Validated reproduction test (failing on unpatched code) joined into verification. */
  reproTest?: { path: string; command: WorkspaceVerificationCommand } | null;
  /** Spec-derived acceptance tests (independent of the build's own tests) joined into verification. */
  acceptanceTest?: { path: string; command: WorkspaceVerificationCommand } | null;
  /** Visual verification stage result. */
  visualVerification?: { status: "passed" | "skipped" | "failed"; summary: string; artifactCount: number } | null;
}

export interface RepoMemory {
  repoId: string;
  learnings: string;
  updatedAt: string;
}

export interface AgentRunRecord {
  role: RoleId;
  purpose: string;
  summary: string;
}

export interface DelegationRequest {
  agent: RoleId;
  task: string;
  reason?: string;
}

export interface DelegationRunRecord extends DelegationRequest {
  summary: string;
}

export interface DelegateAgentInfo {
  id: RoleId;
  description?: string;
  provider: string;
  model: string;
}

export interface QueuedUserMessage {
  id: number;
  message: string;
  createdAt: string;
}
