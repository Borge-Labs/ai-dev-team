import { randomUUID } from "node:crypto";
import pg from "pg";
import { type Approval, type ApprovalStatus, type ExternalAction, type GitHubInstallation, type GitHubRepository, type Job, type JobEvent, type JobStatus, type JobStep, type JobWithSteps, type NewApprovalInput, type NewJobInput, type RepoMemory, type QueuedUserMessage, type RoleId, type StepStatus, type WorkspaceConfig } from "./types.js";
import { type ClaimNextJobOptions, type JobStore, type NewEventInput, type RecoverInterruptedJobsOptions, type RepoMemoryInput, type RepoMemoryQuery, titleFromPrompt } from "./storage.js";

const { Pool } = pg;

export class PostgresJobStore implements JobStore {
  private pool: pg.Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl });
  }

  async init(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock(hashtext('ai_dev_team_schema_init'))");
      await client.query(SCHEMA_SQL);
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext('ai_dev_team_schema_init'))").catch(() => undefined);
      client.release();
    }
  }

  async createJob(input: NewJobInput, workspace: WorkspaceConfig, pipeline: RoleId[]): Promise<JobWithSteps> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const jobResult = await client.query(
        `
        INSERT INTO jobs (workspace_id, workspace_path, title, prompt, mode, workflow_profile, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING *
        `,
        [
          workspace.id,
          workspace.path,
          input.title.trim() || titleFromPrompt(input.prompt),
          input.prompt,
          input.mode ?? "full",
          input.workflowProfile?.trim() || null,
          input.status ?? "queued"
        ]
      );
      const job = rowToJob(jobResult.rows[0]);
      for (const role of pipeline) {
        await client.query(
          "INSERT INTO job_steps (job_id, role, status) VALUES ($1, $2, 'pending')",
          [job.id, role]
        );
      }
      await client.query(
        "INSERT INTO job_events (job_id, type, message, payload) VALUES ($1, 'job.created', 'Job queued', $2::jsonb)",
        [job.id, JSON.stringify({ title: job.title })]
      );
      await client.query("COMMIT");
      return (await this.getJob(job.id)) as JobWithSteps;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createStep(jobId: string, role: RoleId): Promise<JobStep> {
    const result = await this.pool.query(
      "INSERT INTO job_steps (job_id, role, status) VALUES ($1, $2, 'pending') RETURNING *",
      [jobId, role]
    );
    return rowToStep(result.rows[0]);
  }

  async listJobs(limit = 50): Promise<JobWithSteps[]> {
    const result = await this.pool.query("SELECT * FROM jobs ORDER BY created_at DESC LIMIT $1", [limit]);
    const jobs = result.rows.map(rowToJob);
    return Promise.all(jobs.map(async (job) => ({ job, steps: await this.stepsForJob(job.id) })));
  }

  async getJob(jobId: string): Promise<JobWithSteps | null> {
    const result = await this.pool.query("SELECT * FROM jobs WHERE id = $1", [jobId]);
    if (!result.rowCount) return null;
    return {
      job: rowToJob(result.rows[0]),
      steps: await this.stepsForJob(jobId)
    };
  }

  async claimNextJob(_options: ClaimNextJobOptions = {}): Promise<JobWithSteps | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `
        SELECT * FROM jobs
        WHERE status = 'queued'
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
        `
      );
      if (!result.rowCount) {
        await client.query("COMMIT");
        return null;
      }
      const job = rowToJob(result.rows[0]);
      await client.query("UPDATE jobs SET status = 'running', updated_at = now() WHERE id = $1", [job.id]);
      await client.query(
        "INSERT INTO job_events (job_id, type, message, payload) VALUES ($1, 'job.claimed', 'Runner claimed job', '{}'::jsonb)",
        [job.id]
      );
      await client.query("COMMIT");
      return this.getJob(job.id);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async recoverInterruptedRunningJobs(options: RecoverInterruptedJobsOptions = {}): Promise<number> {
    const reason = options.reason ?? "Runner restarted before the job completed; the job cannot be safely resumed.";
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `
        UPDATE jobs
        SET status = 'failed',
            current_step = NULL,
            error_message = $1,
            updated_at = now()
        WHERE status = 'running'
        RETURNING id
        `,
        [reason]
      );
      const jobIds = result.rows.map((row) => String(row.id));
      if (jobIds.length) {
        await client.query(
          `
          UPDATE job_steps
          SET status = 'failed',
              error_message = $2,
              completed_at = now()
          WHERE job_id = ANY($1::uuid[])
            AND status = 'running'
          `,
          [jobIds, reason]
        );
        await client.query(
          `
          INSERT INTO job_events (job_id, type, message, payload)
          SELECT
            unnest($1::uuid[]),
            'runner.recovered_interrupted_job',
            'Runner marked interrupted job failed on startup',
            $2::jsonb
          `,
          [jobIds, JSON.stringify({ reason })]
        );
      }
      await client.query("COMMIT");
      return jobIds.length;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async updateJobStatus(jobId: string, status: JobStatus, options: { currentStep?: RoleId | null; errorMessage?: string | null } = {}): Promise<void> {
    await this.pool.query(
      `
      UPDATE jobs
      SET status = $2,
          current_step = CASE WHEN $3 THEN $4 ELSE current_step END,
          error_message = CASE WHEN $5 THEN $6 ELSE error_message END,
          updated_at = now()
      WHERE id = $1
      `,
      [
        jobId,
        status,
        options.currentStep !== undefined,
        options.currentStep ?? null,
        options.errorMessage !== undefined,
        options.errorMessage ?? null
      ]
    );
  }

  async transitionJobStatus(jobId: string, expectedStatus: JobStatus | readonly JobStatus[], status: JobStatus, options: { currentStep?: RoleId | null; errorMessage?: string | null } = {}): Promise<boolean> {
    const expected = typeof expectedStatus === "string" ? [expectedStatus] : [...expectedStatus];
    const result = await this.pool.query(
      `
      UPDATE jobs
      SET status = $3,
          current_step = CASE WHEN $4 THEN $5 ELSE current_step END,
          error_message = CASE WHEN $6 THEN $7 ELSE error_message END,
          updated_at = now()
      WHERE id = $1 AND status = ANY($2::text[])
      `,
      [
        jobId,
        expected,
        status,
        options.currentStep !== undefined,
        options.currentStep ?? null,
        options.errorMessage !== undefined,
        options.errorMessage ?? null
      ]
    );
    return Boolean(result.rowCount);
  }

  async updateStepStatus(stepId: string, status: StepStatus, options: Partial<Pick<JobStep, "summary" | "errorMessage" | "sessionFile" | "modelProvider" | "modelName">> = {}): Promise<void> {
    await this.pool.query(
      `
      UPDATE job_steps
      SET status = $2,
          summary = COALESCE($3, summary),
          error_message = $4,
          session_file = COALESCE($5, session_file),
          model_provider = COALESCE($6, model_provider),
          model_name = COALESCE($7, model_name),
          started_at = CASE WHEN $2 = 'running' THEN now() ELSE started_at END,
          completed_at = CASE WHEN $2 IN ('completed', 'failed', 'skipped', 'aborted') THEN now() ELSE completed_at END
      WHERE id = $1
      `,
      [
        stepId,
        status,
        options.summary ?? null,
        options.errorMessage ?? null,
        options.sessionFile ?? null,
        options.modelProvider ?? null,
        options.modelName ?? null
      ]
    );
  }

  async resetFailedJobForRetry(jobId: string, pipeline: RoleId[]): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const transitioned = await client.query(
        "UPDATE jobs SET status = 'queued', current_step = NULL, error_message = NULL, updated_at = now() WHERE id = $1 AND status = 'failed' RETURNING id",
        [jobId]
      );
      if (!transitioned.rowCount) {
        await client.query("ROLLBACK");
        return false;
      }
      await client.query(
        `
        UPDATE approvals
        SET status = 'denied',
            decided_by = 'system:retry',
            reason = 'Invalidated by failed-job retry',
            decided_at = now()
        WHERE job_id = $1 AND action IS NOT NULL AND status IN ('pending', 'approved')
        `,
        [jobId]
      );
      await client.query("DELETE FROM job_steps WHERE job_id = $1", [jobId]);
      for (const role of pipeline) {
        await client.query(
          "INSERT INTO job_steps (job_id, role, status) VALUES ($1, $2, 'pending')",
          [jobId, role]
        );
      }
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createApproval(input: NewApprovalInput): Promise<Approval> {
    const result = await this.pool.query(
      `
      INSERT INTO approvals (job_id, status, source, action, external_id, requested_by, metadata)
      VALUES ($1, 'pending', $2, $3, $4, $5, $6::jsonb)
      RETURNING *
      `,
      [input.jobId, input.source, input.action ?? null, input.externalId ?? null, input.requestedBy ?? null, JSON.stringify(input.metadata ?? {})]
    );
    return rowToApproval(result.rows[0]);
  }

  async getOrCreatePendingActionApproval(
    input: NewApprovalInput & { action: ExternalAction }
  ): Promise<{ approval: Approval; created: boolean }> {
    const proposedId = randomUUID();
    const result = await this.pool.query(
      `
      INSERT INTO approvals (id, job_id, status, source, action, external_id, requested_by, metadata)
      VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7::jsonb)
      ON CONFLICT (job_id, action) WHERE action IS NOT NULL AND status = 'pending'
      DO UPDATE SET job_id = EXCLUDED.job_id
      RETURNING *
      `,
      [
        proposedId,
        input.jobId,
        input.source,
        input.action,
        input.externalId ?? null,
        input.requestedBy ?? null,
        JSON.stringify(input.metadata ?? {})
      ]
    );
    const approval = rowToApproval(result.rows[0]);
    return { approval, created: approval.id === proposedId };
  }

  async resolveActionApprovalById(approvalId: string, jobId: string, status: Exclude<ApprovalStatus, "pending">, decidedBy: string | null = null, reason: string | null = null): Promise<Approval | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const eligible = await client.query(
        `
        SELECT approvals.*, jobs.status AS job_status
        FROM approvals
        JOIN jobs ON jobs.id = approvals.job_id
        WHERE approvals.id = $1
          AND approvals.job_id = $2
          AND approvals.status = 'pending'
          AND approvals.action IS NOT NULL
        FOR UPDATE OF approvals, jobs
        `,
        [approvalId, jobId]
      );
      const row = eligible.rows[0] as Record<string, unknown> | undefined;
      if (!row || (status === "approved" && (row.job_status === "aborted" || row.job_status === "failed"))) {
        await client.query("ROLLBACK");
        return null;
      }
      const result = await client.query(
        `
        UPDATE approvals
        SET status = $3,
            decided_by = $4,
            reason = $5,
            decided_at = now()
        WHERE id = $1 AND job_id = $2 AND status = 'pending' AND action IS NOT NULL
        RETURNING *
        `,
        [approvalId, jobId, status, decidedBy, reason]
      );
      if (!result.rowCount) {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query("COMMIT");
      return rowToApproval(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async resolveJobApprovalById(approvalId: string, jobId: string, status: Exclude<ApprovalStatus, "pending">, decidedBy: string | null = null, reason: string | null = null): Promise<Approval | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const eligible = await client.query(
        `
        SELECT approvals.*
        FROM approvals
        JOIN jobs ON jobs.id = approvals.job_id
        WHERE approvals.id = $1
          AND approvals.job_id = $2
          AND approvals.status = 'pending'
          AND approvals.action IS NULL
          AND jobs.status = 'pending_approval'
        FOR UPDATE OF approvals, jobs
        `,
        [approvalId, jobId]
      );
      if (!eligible.rowCount) {
        await client.query("ROLLBACK");
        return null;
      }
      const approvalResult = await client.query(
        `
        UPDATE approvals
        SET status = $3,
            decided_by = $4,
            reason = $5,
            decided_at = now()
        WHERE id = $1 AND job_id = $2 AND status = 'pending' AND action IS NULL
        RETURNING *
        `,
        [approvalId, jobId, status, decidedBy, reason]
      );
      const jobResult = await client.query(
        `
        UPDATE jobs
        SET status = $2,
            current_step = NULL,
            error_message = $3,
            updated_at = now()
        WHERE id = $1 AND status = 'pending_approval'
        `,
        [jobId, status === "approved" ? "queued" : "aborted", status === "approved" ? null : reason]
      );
      if (!approvalResult.rowCount || !jobResult.rowCount) {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query("COMMIT");
      return rowToApproval(approvalResult.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getApprovalById(approvalId: string, jobId: string): Promise<Approval | null> {
    const result = await this.pool.query(
      "SELECT * FROM approvals WHERE id = $1 AND job_id = $2 LIMIT 1",
      [approvalId, jobId]
    );
    return result.rowCount ? rowToApproval(result.rows[0]) : null;
  }

  async getPendingApproval(jobId: string): Promise<Approval | null> {
    const result = await this.pool.query(
      "SELECT * FROM approvals WHERE job_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
      [jobId]
    );
    return result.rowCount ? rowToApproval(result.rows[0]) : null;
  }

  async getApprovalForAction(jobId: string, action: ExternalAction): Promise<Approval | null> {
    const result = await this.pool.query(
      "SELECT * FROM approvals WHERE job_id = $1 AND action = $2 ORDER BY created_at DESC LIMIT 1",
      [jobId, action]
    );
    return result.rowCount ? rowToApproval(result.rows[0]) : null;
  }

  async upsertGitHubInstallation(input: Omit<GitHubInstallation, "createdAt" | "updatedAt">): Promise<void> {
    await this.pool.query(
      `
      INSERT INTO github_installations (installation_id, account_login, account_type, app_slug)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (installation_id) DO UPDATE SET
        account_login = EXCLUDED.account_login,
        account_type = EXCLUDED.account_type,
        app_slug = EXCLUDED.app_slug,
        updated_at = now()
      `,
      [input.installationId, input.accountLogin, input.accountType, input.appSlug]
    );
  }

  async upsertGitHubRepository(input: Omit<GitHubRepository, "createdAt" | "updatedAt">): Promise<void> {
    await this.pool.query(
      `
      INSERT INTO github_repositories (repository_id, installation_id, full_name, private, default_branch, clone_url, html_url)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (repository_id) DO UPDATE SET
        installation_id = EXCLUDED.installation_id,
        full_name = EXCLUDED.full_name,
        private = EXCLUDED.private,
        default_branch = EXCLUDED.default_branch,
        clone_url = EXCLUDED.clone_url,
        html_url = EXCLUDED.html_url,
        updated_at = now()
      `,
      [input.repositoryId, input.installationId, input.fullName, input.private, input.defaultBranch, input.cloneUrl, input.htmlUrl]
    );
  }

  async getGitHubRepository(fullName: string): Promise<GitHubRepository | null> {
    const result = await this.pool.query("SELECT * FROM github_repositories WHERE full_name = $1 LIMIT 1", [fullName]);
    return result.rowCount ? rowToGitHubRepository(result.rows[0]) : null;
  }
  async listGitHubRepositories(): Promise<GitHubRepository[]> {
    const result = await this.pool.query("SELECT * FROM github_repositories ORDER BY full_name ASC");
    return result.rows.map(rowToGitHubRepository);
  }


  async appendEvent(input: NewEventInput): Promise<JobEvent> {
    const result = await this.pool.query(
      `
      INSERT INTO job_events (job_id, step_id, role, type, message, payload)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb)
      RETURNING *
      `,
      [
        input.jobId,
        input.stepId ?? null,
        input.role ?? null,
        input.type,
        input.message,
        JSON.stringify(input.payload ?? {})
      ]
    );
    return rowToEvent(result.rows[0]);
  }

  async listEvents(jobId: string, afterId = 0): Promise<JobEvent[]> {
    const result = await this.pool.query(
      "SELECT * FROM job_events WHERE job_id = $1 AND id > $2 ORDER BY id ASC LIMIT 200",
      [jobId, afterId]
    );
    return result.rows.map(rowToEvent);
  }

  async listRecentEvents(jobId: string, limit = 200): Promise<JobEvent[]> {
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const result = await this.pool.query(
      `
      SELECT * FROM (
        SELECT *
        FROM job_events
        WHERE job_id = $1
        ORDER BY id DESC
        LIMIT $2
      ) recent_events
      ORDER BY id ASC
      `,
      [jobId, safeLimit]
    );
    return result.rows.map(rowToEvent);
  }

  async listQueuedUserMessages(jobId: string, afterId = 0): Promise<QueuedUserMessage[]> {
    const result = await this.pool.query(
      `
      SELECT id, message, created_at
      FROM job_events
      WHERE job_id = $1 AND id > $2 AND type = 'user.message'
      ORDER BY id ASC
      LIMIT 50
      `,
      [jobId, afterId]
    );
    return result.rows.map((row) => ({
      id: Number(row.id),
      message: String(row.message),
      createdAt: dateString(row.created_at)
    }));
  }

  async getRepoMemory(input: RepoMemoryQuery): Promise<RepoMemory | null> {
    const result = await this.pool.query("SELECT * FROM repo_memories WHERE repo_id = $1", [input.repoId]);
    const row = result.rows[0];
    return row ? { repoId: String(row.repo_id), learnings: String(row.learnings), updatedAt: new Date(row.updated_at as string).toISOString() } : null;
  }

  async saveRepoMemory(input: RepoMemoryInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO repo_memories (repo_id, learnings, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (repo_id) DO UPDATE SET learnings = EXCLUDED.learnings, updated_at = now()`,
      [input.repoId, input.learnings]
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }


  private async stepsForJob(jobId: string): Promise<JobStep[]> {
    const result = await this.pool.query("SELECT * FROM job_steps WHERE job_id = $1 ORDER BY created_at ASC", [jobId]);
    return result.rows.map(rowToStep);
  }
}

const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id text NOT NULL,
  workspace_path text NOT NULL,
  title text NOT NULL,
  prompt text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending_approval', 'queued', 'running', 'completed', 'failed', 'aborted')),
  mode text NOT NULL DEFAULT 'full' CHECK (mode IN ('chat', 'full', 'plan', 'review', 'test')),
  workflow_profile text,
  current_step text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'full';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS workflow_profile text;
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_mode_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_mode_check CHECK (mode IN ('chat', 'full', 'plan', 'review', 'test'));


CREATE TABLE IF NOT EXISTS job_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  role text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'skipped', 'aborted')),
  model_provider text,
  model_name text,
  session_file text,
  summary text,
  error_message text,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS job_events (
  id bigserial PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  step_id uuid REFERENCES job_steps(id) ON DELETE SET NULL,
  role text,
  type text NOT NULL,
  message text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS jobs_status_created_idx ON jobs(status, created_at);
CREATE INDEX IF NOT EXISTS job_events_job_id_id_idx ON job_events(job_id, id);

CREATE TABLE IF NOT EXISTS approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
  source text NOT NULL CHECK (source IN ('ai_team', 'github', 'web', 'api')),
  action text,
  external_id text,
  requested_by text,
  decided_by text,
  reason text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);

CREATE INDEX IF NOT EXISTS approvals_job_status_idx ON approvals(job_id, status);

CREATE TABLE IF NOT EXISTS github_installations (
  installation_id bigint PRIMARY KEY,
  account_login text NOT NULL,
  account_type text NOT NULL,
  app_slug text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS github_repositories (
  repository_id bigint PRIMARY KEY,
  installation_id bigint NOT NULL REFERENCES github_installations(installation_id) ON DELETE CASCADE,
  full_name text NOT NULL UNIQUE,
  private boolean NOT NULL,
  default_branch text,
  clone_url text NOT NULL,
  html_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS github_repositories_installation_idx ON github_repositories(installation_id);

ALTER TABLE approvals ADD COLUMN IF NOT EXISTS action text;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_action_check;
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_source_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_source_check CHECK (source IN ('ai_team', 'github', 'web', 'api'));
ALTER TABLE approvals ADD CONSTRAINT approvals_action_check CHECK (action IS NULL OR action IN ('push_branch', 'open_pull_request', 'merge_pull_request', 'deploy', 'paid_action', 'public_exposure'));
CREATE INDEX IF NOT EXISTS approvals_job_action_idx ON approvals(job_id, action);
WITH ranked_pending_action_approvals AS (
  SELECT id,
         row_number() OVER (PARTITION BY job_id, action ORDER BY created_at DESC, id DESC) AS position
  FROM approvals
  WHERE action IS NOT NULL AND status = 'pending'
)
UPDATE approvals
SET status = 'denied',
    decided_by = 'system:schema_init',
    reason = 'Superseded duplicate pending action approval',
    decided_at = now()
WHERE id IN (SELECT id FROM ranked_pending_action_approvals WHERE position > 1);
CREATE UNIQUE INDEX IF NOT EXISTS approvals_one_pending_action_idx
  ON approvals(job_id, action)
  WHERE action IS NOT NULL AND status = 'pending';
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_current_step_check;
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_status_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_status_check CHECK (status IN ('pending_approval', 'queued', 'running', 'completed', 'failed', 'aborted'));
ALTER TABLE job_steps DROP CONSTRAINT IF EXISTS job_steps_role_check;
ALTER TABLE job_events DROP CONSTRAINT IF EXISTS job_events_role_check;

CREATE TABLE IF NOT EXISTS repo_memories (
  repo_id text PRIMARY KEY,
  learnings text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

function rowToJob(row: Record<string, unknown>): Job {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    workspacePath: String(row.workspace_path),
    title: String(row.title),
    prompt: String(row.prompt),
    mode: jobModeFromDb(row.mode),
    workflowProfile: nullableString(row.workflow_profile),
    status: String(row.status) as JobStatus,
    currentStep: row.current_step ? roleFromDb(row.current_step) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    createdAt: dateString(row.created_at),
    updatedAt: dateString(row.updated_at)
  };
}

function rowToApproval(row: Record<string, unknown>): Approval {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    status: String(row.status) as ApprovalStatus,
    source: String(row.source) as Approval["source"],
    action: row.action ? String(row.action) as ExternalAction : null,
    externalId: nullableString(row.external_id),
    requestedBy: nullableString(row.requested_by),
    decidedBy: nullableString(row.decided_by),
    reason: nullableString(row.reason),
    metadata: typeof row.metadata === "object" && row.metadata ? row.metadata as Record<string, unknown> : {},
    createdAt: dateString(row.created_at),
    decidedAt: row.decided_at ? dateString(row.decided_at) : null
  };
}

function rowToGitHubRepository(row: Record<string, unknown>): GitHubRepository {
  return {
    repositoryId: Number(row.repository_id),
    installationId: Number(row.installation_id),
    fullName: String(row.full_name),
    private: Boolean(row.private),
    defaultBranch: nullableString(row.default_branch),
    cloneUrl: String(row.clone_url),
    htmlUrl: nullableString(row.html_url),
    createdAt: dateString(row.created_at),
    updatedAt: dateString(row.updated_at)
  };
}

function rowToStep(row: Record<string, unknown>): JobStep {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    role: roleFromDb(row.role),
    status: String(row.status) as StepStatus,
    modelProvider: nullableString(row.model_provider),
    modelName: nullableString(row.model_name),
    sessionFile: nullableString(row.session_file),
    summary: nullableString(row.summary),
    errorMessage: nullableString(row.error_message),
    startedAt: row.started_at ? dateString(row.started_at) : null,
    completedAt: row.completed_at ? dateString(row.completed_at) : null
  };
}

function rowToEvent(row: Record<string, unknown>): JobEvent {
  return {
    id: Number(row.id),
    jobId: String(row.job_id),
    stepId: nullableString(row.step_id),
    role: row.role ? roleFromDb(row.role) : null,
    type: String(row.type),
    message: String(row.message),
    payload: typeof row.payload === "object" && row.payload ? (row.payload as Record<string, unknown>) : {},
    createdAt: dateString(row.created_at)
  };
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function dateString(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function roleFromDb(value: unknown): RoleId {
  const role = String(value);
  if (!role.trim()) throw new Error("unexpected empty role from database");
  return role;
}

function jobModeFromDb(value: unknown): Job["mode"] {
  const mode = String(value ?? "full").trim();
  if (mode === "chat" || mode === "plan" || mode === "review" || mode === "test") return mode;
  return "full";
}


function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
