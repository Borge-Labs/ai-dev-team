import { join } from "node:path";
import type {
  AppConfig,
  JobWithSteps,
  LoopExecutorKind,
  LoopHumanGate,
  LoopRisk,
  LoopSpecLevel,
  LoopReadiness,
  WorkspaceConfig
} from "./types.js";
import type { JobStore } from "./storage.js";
import { redactSecrets } from "./loop-executor.js";

export interface LoopRunSource {
  kind: "github_issue" | "github_project_item";
  owner: string;
  repo: string;
  number: number;
  projectItemId?: string;
  url?: string;
}

export interface LoopTicketContext {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body?: string;
  labels?: string[];
  comments?: string[];
  project_fields?: Record<string, unknown>;
  projectFields?: Record<string, unknown>;
  url?: string;
}

export interface LoopSpecContext {
  spec_level?: LoopSpecLevel;
  specLevel?: LoopSpecLevel;
  status?: "draft" | "approved" | "implemented";
  risk?: LoopRisk;
  path?: string;
  body?: string;
  metadata?: Record<string, unknown>;
}

export interface LoopTriageContext {
  readiness?: LoopReadiness;
  spec_level?: LoopSpecLevel;
  specLevel?: LoopSpecLevel;
  risk?: LoopRisk;
  human_gate?: LoopHumanGate;
  humanGate?: LoopHumanGate;
  summary?: string;
  blockers?: string[];
  verification?: string[];
  acceptance_criteria?: string[];
  acceptanceCriteria?: string[];
}

export interface LoopRunRequest {
  source: LoopRunSource;
  ticket?: LoopTicketContext;
  spec?: LoopSpecContext | null;
  triage?: LoopTriageContext | null;
  executor?: LoopExecutorKind;
  agentProfile?: string;
  requestedBy?: string | null;
}

export interface LoopRun {
  id: string;
  source: LoopRunSource;
  sourceKey: string;
  jobId: string;
  executor: LoopExecutorKind;
  agentProfile: string;
  status: "claimed" | "in_progress" | "pr_open" | "repair" | "human_review" | "done" | "blocked";
}

export interface ExecutorProfile {
  id: string;
  executor: LoopExecutorKind;
  workflowProfile?: string | null;
  costCapUsd?: number | null;
  humanGate: LoopHumanGate;
}

export interface VerificationPlan {
  commands: Array<{ label: string; command: string; args: string[]; timeoutMs: number }>;
  required: boolean;
}

export interface RepairTrigger {
  kind: "ci_failure" | "review_comment" | "verification_failure";
  sourceUrl?: string;
  summary: string;
}

export type LoopRunCreateResult =
  | { status: "created"; created: true; job: JobWithSteps; sourceKey: string }
  | { status: "existing"; created: false; job: JobWithSteps; sourceKey: string }
  | { status: "blocked"; created: false; sourceKey: string; reason: string; blockers: string[] };

const ACTIVE_STATUSES = new Set(["pending_approval", "queued", "running"]);

export async function createLoopRunFromTicket(
  store: JobStore,
  config: AppConfig,
  request: LoopRunRequest
): Promise<LoopRunCreateResult> {
  const sourceKey = loopSourceKey(request.source);
  const active = await findActiveLoopRun(store, sourceKey);
  if (active) return { status: "existing", created: false, job: active, sourceKey };
  const fullName = `${request.source.owner}/${request.source.repo}`;
  if (!config.loopEngineering.github.allowedRepos.includes(fullName)) {
    return {
      status: "blocked",
      created: false,
      sourceKey,
      reason: "repository_not_allowed",
      blockers: [`Repository is not allowed for loop engineering: ${fullName}`]
    };
  }

  const effectiveHumanGate = humanGate(request, config.loopEngineering.defaults.humanGate);
  const gate = evaluateLoopGate(request, effectiveHumanGate);
  if (!gate.allowed) {
    return { status: "blocked", created: false, sourceKey, reason: gate.reason, blockers: gate.blockers };
  }

  const executor = request.executor ?? config.loopEngineering.defaults.executor;
  if (executor !== "internal") {
    return {
      status: "blocked",
      created: false,
      sourceKey,
      reason: "executor_not_integrated",
      blockers: [`Loop Engineering executor ${executor} is a reserved adapter boundary and is not integrated in this research release.`]
    };
  }
  if (!config.loopEngineering.executors.internal.enabled) {
    return {
      status: "blocked",
      created: false,
      sourceKey,
      reason: "executor_disabled",
      blockers: ["Loop Engineering internal executor is disabled by configuration."]
    };
  }
  const workspace = await workspaceForLoopSource(store, config, request.source);
  const agentProfile = request.agentProfile || config.loopEngineering.defaults.agentProfile;
  const workflowProfile = config.workflowProfiles.profiles[agentProfile] ? agentProfile : null;
  const prompt = buildLoopPromptPack(request, { executor, agentProfile, humanGate: gate.humanGate });
  const title = `${request.source.owner}/${request.source.repo}#${request.source.number} ${request.ticket?.title ?? "Loop ticket"}`;
  const job = await store.createJob({
    workspaceId: workspace.id,
    title,
    prompt,
    mode: "full",
    workflowProfile,
    status: gate.humanGate === "before-dev" ? "pending_approval" : "queued"
  }, workspace, config.pipeline);

  await store.appendEvent({
    jobId: job.job.id,
    type: "loop.source",
    message: `Source ticket ${sourceKey}`,
    payload: {
      sourceKey,
      source: request.source,
      ticketUrl: request.source.url ?? request.ticket?.url ?? null,
      requestedBy: request.requestedBy ?? null
    }
  });
  await store.appendEvent({
    jobId: job.job.id,
    type: "loop.spec",
    message: `Spec level: ${specLevel(request)}`,
    payload: {
      specLevel: specLevel(request),
      specStatus: request.spec?.status ?? null,
      specPath: request.spec?.path ?? null,
      risk: risk(request)
    }
  });
  await store.appendEvent({
    jobId: job.job.id,
    type: "loop.executor",
    message: `Executor: ${executor}`,
    payload: {
      executor,
      agentProfile,
      workflowProfile,
      humanGate: gate.humanGate
    }
  });
  await store.appendEvent({
    jobId: job.job.id,
    type: "loop.project_status",
    message: "Loop project status: Claimed by Agent",
    payload: {
      sourceKey,
      status: config.loopEngineering.statuses.claimed ?? "Claimed by Agent",
      projectItemId: request.source.projectItemId ?? null
    }
  });
  if (gate.humanGate === "before-dev") {
    await store.createApproval({
      jobId: job.job.id,
      source: "api",
      externalId: sourceKey,
      requestedBy: request.requestedBy ?? null,
      metadata: { source: "loop_engineering", sourceKey, humanGate: gate.humanGate }
    });
    await store.appendEvent({
      jobId: job.job.id,
      type: "approval.requested",
      message: "Loop ticket needs human approval before development.",
      payload: { source: "loop_engineering", sourceKey, humanGate: gate.humanGate }
    });
  }
  return { status: "created", created: true, job, sourceKey };
}

export async function findActiveLoopRun(store: JobStore, sourceKey: string): Promise<JobWithSteps | null> {
  const jobs = await store.listJobs(200);
  for (const job of jobs) {
    if (!ACTIVE_STATUSES.has(job.job.status)) continue;
    const events = await store.listEvents(job.job.id);
    if (events.some((event) => event.type === "loop.source" && event.payload.sourceKey === sourceKey)) {
      return job;
    }
  }
  return null;
}

export function loopSourceKey(source: LoopRunSource): string {
  return `${source.owner}/${source.repo}#${source.number}`;
}

export function buildLoopPromptPack(
  request: LoopRunRequest,
  options: { executor: LoopExecutorKind; agentProfile: string; humanGate: LoopHumanGate }
): string {
  const ticket = request.ticket;
  const parts = [
    "# Loop Engineering Ticket",
    "",
    `Source: ${loopSourceKey(request.source)}`,
    request.source.url ? `URL: ${request.source.url}` : "",
    `Executor: ${options.executor}`,
    `Agent profile: ${options.agentProfile}`,
    `Spec level: ${specLevel(request)}`,
    `Risk: ${risk(request)}`,
    `Human gate: ${options.humanGate}`,
    "",
    "## Issue",
    ticket?.title ? `Title: ${ticket.title}` : "",
    ticket?.body ? redactSecrets(ticket.body) : "",
    ticket?.labels?.length ? `Labels: ${ticket.labels.join(", ")}` : "",
    ticket?.comments?.length ? ["Comments:", ...ticket.comments.map((comment) => `- ${redactSecrets(comment)}`)].join("\n") : "",
    "",
    "## Project Fields",
    JSON.stringify(ticket?.projectFields ?? ticket?.project_fields ?? {}, null, 2),
    "",
    "## Spec",
    request.spec?.path ? `Path: ${request.spec.path}` : "",
    request.spec?.body ? redactSecrets(request.spec.body) : "No committed spec body was provided.",
    "",
    "## Acceptance Criteria",
    acceptanceCriteria(request).map((item) => `- ${item}`).join("\n"),
    "",
    "## Verification",
    (request.triage?.verification ?? ["Run the repository's normal verification commands."]).map((item) => `- ${item}`).join("\n"),
    "",
    "## Required Behavior",
    "- Bind all work, branch names, PRs and artifacts back to the source ticket.",
    "- Do not merge or deploy automatically.",
    "- Preserve repository AGENTS.md and CLAUDE.md instructions.",
    "- Link the pull request back to the source issue."
  ];
  return parts.filter(Boolean).join("\n");
}

function evaluateLoopGate(request: LoopRunRequest, effectiveHumanGate: LoopHumanGate): { allowed: boolean; reason: string; blockers: string[]; humanGate: LoopHumanGate } {
  const blockers = request.triage?.blockers ?? [];
  if (blockers.length) return { allowed: false, reason: "triage_blockers", blockers, humanGate: effectiveHumanGate };
  if (effectiveHumanGate === "before-pr" || effectiveHumanGate === "before-merge") {
    return {
      allowed: false,
      reason: "human_gate_not_implemented",
      blockers: [`Loop Engineering ${effectiveHumanGate} is not implemented in this research release; use before-dev or the global externalActions policy.`],
      humanGate: effectiveHumanGate
    };
  }
  const currentRisk = risk(request);
  const status = request.spec?.status ?? "";
  if ((currentRisk === "high" || currentRisk === "dangerous") && status !== "approved" && status !== "implemented") {
    return {
      allowed: false,
      reason: "high_risk_requires_approved_spec",
      blockers: ["High-risk loop tickets require an approved spec before an agent run."],
      humanGate: effectiveHumanGate
    };
  }
  return { allowed: true, reason: "", blockers: [], humanGate: effectiveHumanGate };
}

async function workspaceForLoopSource(store: JobStore, config: AppConfig, source: LoopRunSource): Promise<WorkspaceConfig> {
  const fullName = `${source.owner}/${source.repo}`;
  const repository = await store.getGitHubRepository(fullName);
  if (repository) {
    return {
      id: `github:${repository.fullName}`,
      label: repository.fullName,
      path: repository.cloneUrl,
      isolation: { ...config.workspaceIsolation, mode: "worktree" },
      source: {
        type: "github",
        repository: repository.fullName,
        cloneUrl: repository.cloneUrl,
        defaultBranch: repository.defaultBranch ?? undefined,
        installationId: repository.installationId,
        issueNumber: source.number
      }
    };
  }
  return {
    id: `github:${fullName}`,
    label: fullName,
    path: join(config.github.cloneRoot ?? "/tmp/ai-dev-team-github", fullName),
    isolation: { ...config.workspaceIsolation, mode: "worktree" },
    source: {
      type: "github",
      repository: fullName,
      cloneUrl: `https://github.com/${fullName}.git`,
      installationId: 0,
      issueNumber: source.number
    }
  };
}

function specLevel(request: LoopRunRequest): LoopSpecLevel {
  return request.triage?.specLevel ?? request.triage?.spec_level ?? request.spec?.specLevel ?? request.spec?.spec_level ?? "mini";
}

function risk(request: LoopRunRequest): LoopRisk {
  return request.triage?.risk ?? request.spec?.risk ?? "medium";
}

function humanGate(request: LoopRunRequest, fallback: LoopHumanGate): LoopHumanGate {
  return request.triage?.humanGate ?? request.triage?.human_gate ?? fallback;
}

function acceptanceCriteria(request: LoopRunRequest): string[] {
  return request.triage?.acceptanceCriteria ?? request.triage?.acceptance_criteria ?? [
    `The implementation satisfies ${loopSourceKey(request.source)} without unrelated changes.`
  ];
}
