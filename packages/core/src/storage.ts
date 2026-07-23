import { randomUUID } from "node:crypto";
import { type Approval, type ApprovalStatus, type ExternalAction, type GitHubInstallation, type GitHubRepository, type Job, type JobEvent, type JobStatus, type JobStep, type JobWithSteps, type NewApprovalInput, type NewJobInput, type RepoMemory, type QueuedUserMessage, type RoleId, type StepStatus, type WorkspaceConfig } from "./types.js";

export interface JobStore {
  createJob(input: NewJobInput, workspace: WorkspaceConfig, pipeline: RoleId[]): Promise<JobWithSteps>;
  createStep(jobId: string, role: RoleId): Promise<JobStep>;
  listJobs(limit?: number): Promise<JobWithSteps[]>;
  getJob(jobId: string): Promise<JobWithSteps | null>;
  claimNextJob(options?: ClaimNextJobOptions): Promise<JobWithSteps | null>;
  recoverInterruptedRunningJobs(options?: RecoverInterruptedJobsOptions): Promise<number>;
  updateJobStatus(jobId: string, status: JobStatus, options?: { currentStep?: RoleId | null; errorMessage?: string | null }): Promise<void>;
  transitionJobStatus(jobId: string, expectedStatus: JobStatus | readonly JobStatus[], status: JobStatus, options?: { currentStep?: RoleId | null; errorMessage?: string | null }): Promise<boolean>;
  updateStepStatus(stepId: string, status: StepStatus, options?: Partial<Pick<JobStep, "summary" | "errorMessage" | "sessionFile" | "modelProvider" | "modelName">>): Promise<void>;
  resetFailedJobForRetry(jobId: string, pipeline: RoleId[]): Promise<boolean>;
  createApproval(input: NewApprovalInput): Promise<Approval>;
  getOrCreatePendingActionApproval(input: NewApprovalInput & { action: ExternalAction }): Promise<{ approval: Approval; created: boolean }>;
  resolveActionApprovalById(approvalId: string, jobId: string, status: Exclude<ApprovalStatus, "pending">, decidedBy?: string | null, reason?: string | null): Promise<Approval | null>;
  resolveJobApprovalById(approvalId: string, jobId: string, status: Exclude<ApprovalStatus, "pending">, decidedBy?: string | null, reason?: string | null): Promise<Approval | null>;
  getApprovalById(approvalId: string, jobId: string): Promise<Approval | null>;
  getPendingApproval(jobId: string): Promise<Approval | null>;
  getApprovalForAction(jobId: string, action: ExternalAction): Promise<Approval | null>;
  upsertGitHubInstallation(input: Omit<GitHubInstallation, "createdAt" | "updatedAt">): Promise<void>;
  upsertGitHubRepository(input: Omit<GitHubRepository, "createdAt" | "updatedAt">): Promise<void>;
  listGitHubRepositories(): Promise<GitHubRepository[]>;
  getGitHubRepository(fullName: string): Promise<GitHubRepository | null>;
  appendEvent(input: NewEventInput): Promise<JobEvent>;
  listEvents(jobId: string, afterId?: number): Promise<JobEvent[]>;
  listRecentEvents(jobId: string, limit?: number): Promise<JobEvent[]>;
  listQueuedUserMessages(jobId: string, afterId?: number): Promise<QueuedUserMessage[]>;
  getRepoMemory(input: RepoMemoryQuery): Promise<RepoMemory | null>;
  saveRepoMemory(input: RepoMemoryInput): Promise<void>;
  close(): Promise<void>;
}

export interface ClaimNextJobOptions {
}

export interface RecoverInterruptedJobsOptions {
  reason?: string;
}

export interface NewEventInput {
  jobId: string;
  stepId?: string | null;
  role?: RoleId | null;
  type: string;
  message: string;
  payload?: Record<string, unknown>;
}

export interface RepoMemoryQuery {
  repoId: string;
}

export interface RepoMemoryInput {
  repoId: string;
  learnings: string;
}

export class InMemoryJobStore implements JobStore {
  private jobs = new Map<string, Job>();
  private steps = new Map<string, JobStep[]>();
  private events = new Map<string, JobEvent[]>();
  private approvals = new Map<string, Approval>();
  private githubInstallations = new Map<number, GitHubInstallation>();
  private githubRepositories = new Map<string, GitHubRepository>();
  private repoMemories = new Map<string, RepoMemory>();
  private eventId = 1;

  async createJob(input: NewJobInput, workspace: WorkspaceConfig, pipeline: RoleId[]): Promise<JobWithSteps> {
    const now = new Date().toISOString();
    const job: Job = {
      id: randomUUID(),
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      title: input.title.trim() || titleFromPrompt(input.prompt),
      prompt: input.prompt,
      mode: input.mode ?? "full",
      workflowProfile: input.workflowProfile?.trim() || null,
      status: input.status ?? "queued",
      currentStep: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now
    };
    const steps = pipeline.map((role) => newStep(job.id, role));
    this.jobs.set(job.id, job);
    this.steps.set(job.id, steps);
    this.events.set(job.id, []);
    await this.appendEvent({ jobId: job.id, type: "job.created", message: "Job queued", payload: { title: job.title } });
    return { job, steps };
  }

  async createStep(jobId: string, role: RoleId): Promise<JobStep> {
    const step = newStep(jobId, assertRoleId(role));
    const steps = this.steps.get(jobId) ?? [];
    steps.push(step);
    this.steps.set(jobId, steps);
    return step;
  }

  async listJobs(limit = 50): Promise<JobWithSteps[]> {
    return [...this.jobs.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, limit)
      .map((job) => ({ job, steps: this.steps.get(job.id) ?? [] }));
  }

  async getJob(jobId: string): Promise<JobWithSteps | null> {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return { job, steps: this.steps.get(job.id) ?? [] };
  }

  async claimNextJob(_options: ClaimNextJobOptions = {}): Promise<JobWithSteps | null> {
    const next = [...this.jobs.values()].find((job) => job.status === "queued");
    if (!next) return null;
    await this.updateJobStatus(next.id, "running");
    return this.getJob(next.id);
  }

  async recoverInterruptedRunningJobs(options: RecoverInterruptedJobsOptions = {}): Promise<number> {
    const reason = options.reason ?? "Runner restarted before the job completed; the job cannot be safely resumed.";
    const interrupted = [...this.jobs.values()].filter((job) => job.status === "running");
    for (const job of interrupted) {
      await this.updateJobStatus(job.id, "failed", { currentStep: null, errorMessage: reason });
      for (const step of this.steps.get(job.id) ?? []) {
        if (step.status === "running") {
          await this.updateStepStatus(step.id, "failed", { errorMessage: reason });
        }
      }
      await this.appendEvent({
        jobId: job.id,
        type: "runner.recovered_interrupted_job",
        message: "Runner marked interrupted job failed on startup",
        payload: { reason }
      });
    }
    return interrupted.length;
  }

  async updateJobStatus(jobId: string, status: JobStatus, options: { currentStep?: RoleId | null; errorMessage?: string | null } = {}): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;
    this.jobs.set(jobId, {
      ...job,
      status,
      currentStep: options.currentStep === undefined ? job.currentStep : options.currentStep,
      errorMessage: options.errorMessage === undefined ? job.errorMessage : options.errorMessage,
      updatedAt: new Date().toISOString()
    });
  }

  async transitionJobStatus(jobId: string, expectedStatus: JobStatus | readonly JobStatus[], status: JobStatus, options: { currentStep?: RoleId | null; errorMessage?: string | null } = {}): Promise<boolean> {
    const job = this.jobs.get(jobId);
    const expected = typeof expectedStatus === "string" ? [expectedStatus] : [...expectedStatus];
    if (!job || !expected.includes(job.status)) return false;
    this.jobs.set(jobId, {
      ...job,
      status,
      currentStep: options.currentStep === undefined ? job.currentStep : options.currentStep,
      errorMessage: options.errorMessage === undefined ? job.errorMessage : options.errorMessage,
      updatedAt: new Date().toISOString()
    });
    return true;
  }

  async updateStepStatus(stepId: string, status: StepStatus, options: Partial<Pick<JobStep, "summary" | "errorMessage" | "sessionFile" | "modelProvider" | "modelName">> = {}): Promise<void> {
    for (const [jobId, steps] of this.steps) {
      const index = steps.findIndex((step) => step.id === stepId);
      if (index === -1) continue;
      const existing = steps[index];
      const now = new Date().toISOString();
      steps[index] = {
        ...existing,
        status,
        summary: options.summary === undefined ? existing.summary : options.summary,
        errorMessage: options.errorMessage === undefined ? existing.errorMessage : options.errorMessage,
        sessionFile: options.sessionFile === undefined ? existing.sessionFile : options.sessionFile,
        modelProvider: options.modelProvider === undefined ? existing.modelProvider : options.modelProvider,
        modelName: options.modelName === undefined ? existing.modelName : options.modelName,
        startedAt: status === "running" ? now : existing.startedAt,
        completedAt: ["completed", "failed", "skipped", "aborted"].includes(status) ? now : existing.completedAt
      };
      this.steps.set(jobId, steps);
      return;
    }
  }

  async resetFailedJobForRetry(jobId: string, pipeline: RoleId[]): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "failed") return false;
    this.jobs.set(jobId, {
      ...job,
      status: "queued",
      currentStep: null,
      errorMessage: null,
      updatedAt: new Date().toISOString()
    });
    this.steps.set(jobId, pipeline.map((role) => newStep(jobId, role)));
    const decidedAt = new Date().toISOString();
    for (const [approvalId, approval] of this.approvals) {
      if (approval.jobId !== jobId || !approval.action || approval.status === "denied") continue;
      this.approvals.set(approvalId, {
        ...approval,
        status: "denied",
        decidedBy: "system:retry",
        reason: "Invalidated by failed-job retry",
        decidedAt
      });
    }
    return true;
  }

  async createApproval(input: NewApprovalInput): Promise<Approval> {
    const now = new Date().toISOString();
    const approval: Approval = {
      id: randomUUID(),
      jobId: input.jobId,
      status: "pending",
      source: input.source,
      action: input.action ?? null,
      externalId: input.externalId ?? null,
      requestedBy: input.requestedBy ?? null,
      decidedBy: null,
      reason: null,
      metadata: input.metadata ?? {},
      createdAt: now,
      decidedAt: null
    };
    this.approvals.set(approval.id, approval);
    return approval;
  }

  async getOrCreatePendingActionApproval(
    input: NewApprovalInput & { action: ExternalAction }
  ): Promise<{ approval: Approval; created: boolean }> {
    const existing = [...this.approvals.values()]
      .filter((approval) => approval.jobId === input.jobId && approval.action === input.action && approval.status === "pending")
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    if (existing) return { approval: existing, created: false };
    return { approval: await this.createApproval(input), created: true };
  }

  async resolveActionApprovalById(approvalId: string, jobId: string, status: Exclude<ApprovalStatus, "pending">, decidedBy: string | null = null, reason: string | null = null): Promise<Approval | null> {
    const approval = this.approvals.get(approvalId);
    const job = this.jobs.get(jobId);
    if (
      !approval
      || approval.jobId !== jobId
      || approval.status !== "pending"
      || !approval.action
      || !job
      || (status === "approved" && (job.status === "aborted" || job.status === "failed"))
    ) return null;
    const resolved = { ...approval, status, decidedBy, reason, decidedAt: new Date().toISOString() };
    this.approvals.set(approval.id, resolved);
    return resolved;
  }

  async resolveJobApprovalById(approvalId: string, jobId: string, status: Exclude<ApprovalStatus, "pending">, decidedBy: string | null = null, reason: string | null = null): Promise<Approval | null> {
    const approval = this.approvals.get(approvalId);
    const job = this.jobs.get(jobId);
    if (!approval || approval.jobId !== jobId || approval.status !== "pending" || approval.action || !job || job.status !== "pending_approval") {
      return null;
    }
    const decidedAt = new Date().toISOString();
    const resolved = { ...approval, status, decidedBy, reason, decidedAt };
    this.approvals.set(approval.id, resolved);
    this.jobs.set(jobId, {
      ...job,
      status: status === "approved" ? "queued" : "aborted",
      currentStep: null,
      errorMessage: status === "approved" ? null : reason,
      updatedAt: decidedAt
    });
    return resolved;
  }

  async getApprovalById(approvalId: string, jobId: string): Promise<Approval | null> {
    const approval = this.approvals.get(approvalId);
    return approval?.jobId === jobId ? approval : null;
  }

  async getPendingApproval(jobId: string): Promise<Approval | null> {
    return [...this.approvals.values()]
      .filter((item) => item.jobId === jobId && item.status === "pending")
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0] ?? null;
  }

  async getApprovalForAction(jobId: string, action: ExternalAction): Promise<Approval | null> {
    return [...this.approvals.values()]
      .filter((item) => item.jobId === jobId && item.action === action)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0] ?? null;
  }

  async upsertGitHubInstallation(input: Omit<GitHubInstallation, "createdAt" | "updatedAt">): Promise<void> {
    const now = new Date().toISOString();
    const existing = this.githubInstallations.get(input.installationId);
    this.githubInstallations.set(input.installationId, { ...input, createdAt: existing?.createdAt ?? now, updatedAt: now });
  }

  async upsertGitHubRepository(input: Omit<GitHubRepository, "createdAt" | "updatedAt">): Promise<void> {
    const now = new Date().toISOString();
    const existing = this.githubRepositories.get(input.fullName);
    this.githubRepositories.set(input.fullName, { ...input, createdAt: existing?.createdAt ?? now, updatedAt: now });
  }
  async listGitHubRepositories(): Promise<GitHubRepository[]> {
    return [...this.githubRepositories.values()].sort((left, right) => left.fullName.localeCompare(right.fullName));
  }


  async getGitHubRepository(fullName: string): Promise<GitHubRepository | null> {
    return this.githubRepositories.get(fullName) ?? null;
  }

  async appendEvent(input: NewEventInput): Promise<JobEvent> {
    const event: JobEvent = {
      id: this.eventId++,
      jobId: input.jobId,
      stepId: input.stepId ?? null,
      role: input.role ?? null,
      type: input.type,
      message: input.message,
      payload: input.payload ?? {},
      createdAt: new Date().toISOString()
    };
    const events = this.events.get(input.jobId) ?? [];
    events.push(event);
    this.events.set(input.jobId, events);
    return event;
  }

  async listEvents(jobId: string, afterId = 0): Promise<JobEvent[]> {
    return (this.events.get(jobId) ?? []).filter((event) => event.id > afterId);
  }

  async listRecentEvents(jobId: string, limit = 200): Promise<JobEvent[]> {
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(limit)));
    return (this.events.get(jobId) ?? []).slice(-safeLimit);
  }

  async listQueuedUserMessages(jobId: string, afterId = 0): Promise<QueuedUserMessage[]> {
    return (this.events.get(jobId) ?? [])
      .filter((event) => event.id > afterId && event.type === "user.message")
      .map((event) => ({ id: event.id, message: event.message, createdAt: event.createdAt }));
  }

  async getRepoMemory(input: RepoMemoryQuery): Promise<RepoMemory | null> {
    return this.repoMemories.get(input.repoId) ?? null;
  }

  async saveRepoMemory(input: RepoMemoryInput): Promise<void> {
    this.repoMemories.set(input.repoId, {
      repoId: input.repoId,
      learnings: input.learnings,
      updatedAt: new Date().toISOString()
    });
  }

  async close(): Promise<void> {
    return;
  }
}

export function titleFromPrompt(prompt: string): string {
  const line = prompt.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "Untitled task";
  return line.length > 80 ? `${line.slice(0, 77).trim()}...` : line;
}

function newStep(jobId: string, role: RoleId): JobStep {
  return {
    id: randomUUID(),
    jobId,
    role,
    status: "pending",
    modelProvider: null,
    modelName: null,
    sessionFile: null,
    summary: null,
    errorMessage: null,
    startedAt: null,
    completedAt: null
  };
}

export function assertRoleId(value: string): RoleId {
  if (!value.trim() || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(value)) {
    throw new Error(`invalid role: ${value}`);
  }
  return value;
}
