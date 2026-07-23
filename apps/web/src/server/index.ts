import { randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { EXTERNAL_ACTIONS, JOB_MODES, createLoopRunFromTicket, expandSlashCommand, githubAppAuthFromConfig, listGitHubAppInstallations, listGitHubInstallationRepositories, loadAppConfig, PostgresJobStore, stableWorkspacePathName, workspaceById, type Approval, type ExternalAction, type GitHubRepository, type Job, type JobEvent, type JobMode, type JobWithSteps, type LoopRunRequest, type WorkspaceConfig } from "@borge-labs/ai-dev-team-core";
import { decidePendingApproval } from "./approvals.js";
import { loginHandler, requireAuth, sessionHandler, validateAuthSettings } from "./auth.js";
import { webErrorHandler } from "./errors.js";
import { requestExternalAction } from "./external-actions.js";
import { githubCommandFromWebhook, githubTitle, installationFromPayload, isValidGithubSignature, repositoryFromPayload, resolveGithubWebhookSecret } from "./github.js";
import { compactJobTranscript, continueSessionPrompt, promotePlanApprovalPrompt, promotePlanPrompt } from "./promote.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const adminPassword = process.env.ADMIN_PASSWORD;
if (!adminPassword) {
  throw new Error("ADMIN_PASSWORD is required");
}

const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  throw new Error("SESSION_SECRET is required");
}

const secureCookieValue = process.env.SESSION_COOKIE_SECURE?.trim().toLowerCase();
if (secureCookieValue && secureCookieValue !== "true" && secureCookieValue !== "false") {
  throw new Error("SESSION_COOKIE_SECURE must be true or false");
}
const secureCookie = secureCookieValue ? secureCookieValue === "true" : process.env.NODE_ENV === "production";
validateAuthSettings({ adminPassword, sessionSecret, secureCookie });

const config = await loadAppConfig();
const githubWebhookSecret = resolveGithubWebhookSecret(config.github);
const store = new PostgresJobStore(databaseUrl);
await store.init();

type GithubRepositorySyncSource = "startup" | "web" | "auto";

const GITHUB_REPOSITORY_SYNC_TTL_MS = 5 * 60 * 1000;
let githubRepositorySyncLastSucceededAt = 0;
let githubRepositorySyncInFlight: Promise<Awaited<ReturnType<typeof syncGithubRepositories>>> | null = null;

void syncGithubRepositoriesIfStale("startup").catch((error) => console.warn(`GitHub repository sync skipped: ${error instanceof Error ? error.message : String(error)}`));

const app = express();
const captureRawBody = (request: express.Request, _response: express.Response, buffer: Buffer) => {
  (request as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
};
app.use(express.json({
  limit: "1mb",
  verify: captureRawBody
}));
app.use(express.urlencoded({
  extended: false,
  verify: captureRawBody
}));

const authSettings = { adminPassword, sessionSecret, secureCookie };
app.post("/api/login", loginHandler(authSettings));
app.get("/api/session", sessionHandler(authSettings));
app.post("/api/github/webhook", async (request, response, next) => {
  try {
    if (!config.github.enabled) {
      response.status(404).json({ error: "github_disabled" });
      return;
    }
    if (!githubWebhookSecret || !isValidGithubSignature((request as express.Request & { rawBody?: Buffer }).rawBody, String(request.header("x-hub-signature-256") ?? ""), githubWebhookSecret)) {
      response.status(401).json({ error: "invalid_signature" });
      return;
    }
    const created = await handleGithubWebhook(request.body as Record<string, unknown>, String(request.header("x-github-event") ?? "unknown"));
    response.status(created ? 201 : 202).json(created ? { job: created } : { ignored: true });
  } catch (error) {
    next(error);
  }
});
app.use("/internal", requireInternalAuth);

app.get("/internal/health", (_request, response) => {
  response.json({ ok: true });
});

app.get("/internal/jobs", async (request, response, next) => {
  try {
    const limit = Number(request.query.limit ?? "20");
    response.json({ jobs: await store.listJobs(Number.isFinite(limit) ? limit : 20) });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/jobs", async (request, response, next) => {
  try {
    const body = bodyRecord(request.body);
    const rawPrompt = String(body.prompt ?? "").trim();
    if (!rawPrompt) {
      response.status(400).json({ error: "prompt_required" });
      return;
    }
    const selection = await workspaceSelectionFromInternalRequest(body, rawPrompt);
    const workspace = selection.workspace;
    const prompt = stripRepoPrefix(rawPrompt);
    const expanded = expandSlashCommand(prompt, config.slashCommands);
    const title = String(body.title ?? "").trim();
    const requestedBy = stringBody(body, "requestedBy");
    const channelId = stringBody(body, "channelId");
    const threadTs = stringBody(body, "threadTs");
    const requireApproval = optionalBooleanBody(body.requireApproval, true);
    const mode = jobModeFromBody(body.mode);
    const workflowProfile = workflowProfileFromBody(body.workflowProfile ?? body.profile ?? body.workflowProfileId);
    const holdForMultiRepoEvent = selection.multiRepoWorkspaces.length > 0 && !requireApproval;
    const job = await store.createJob({
      workspaceId: workspace.id,
      title,
      prompt: expanded.prompt,
      mode,
      workflowProfile,
      status: requireApproval || holdForMultiRepoEvent ? "pending_approval" : "queued"
    }, workspace, config.pipeline);
    await appendMultiRepoSelectionEvent(job.job.id, selection, "ai_team");
    // Optional per-job reviewer override (A/B testing reviewer models). Emitted before the job can
    // run so the runner picks it up; ignored there unless the role exists.
    const reviewerOverride = stringBody(body, "reviewer");
    if (reviewerOverride) {
      await store.appendEvent({
        jobId: job.job.id,
        type: "job.role_override",
        message: `Reviewer override: ${reviewerOverride}`,
        payload: { reviewer: reviewerOverride, source: "web" }
      });
    }
    if (holdForMultiRepoEvent) {
      await store.updateJobStatus(job.job.id, "queued", { currentStep: null, errorMessage: null });
      job.job.status = "queued";
    }
    await store.appendEvent({
      jobId: job.job.id,
      type: "ai_team.job",
      message: "AI Team created a dev-team session",
      payload: {
        requestedBy,
        channelId,
        threadTs,
        messageTs: stringBody(body, "messageTs"),
        repository: selection.multiRepoWorkspaces.length ? null : repositoryPayloadFromWorkspace(workspace) ?? repositoryFromInput(body, rawPrompt),
        repositories: selection.multiRepoWorkspaces.map((item) => repositoryPayloadFromWorkspace(item) ?? workspacePayload(item)),
        slashCommand: expanded.commandName,
        arguments: expanded.argumentsText,
        approvalRequired: requireApproval
      }
    });
    let approval: Approval | null = null;
    if (requireApproval) {
      approval = await store.createApproval({
        jobId: job.job.id,
        source: "ai_team",
        externalId: threadTs ?? channelId,
        requestedBy,
        metadata: {
          channelId,
          threadTs,
          messageTs: stringBody(body, "messageTs")
        }
      });
      await store.appendEvent({
        jobId: job.job.id,
        type: "approval.requested",
        message: "AI Team-created job is waiting for approval",
        payload: { approvalId: approval.id, source: "ai_team" }
      });
    }
    response.status(201).json({ ...job, approvalRequired: requireApproval, approval });
  } catch (error) {
    if (error instanceof RequestError) {
      response.status(error.status).json(requestErrorPayload(error));
      return;
    }
    next(error);
  }
});

app.post("/internal/loop-runs", async (request, response, next) => {
  try {
    if (!config.loopEngineering.enabled) {
      response.status(403).json({ error: "loop_engineering_disabled" });
      return;
    }
    const loopRequest = loopRunRequestFromBody(request.body);
    const result = await createLoopRunFromTicket(store, config, loopRequest);
    if (result.status === "blocked") {
      response.status(409).json(result);
      return;
    }
    response.status(result.created ? 201 : 200).json(result);
  } catch (error) {
    if (error instanceof RequestError) {
      response.status(error.status).json(requestErrorPayload(error));
      return;
    }
    next(error);
  }
});

app.get("/internal/jobs/:id", async (request, response, next) => {
  try {
    const job = await store.getJob(request.params.id);
    if (!job) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    const tail = boundedNumber(request.query.tail, 1000, 1, 1000);
    const events = await store.listRecentEvents(request.params.id, tail);
    response.json({
      ...job,
      pendingApproval: approvalSummary(await store.getPendingApproval(request.params.id), job.job.status),
      events,
      report: internalJobReport(job, events)
    });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/jobs/:id/promote", async (request, response, next) => {
  try {
    const source = await store.getJob(request.params.id);
    if (!source) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    if (source.job.status === "running" || source.job.status === "queued" || source.job.status === "pending_approval") {
      response.status(409).json({ error: "job_not_finished" });
      return;
    }
    if (source.job.mode !== "plan") {
      response.status(409).json({ error: "only_plan_jobs_can_be_promoted" });
      return;
    }
    const body = bodyRecord(request.body);
    const instruction = String(body.prompt ?? body.instruction ?? "").trim();
    const requestedBy = stringBody(body, "requestedBy");
    const channelId = stringBody(body, "channelId");
    const threadTs = stringBody(body, "threadTs");
    const requireApproval = optionalBooleanBody(body.requireApproval, true);
    const workflowProfile = workflowProfileFromBody(body.workflowProfile ?? body.profile ?? body.workflowProfileId, source.job.workflowProfile);
    const events = await store.listEvents(request.params.id);
    const workspace = await workspaceFromExistingJob(source.job);
    const approvalPrompt = promotePlanApprovalPrompt(source, instruction);
    const holdForMultiRepoEvent = await hasMultiRepoSelectionEvent(source.job.id) && !requireApproval;
    const job = await store.createJob({
      workspaceId: workspace.id,
      title: `${source.job.title} (build)`,
      prompt: promotePlanPrompt(source, events, instruction),
      mode: "full",
      workflowProfile,
      status: requireApproval || holdForMultiRepoEvent ? "pending_approval" : "queued"
    }, workspace, config.pipeline);
    await store.appendEvent({
      jobId: job.job.id,
      type: "session.promoted",
      message: `Promoted plan ${source.job.id} to full build`,
      payload: {
        parentJobId: source.job.id,
        fromMode: source.job.mode,
        toMode: "full",
        source: "ai_team",
        requestedBy,
        channelId,
        threadTs,
        messageTs: stringBody(body, "messageTs"),
        repository: repositoryPayloadFromWorkspace(workspace),
        approvalRequired: requireApproval
      }
    });
    await copyMultiRepoSelectionEvent(source.job.id, job.job.id, "ai_team");
    if (holdForMultiRepoEvent) {
      await store.updateJobStatus(job.job.id, "queued", { currentStep: null, errorMessage: null });
      job.job.status = "queued";
    }
    let approval: Approval | null = null;
    if (requireApproval) {
      approval = await store.createApproval({
        jobId: job.job.id,
        source: "ai_team",
        externalId: threadTs ?? channelId,
        requestedBy,
        metadata: {
          channelId,
          threadTs,
          messageTs: stringBody(body, "messageTs"),
          promotedFromJobId: source.job.id
        }
      });
      await store.appendEvent({
        jobId: job.job.id,
        type: "approval.requested",
        message: "Promoted build is waiting for approval",
        payload: { approvalId: approval.id, source: "ai_team", promotedFromJobId: source.job.id }
      });
    }
    response.status(201).json({ ...job, approvalRequired: requireApproval, approval, sourceJob: source.job, approvalPrompt });
  } catch (error) {
    if (error instanceof RequestError) {
      response.status(error.status).json(requestErrorPayload(error));
      return;
    }
    next(error);
  }
});

app.post("/internal/jobs/:id/continue", async (request, response, next) => {
  try {
    const source = await store.getJob(request.params.id);
    if (!source) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    if (isActiveSessionStatus(source.job.status)) {
      response.status(409).json({ error: "job_active_use_messages" });
      return;
    }
    const body = bodyRecord(request.body);
    const instruction = String(body.message ?? body.prompt ?? body.instruction ?? "").trim();
    if (!instruction) {
      response.status(400).json({ error: "message_required" });
      return;
    }
    const requestedBy = stringBody(body, "requestedBy");
    const channelId = stringBody(body, "channelId");
    const threadTs = stringBody(body, "threadTs");
    const requireApproval = optionalBooleanBody(body.requireApproval, true);
    const workflowProfile = workflowProfileFromBody(body.workflowProfile ?? body.profile ?? body.workflowProfileId, source.job.workflowProfile);
    const events = await store.listEvents(request.params.id);
    const workspace = await workspaceFromExistingJob(source.job);
    const mode = jobModeFromBody(body.mode ?? source.job.mode);
    const holdForMultiRepoEvent = await hasMultiRepoSelectionEvent(source.job.id) && !requireApproval;
    const job = await store.createJob({
      workspaceId: workspace.id,
      title: continuationTitle(source.job.title),
      prompt: continueSessionPrompt(source, events, instruction),
      mode,
      workflowProfile,
      status: requireApproval || holdForMultiRepoEvent ? "pending_approval" : "queued"
    }, workspace, config.pipeline);
    await store.appendEvent({
      jobId: job.job.id,
      type: "session.continued",
      message: `Continued from ${source.job.id}`,
      payload: {
        parentJobId: source.job.id,
        fromMode: source.job.mode,
        toMode: mode,
        source: "ai_team",
        requestedBy,
        channelId,
        threadTs,
        messageTs: stringBody(body, "messageTs"),
        repository: repositoryPayloadFromWorkspace(workspace),
        approvalRequired: requireApproval
      }
    });
    await copyMultiRepoSelectionEvent(source.job.id, job.job.id, "ai_team");
    if (holdForMultiRepoEvent) {
      await store.updateJobStatus(job.job.id, "queued", { currentStep: null, errorMessage: null });
      job.job.status = "queued";
    }
    await store.appendEvent({
      jobId: job.job.id,
      type: "session.continuation.message",
      message: instruction,
      payload: { parentJobId: source.job.id, source: "ai_team", requestedBy, channelId, threadTs }
    });
    let approval: Approval | null = null;
    if (requireApproval) {
      approval = await store.createApproval({
        jobId: job.job.id,
        source: "ai_team",
        externalId: threadTs ?? channelId,
        requestedBy,
        metadata: {
          channelId,
          threadTs,
          messageTs: stringBody(body, "messageTs"),
          continuedFromJobId: source.job.id
        }
      });
      await store.appendEvent({
        jobId: job.job.id,
        type: "approval.requested",
        message: "Continued AI Team job is waiting for approval",
        payload: { approvalId: approval.id, source: "ai_team", continuedFromJobId: source.job.id }
      });
    }
    response.status(201).json({ ...job, approvalRequired: requireApproval, approval, sourceJob: source.job });
  } catch (error) {
    if (error instanceof RequestError) {
      response.status(error.status).json(requestErrorPayload(error));
      return;
    }
    next(error);
  }
});

app.post("/internal/jobs/:id/messages", async (request, response, next) => {
  try {
    const job = await store.getJob(request.params.id);
    if (!job) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    if (!["pending_approval", "queued", "running"].includes(job.job.status)) {
      response.status(409).json({ error: "job_not_active" });
      return;
    }
    const rawMessage = String(request.body?.message ?? "").trim();
    if (!rawMessage) {
      response.status(400).json({ error: "message_required" });
      return;
    }
    const expanded = expandSlashCommand(rawMessage, config.slashCommands);
    const event = await store.appendEvent({
      jobId: request.params.id,
      type: "user.message",
      message: expanded.prompt,
      payload: { source: "ai_team", slashCommand: expanded.commandName, arguments: expanded.argumentsText, requestedBy: String(request.body?.requestedBy ?? "") }
    });
    response.status(201).json({ event });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/jobs/:id/approve", async (request, response, next) => {
  try {
    const approvalId = decisionApprovalId(request.body);
    if (!approvalId) {
      response.status(400).json({ error: "approval_id_required" });
      return;
    }
    await approveJob(request.params.id, approvalId, String(request.body?.actor ?? "ai-team"), "Approved from AI Team");
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/jobs/:id/deny", async (request, response, next) => {
  try {
    const approvalId = decisionApprovalId(request.body);
    if (!approvalId) {
      response.status(400).json({ error: "approval_id_required" });
      return;
    }
    const reason = String(request.body?.reason ?? "Denied from AI Team");
    await denyJob(request.params.id, approvalId, String(request.body?.actor ?? "ai-team"), reason);
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/jobs/:id/abort", async (request, response, next) => {
  try {
    const actor = String(request.body?.actor ?? "ai-team");
    const aborted = await store.transitionJobStatus(
      request.params.id,
      ["pending_approval", "queued", "running"],
      "aborted",
      { currentStep: null, errorMessage: "Aborted from AI Team" }
    );
    if (!aborted) {
      const current = await store.getJob(request.params.id);
      response.status(current ? 409 : 404).json({ error: current ? "job_not_active" : "job_not_found" });
      return;
    }
    await store.appendEvent({ jobId: request.params.id, type: "job.aborted", message: "Job aborted from AI Team", payload: { actor } });
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.use("/api", requireAuth(authSettings));

app.get("/api/config", async (_request, response) => {
  await syncGithubRepositoriesIfStale("auto").catch((error) => console.warn(`GitHub repository sync skipped: ${error instanceof Error ? error.message : String(error)}`));
  response.json({
    githubRepositories: githubRepositorySummaries(await store.listGitHubRepositories()),
    workspaces: config.workspaces,
    pipeline: config.pipeline,
    workflow: config.workflow,
    workflowProfiles: config.workflowProfiles,
    budget: config.budget,
    benchmark: config.benchmark,
    workspaceIsolation: config.workspaceIsolation,
    hooks: Object.fromEntries(Object.entries(config.hooks).map(([event, hooks]) => [event, hooks.map((hook) => ({ command: hook.command, timeoutSeconds: hook.timeoutSeconds, failureMode: hook.failureMode }))])),
    memory: config.memory,
    mcp: {
      servers: Object.fromEntries(Object.entries(config.mcp.servers).map(([id, server]) => [id, { id, command: server.command, args: server.args, timeoutSeconds: server.timeoutSeconds }]))
    },
    slashCommands: config.slashCommands,
    routing: config.routing,
    loopEngineering: {
      enabled: config.loopEngineering.enabled,
      github: config.loopEngineering.github,
      statuses: config.loopEngineering.statuses,
      defaults: config.loopEngineering.defaults,
      executors: {
        internal: { enabled: config.loopEngineering.executors.internal.enabled },
        mock: { enabled: config.loopEngineering.executors.mock.enabled },
        externalCommand: { enabled: config.loopEngineering.executors.externalCommand.enabled },
        codexSdk: { enabled: config.loopEngineering.executors.codexSdk.enabled },
        claudeAgentSdk: { enabled: config.loopEngineering.executors.claudeAgentSdk.enabled }
      },
      repoInstructionSteward: config.loopEngineering.repoInstructionSteward,
      context: config.loopEngineering.context
    },
    externalActions: config.externalActions,
    github: {
      enabled: config.github.enabled,
      defaultWorkspaceId: config.github.defaultWorkspaceId,
      commandPrefix: config.github.commandPrefix,
      publishPullRequests: config.github.publishPullRequests,
      requireApprovalForWebhooks: config.github.requireApprovalForWebhooks
    },
    roles: Object.fromEntries(
      Object.entries(config.roles).map(([role, roleConfig]) => [
        role,
        {
          description: roleConfig.description,
          kind: roleConfig.kind,
          provider: roleConfig.provider,
          model: roleConfig.model,
          baseUrl: roleConfig.baseUrl,
          tools: roleConfig.tools ?? [],
          thinkingLevel: roleConfig.thinkingLevel ?? "medium"
        }
      ])
    )
  });
});

app.post("/api/github/sync", async (_request, response, next) => {
  try {
    response.json(await syncGithubRepositories("web"));
  } catch (error) {
    next(error);
  }
});

app.get("/api/jobs", async (request, response, next) => {
  try {
    const limit = Number(request.query.limit ?? "50");
    response.json({ jobs: await store.listJobs(limit) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/sessions/tree", async (request, response, next) => {
  try {
    const limit = Number(request.query.limit ?? "100");
    const jobs = await store.listJobs(limit);
    const parentMap = new Map<string, string | null>();
    const relationMap = new Map<string, string | null>();
    const nodeMap = new Map<string, { job: Job; parentJobId: string | null; relation: string | null }>();

    for (const job of jobs) {
      const events = await store.listEvents(job.job.id);
      const parentEvent = events.find((event) =>
        event.type === "session.forked" || event.type === "session.resumed" ||
        event.type === "session.continued" || event.type === "session.promoted"
      );
      const parentJobId = typeof parentEvent?.payload.parentJobId === "string" ? parentEvent.payload.parentJobId : null;
      parentMap.set(job.job.id, parentJobId);
      relationMap.set(job.job.id, parentEvent?.type ?? null);
      nodeMap.set(job.job.id, { job: job.job, parentJobId, relation: parentEvent?.type ?? null });
    }

    // Compute rootJobId for each node by walking parent chain (cap depth at 20).
    const rootMap = new Map<string, string>();
    for (const job of jobs) {
      rootMap.set(job.job.id, await threadRootOf(job.job.id, parentMap, store));
    }

    // Group jobs by rootJobId into threads.
    const threadJobs = new Map<string, Job[]>();
    for (const job of jobs) {
      const rootId = rootMap.get(job.job.id) ?? job.job.id;
      if (!threadJobs.has(rootId)) threadJobs.set(rootId, []);
      threadJobs.get(rootId)!.push(job.job);
    }

    // Build thread summaries.
    const activeStatuses = new Set(["pending_approval", "queued", "running"]);
    const threads = [...threadJobs.entries()].map(([rootJobId, threadJobList]) => {
      // Active job = the unique one with active status, else most recently created.
      const activeJob = threadJobList.find((j) => activeStatuses.has(j.status)) ??
        threadJobList.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      const rootJob = threadJobList.find((j) => j.id === rootJobId) ?? threadJobList[0];
      return {
        rootJobId,
        title: rootJob.title || rootJob.prompt || "Untitled",
        activeJobId: activeJob.id,
        activeJobStatus: activeJob.status,
        createdAt: rootJob.createdAt
      };
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    // Build augmented nodes (backward-compatible with existing fields + rootJobId).
    const nodes = [...nodeMap.values()].map((node) => ({
      ...node,
      rootJobId: rootMap.get(node.job.id) ?? node.job.id,
      activeJobId: threads.find((t) => t.rootJobId === (rootMap.get(node.job.id) ?? node.job.id))?.activeJobId ?? node.job.id
    }));

    response.json({ threads, nodes });
  } catch (error) {
    next(error);
  }
});

app.get("/api/sessions/:rootId/events", async (request, response, next) => {
  try {
    const rootId = request.params.rootId;
    const rootJob = await store.getJob(rootId);
    if (!rootJob) { response.status(404).json({ error: "root_not_found" }); return; }

    // Build the tree to identify the active-leaf chain.
    const limit = 200;
    const jobs = await store.listJobs(limit);
    const parentMap = new Map<string, string | null>();
    const relationMap = new Map<string, string | null>();

    for (const job of jobs) {
      const events = await store.listEvents(job.job.id);
      const parentEvent = events.find((event) =>
        event.type === "session.forked" || event.type === "session.resumed" ||
        event.type === "session.continued" || event.type === "session.promoted"
      );
      parentMap.set(job.job.id, typeof parentEvent?.payload.parentJobId === "string" ? parentEvent.payload.parentJobId : null);
      relationMap.set(job.job.id, parentEvent?.type ?? null);
    }

    // Collect jobs in the active-leaf chain (continued/promoted lineage).
    const chainJobIds = activeLeafChain(rootId, parentMap, relationMap, jobs);
    const chainJobs = jobs.filter((j) => chainJobIds.includes(j.job.id));

    // Ensure the root job is included even if outside the listJobs window.
    if (!chainJobs.some((j) => j.job.id === rootId)) {
      chainJobs.unshift(rootJob);
    }

    // Merge events from all chain jobs sorted by createdAt then per-job id.
    // Use listRecentEvents so we get the most recent events even when a job has >200 events.
    const tail = boundedNumber(request.query.tail, 400, 1, 2000);
    const allEvents: (JobEvent & { jobId: string })[] = [];
    for (const job of chainJobs) {
      const events = await store.listRecentEvents(job.job.id, tail);
      for (const event of events) {
        allEvents.push({ ...event, jobId: job.job.id });
      }
    }
    allEvents.sort((a, b) => {
      const ca = a.createdAt.localeCompare(b.createdAt);
      if (ca !== 0) return ca;
      return a.id - b.id;
    });

    // Determine active job in the thread.
    const activeStatuses = new Set(["pending_approval", "queued", "running"]);
    const activeJob = chainJobs.find((j) => activeStatuses.has(j.job.status)) ??
      [...chainJobs].sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt))[0];

    response.json({
      events: allEvents.slice(-tail),
      activeJobId: activeJob?.job.id ?? rootId,
      jobs: await Promise.all(chainJobs.map(async (j) => ({
        job: j.job,
        steps: j.steps,
        pendingApproval: approvalSummary(await store.getPendingApproval(j.job.id), j.job.status)
      })))
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/sessions/:rootId/stream", async (request, response, next) => {
  try {
    const rootId = request.params.rootId;
    const rootJob = await store.getJob(rootId);
    if (!rootJob) { response.status(404).json({ error: "root_not_found" }); return; }

    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });

    // --- inline helpers reused from the existing /api/jobs/:id/events SSE ---
    const tail = boundedNumber(request.query.tail, 400, 1, 2000);
    const headerLastId = boundedNumber(request.header("Last-Event-ID"), 0, 0, Number.MAX_SAFE_INTEGER);
    let lastId = boundedNumber(request.query.after, headerLastId, 0, Number.MAX_SAFE_INTEGER);
    let sentInitialTail = false;
    let activeJobId = rootId;
    let lastPollAfterId = lastId;

    const writeEvent = (event: JobEvent, eventId?: string) => {
      const id = eventId ?? `e${event.id}`;
      response.write(`id: ${id}\n`);
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    const sendMergedTail = async () => {
      const limit = 200;
      const jobs = await store.listJobs(limit);
      const parentMap = new Map<string, string | null>();
      const relationMap = new Map<string, string | null>();
      for (const job of jobs) {
        const events = await store.listEvents(job.job.id);
        const parentEvent = events.find((event) =>
          event.type === "session.forked" || event.type === "session.resumed" ||
          event.type === "session.continued" || event.type === "session.promoted"
        );
        parentMap.set(job.job.id, typeof parentEvent?.payload.parentJobId === "string" ? parentEvent.payload.parentJobId : null);
        relationMap.set(job.job.id, parentEvent?.type ?? null);
      }
      const chainJobIds = activeLeafChain(rootId, parentMap, relationMap, jobs);
      const chainJobs = jobs.filter((j) => chainJobIds.includes(j.job.id));
      // Ensure the root job is included even if outside the listJobs window.
      if (!chainJobs.some((j) => j.job.id === rootId)) {
        chainJobs.unshift(rootJob);
      }
      const allEvents: (JobEvent & { jobId: string })[] = [];
      for (const job of chainJobs) {
        const events = await store.listRecentEvents(job.job.id, tail);
        for (const event of events) allEvents.push({ ...event, jobId: job.job.id });
      }
      allEvents.sort((a, b) => {
        const ca = a.createdAt.localeCompare(b.createdAt);
        if (ca !== 0) return ca;
        return a.id - b.id;
      });
      const activeStatuses = new Set(["pending_approval", "queued", "running"]);
      const activeJob = chainJobs.find((j) => activeStatuses.has(j.job.status)) ??
        [...chainJobs].sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt))[0];
      activeJobId = activeJob?.job.id ?? rootId;
      for (const event of allEvents.slice(-tail)) {
        writeEvent(event);
        lastPollAfterId = Math.max(lastPollAfterId, event.id);
      }
    };

    // Cache parent/relation maps across poll ticks to avoid N+1 query storm.
    // Recompute at most every 30s or when a session event suggests new children.
    let cachedParentMap: Map<string, string | null> | null = null;
    let cachedRelationMap: Map<string, string | null> | null = null;
    let cachedJobs: JobWithSteps[] | null = null;
    let lastTreeRecompute = 0;
    const RECOMPUTE_TREE_INTERVAL_MS = 30_000;

    const recomputeTree = async () => {
      lastTreeRecompute = Date.now();
      const limit = 200;
      const jobs = await store.listJobs(limit);
      const parentMap = new Map<string, string | null>();
      const relationMap = new Map<string, string | null>();
      for (const job of jobs) {
        const events = await store.listEvents(job.job.id);
        const parentEvent = events.find((event) =>
          event.type === "session.forked" || event.type === "session.resumed" ||
          event.type === "session.continued" || event.type === "session.promoted"
        );
        parentMap.set(job.job.id, typeof parentEvent?.payload.parentJobId === "string" ? parentEvent.payload.parentJobId : null);
        relationMap.set(job.job.id, parentEvent?.type ?? null);
      }
      cachedParentMap = parentMap;
      cachedRelationMap = relationMap;
      cachedJobs = jobs;
      return { parentMap, relationMap, jobs };
    };

    const pollActiveJob = async () => {
      const events = await store.listEvents(activeJobId, lastPollAfterId);
      for (const event of events) {
        writeEvent(event);
        lastPollAfterId = Math.max(lastPollAfterId, event.id);
      }

      // Only recompute the full tree periodically or when a session event suggests new children.
      const sessionEventsSeen = events.some((e) =>
        e.type === "session.continued" || e.type === "session.promoted" ||
        e.type === "session.forked" || e.type === "session.resumed"
      );
      const stale = Date.now() - lastTreeRecompute > RECOMPUTE_TREE_INTERVAL_MS;

      if (!sessionEventsSeen && !stale && cachedParentMap && cachedRelationMap && cachedJobs) {
        // Fast path: use cached maps, but still re-check active job status from jobs list.
        const chainJobIds = activeLeafChain(rootId, cachedParentMap, cachedRelationMap, cachedJobs);
        const chainJobs = cachedJobs.filter((j) => chainJobIds.includes(j.job.id));
        const activeStatuses = new Set(["pending_approval", "queued", "running"]);
        const newActive = chainJobs.find((j) => activeStatuses.has(j.job.status)) ??
          [...chainJobs].sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt))[0];
        const newActiveJobId = newActive?.job.id ?? rootId;
        if (newActiveJobId !== activeJobId) {
          activeJobId = newActiveJobId;
          lastPollAfterId = 0;
          writeEvent({
            id: 0,
            jobId: newActiveJobId,
            stepId: null,
            role: null,
            type: "session.active_changed",
            message: `Active session changed to ${newActiveJobId}`,
            payload: { activeJobId: newActiveJobId },
            createdAt: new Date().toISOString()
          }, "session_active_changed");
        }
        return;
      }

      // Full recompute path
      const { parentMap, relationMap, jobs } = await recomputeTree();
      const chainJobIds = activeLeafChain(rootId, parentMap, relationMap, jobs);
      const chainJobs = jobs.filter((j) => chainJobIds.includes(j.job.id));
      const activeStatuses = new Set(["pending_approval", "queued", "running"]);
      const newActive = chainJobs.find((j) => activeStatuses.has(j.job.status)) ??
        [...chainJobs].sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt))[0];
      const newActiveJobId = newActive?.job.id ?? rootId;
      if (newActiveJobId !== activeJobId) {
        activeJobId = newActiveJobId;
        lastPollAfterId = 0;
        writeEvent({
          id: 0,
          jobId: newActiveJobId,
          stepId: null,
          role: null,
          type: "session.active_changed",
          message: `Active session changed to ${newActiveJobId}`,
          payload: { activeJobId: newActiveJobId },
          createdAt: new Date().toISOString()
        }, "session_active_changed");
      }
    };

    await sendMergedTail();
    sentInitialTail = true;

    const timer = setInterval(() => {
      pollActiveJob().catch((error) =>
        response.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`)
      );
    }, 1000);
    request.on("close", () => clearInterval(timer));
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs", async (request, response, next) => {
  try {
    const body = bodyRecord(request.body);
    const rawPrompt = String(body.prompt ?? "").trim();
    const title = String(body.title ?? "").trim();
    if (!rawPrompt) {
      response.status(400).json({ error: "prompt_required" });
      return;
    }
    const expanded = expandSlashCommand(rawPrompt, config.slashCommands);
    const mode = jobModeFromBody(body.mode ?? "chat");
    const requestedWorkspaceId = stringBody(body, "workspaceId");
    let workspace = config.workspaceRoot;
    if (requestedWorkspaceId && requestedWorkspaceId !== config.workspaceRoot.id) {
      try {
        workspace = workspaceById(config, requestedWorkspaceId);
      } catch {
        throw new RequestError(404, "workspace_not_found", `Workspace is not configured: ${requestedWorkspaceId}`);
      }
    }
    const workflowProfile = workflowProfileFromBody(body.workflowProfile ?? body.profile ?? body.workflowProfileId);
    const job = await store.createJob({
      workspaceId: workspace.id,
      title,
      prompt: expanded.prompt,
      mode,
      workflowProfile,
      status: "queued"
    }, workspace, config.pipeline);
    if (expanded.commandName) {
      await store.appendEvent({
        jobId: job.job.id,
        type: "slash.command",
        message: `/${expanded.commandName}`,
        payload: { arguments: expanded.argumentsText, source: "web" }
      });
    }
    response.status(201).json(job);
  } catch (error) {
    if (error instanceof RequestError) {
      response.status(error.status).json(requestErrorPayload(error));
      return;
    }
    next(error);
  }
});

app.post("/api/jobs/:id/messages", async (request, response, next) => {
  try {
    const job = await store.getJob(request.params.id);
    if (!job) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    if (!isActiveSessionStatus(job.job.status)) {
      response.status(409).json({ error: "job_not_active" });
      return;
    }
    const rawMessage = String(request.body?.message ?? "").trim();
    if (!rawMessage) {
      response.status(400).json({ error: "message is required" });
      return;
    }
    const expanded = expandSlashCommand(rawMessage, config.slashCommands);
    const event = await store.appendEvent({
      jobId: request.params.id,
      type: "user.message",
      message: expanded.prompt,
      payload: { source: "web", slashCommand: expanded.commandName, arguments: expanded.argumentsText }
    });
    response.status(201).json({ event });
  } catch (error) {
    next(error);
  }
});

app.get("/api/jobs/:id", async (request, response, next) => {
  try {
    const job = await store.getJob(request.params.id);
    if (!job) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    response.json({ ...job, pendingApproval: approvalSummary(await store.getPendingApproval(request.params.id), job.job.status) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/jobs/:id/events", async (request, response, next) => {
  try {
    const job = await store.getJob(request.params.id);
    if (!job) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });
    const tail = boundedNumber(request.query.tail, 300, 1, 1000);
    const headerLastId = boundedNumber(request.header("Last-Event-ID"), 0, 0, Number.MAX_SAFE_INTEGER);
    let lastId = boundedNumber(request.query.after, headerLastId, 0, Number.MAX_SAFE_INTEGER);
    let sentInitialTail = false;
    const writeEvents = (events: Awaited<ReturnType<typeof store.listEvents>>) => {
      for (const event of events) {
        lastId = event.id;
        response.write(`id: ${event.id}\n`);
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    };
    const send = async () => {
      if (lastId === 0 && !sentInitialTail) {
        sentInitialTail = true;
        writeEvents(await store.listRecentEvents(request.params.id, tail));
        return;
      }
      writeEvents(await store.listEvents(request.params.id, lastId));
    };
    await send();
    const timer = setInterval(() => {
      send().catch((error) => response.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`));
    }, 1000);
    request.on("close", () => clearInterval(timer));
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs/:id/abort", async (request, response, next) => {
  try {
    const aborted = await store.transitionJobStatus(
      request.params.id,
      ["pending_approval", "queued", "running"],
      "aborted",
      { currentStep: null, errorMessage: "Aborted by user" }
    );
    if (!aborted) {
      const current = await store.getJob(request.params.id);
      response.status(current ? 409 : 404).json({ error: current ? "job_not_active" : "job_not_found" });
      return;
    }
    await store.appendEvent({ jobId: request.params.id, type: "job.aborted", message: "Job marked aborted" });
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs/:id/approve", async (request, response, next) => {
  try {
    const approvalId = decisionApprovalId(request.body);
    if (!approvalId) {
      response.status(400).json({ error: "approval_id_required" });
      return;
    }
    await approveJob(request.params.id, approvalId, "web", "Approved from web");
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs/:id/deny", async (request, response, next) => {
  try {
    const approvalId = decisionApprovalId(request.body);
    if (!approvalId) {
      response.status(400).json({ error: "approval_id_required" });
      return;
    }
    const reason = String(request.body?.reason ?? "Denied from web");
    await denyJob(request.params.id, approvalId, "web", reason);
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs/:id/external-actions", async (request, response, next) => {
  try {
    const job = await store.getJob(request.params.id);
    if (!job) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    const action = externalActionFromBody(request.body?.action);
    if (!action) {
      response.status(400).json({ error: "invalid_external_action", allowed: EXTERNAL_ACTIONS });
      return;
    }
    const requestedBy = String(request.body?.requestedBy ?? "web");
    const metadata = bodyRecord(request.body?.metadata);
    const result = await requestExternalAction(store, config.externalActions, {
      jobId: request.params.id,
      action,
      requestedBy,
      metadata
    });
    if (result.status === "allowed") {
      await store.appendEvent({
        jobId: request.params.id,
        type: "external_action.allowed",
        message: `${action} is allowed by policy`,
        payload: { action, requestedBy, metadata, reason: result.reason, approvalId: result.approval?.id ?? null }
      });
      response.status(result.reason === "approved" ? 200 : 201).json({ status: "allowed", action, approval: result.approval });
      return;
    }
    if (result.status === "denied") {
      await store.appendEvent({
        jobId: request.params.id,
        type: "external_action.denied_by_policy",
        message: `${action} is not allowed by policy`,
        payload: { action, requestedBy, metadata, reason: result.reason }
      });
      response.status(403).json({ status: "denied", action, reason: result.reason });
      return;
    }
    if (result.created) {
      await store.appendEvent({
        jobId: request.params.id,
        type: "external_action.approval_requested",
        message: `${action} requires approval`,
        payload: { action, approvalId: result.approval.id, requestedBy, metadata }
      });
    }
    response.status(result.created ? 201 : 200).json({ status: "pending", approval: result.approval });
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs/:id/retry", async (request, response, next) => {
  try {
    const job = await store.getJob(request.params.id);
    if (!job) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    if (job.job.status !== "failed") {
      response.status(409).json({ error: "retry_requires_failed_job", status: job.job.status });
      return;
    }
    const reset = await store.resetFailedJobForRetry(request.params.id, config.pipeline);
    if (!reset) {
      response.status(409).json({ error: "job_state_changed" });
      return;
    }
    await store.appendEvent({ jobId: request.params.id, type: "job.retry", message: "Job queued for retry" });
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs/:id/fork", async (request, response, next) => {
  try {
    const source = await store.getJob(request.params.id);
    if (!source) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    const instruction = String(request.body?.prompt ?? "").trim();
    const prompt = instruction ? `${source.job.prompt}\n\nFollow-up instruction:\n${instruction}` : source.job.prompt;
    const workspace = await workspaceFromExistingJob(source.job);
    const body = bodyRecord(request.body);
    const workflowProfile = workflowProfileFromBody(body.workflowProfile ?? body.profile ?? body.workflowProfileId, source.job.workflowProfile);
    const holdForMultiRepoEvent = await hasMultiRepoSelectionEvent(source.job.id);
    const job = await store.createJob({
      workspaceId: workspace.id,
      title: `${source.job.title} (fork)`,
      prompt,
      mode: source.job.mode,
      workflowProfile,
      status: holdForMultiRepoEvent ? "pending_approval" : "queued"
    }, workspace, config.pipeline);
    await store.appendEvent({
      jobId: job.job.id,
      type: "session.forked",
      message: `Forked from ${source.job.id}`,
      payload: { parentJobId: source.job.id }
    });
    await copyMultiRepoSelectionEvent(source.job.id, job.job.id, "web");
    if (holdForMultiRepoEvent) {
      await store.updateJobStatus(job.job.id, "queued", { currentStep: null, errorMessage: null });
      job.job.status = "queued";
    }
    response.status(201).json(job);
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs/:id/compact", async (request, response, next) => {
  try {
    const job = await store.getJob(request.params.id);
    if (!job) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    const events = await store.listEvents(request.params.id);
    const summary = compactJobTranscript(job, events);
    const event = await store.appendEvent({
      jobId: request.params.id,
      type: "session.compacted",
      message: "Session compacted",
      payload: { summary }
    });
    response.status(201).json({ event, summary });
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs/:id/resume", async (request, response, next) => {
  try {
    const source = await store.getJob(request.params.id);
    if (!source) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    const instruction = String(request.body?.prompt ?? "").trim();
    if (!instruction) {
      response.status(400).json({ error: "prompt is required" });
      return;
    }
    const events = await store.listEvents(request.params.id);
    const summary = compactJobTranscript(source, events);
    const workspace = await workspaceFromExistingJob(source.job);
    const body = bodyRecord(request.body);
    const workflowProfile = workflowProfileFromBody(body.workflowProfile ?? body.profile ?? body.workflowProfileId, source.job.workflowProfile);
    const holdForMultiRepoEvent = await hasMultiRepoSelectionEvent(source.job.id);
    const job = await store.createJob({
      workspaceId: workspace.id,
      title: `${source.job.title} (resume)`,
      prompt: `Previous session summary:\n${summary}\n\nNext instruction:\n${instruction}`,
      mode: source.job.mode,
      workflowProfile,
      status: holdForMultiRepoEvent ? "pending_approval" : "queued"
    }, workspace, config.pipeline);
    await store.appendEvent({
      jobId: job.job.id,
      type: "session.resumed",
      message: `Resumed from ${source.job.id}`,
      payload: { parentJobId: source.job.id }
    });
    await copyMultiRepoSelectionEvent(source.job.id, job.job.id, "web");
    if (holdForMultiRepoEvent) {
      await store.updateJobStatus(job.job.id, "queued", { currentStep: null, errorMessage: null });
      job.job.status = "queued";
    }
    response.status(201).json(job);
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs/:id/continue", async (request, response, next) => {
  try {
    const source = await store.getJob(request.params.id);
    if (!source) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    if (isActiveSessionStatus(source.job.status)) {
      response.status(409).json({ error: "job_active_use_messages" });
      return;
    }
    const body = bodyRecord(request.body);
    const instruction = String(body.message ?? body.prompt ?? "").trim();
    if (!instruction) {
      response.status(400).json({ error: "message_required" });
      return;
    }
    const events = await store.listEvents(request.params.id);
    const workspace = await workspaceFromExistingJob(source.job);
    const mode = jobModeFromBody(body.mode ?? source.job.mode);
    const workflowProfile = workflowProfileFromBody(body.workflowProfile ?? body.profile ?? body.workflowProfileId, source.job.workflowProfile);
    const holdForMultiRepoEvent = await hasMultiRepoSelectionEvent(source.job.id);
    const job = await store.createJob({
      workspaceId: workspace.id,
      title: continuationTitle(source.job.title),
      prompt: continueSessionPrompt(source, events, instruction),
      mode,
      workflowProfile,
      status: holdForMultiRepoEvent ? "pending_approval" : "queued"
    }, workspace, config.pipeline);
    await store.appendEvent({
      jobId: job.job.id,
      type: "session.continued",
      message: `Continued from ${source.job.id}`,
      payload: { parentJobId: source.job.id, fromMode: source.job.mode, toMode: mode, source: "web" }
    });
    await copyMultiRepoSelectionEvent(source.job.id, job.job.id, "web");
    if (holdForMultiRepoEvent) {
      await store.updateJobStatus(job.job.id, "queued", { currentStep: null, errorMessage: null });
      job.job.status = "queued";
    }
    await store.appendEvent({
      jobId: job.job.id,
      type: "session.continuation.message",
      message: instruction,
      payload: { parentJobId: source.job.id, source: "web" }
    });
    response.status(201).json(job);
  } catch (error) {
    next(error);
  }
});

app.post("/api/jobs/:id/promote", async (request, response, next) => {
  try {
    const source = await store.getJob(request.params.id);
    if (!source) {
      response.status(404).json({ error: "job_not_found" });
      return;
    }
    if (source.job.status === "running" || source.job.status === "queued" || source.job.status === "pending_approval") {
      response.status(409).json({ error: "job_not_finished" });
      return;
    }
    if (source.job.mode !== "plan") {
      response.status(409).json({ error: "only_plan_jobs_can_be_promoted" });
      return;
    }
    const instruction = String(request.body?.prompt ?? "").trim();
    const events = await store.listEvents(request.params.id);
    const workspace = await workspaceFromExistingJob(source.job);
    const body = bodyRecord(request.body);
    const workflowProfile = workflowProfileFromBody(body.workflowProfile ?? body.profile ?? body.workflowProfileId, source.job.workflowProfile);
    const holdForMultiRepoEvent = await hasMultiRepoSelectionEvent(source.job.id);
    const job = await store.createJob({
      workspaceId: workspace.id,
      title: `${source.job.title} (build)`,
      prompt: promotePlanPrompt(source, events, instruction),
      mode: "full",
      workflowProfile,
      status: holdForMultiRepoEvent ? "pending_approval" : "queued"
    }, workspace, config.pipeline);
    await store.appendEvent({
      jobId: job.job.id,
      type: "session.promoted",
      message: `Promoted plan ${source.job.id} to full build`,
      payload: { parentJobId: source.job.id, fromMode: source.job.mode, toMode: "full" }
    });
    await copyMultiRepoSelectionEvent(source.job.id, job.job.id, "web");
    if (holdForMultiRepoEvent) {
      await store.updateJobStatus(job.job.id, "queued", { currentStep: null, errorMessage: null });
      job.job.status = "queued";
    }
    response.status(201).json(job);
  } catch (error) {
    next(error);
  }
});

app.get("/api/jobs/:id/visual", async (request, response, next) => {
  try {
    const job = await store.getJob(request.params.id);
    if (!job) { response.status(404).json({ error: "job_not_found" }); return; }
    const events = await store.listEvents(request.params.id);
    const artifacts = events
      .filter((event) => event.type === "visual.captured")
      .map((event) => ({
        artifactId: event.payload?.artifactId as string | undefined,
        route: event.payload?.route as string | undefined,
        viewport: event.payload?.viewport as { id: string; label: string; width: number; height: number } | undefined,
        contentType: event.payload?.contentType as string | undefined,
        bytes: event.payload?.bytes as number | undefined,
        capturedAt: event.payload?.capturedAt as string | undefined
      }))
      .filter((a) => a.artifactId);
    response.json({ artifacts });
  } catch (error) { next(error); }
});

app.get("/api/jobs/:id/visual/:artifactId", async (request, response, next) => {
  try {
    const job = await store.getJob(request.params.id);
    if (!job) { response.status(404).json({ error: "job_not_found" }); return; }
    const artifactId = request.params.artifactId;
    if (!/^[a-zA-Z0-9._-]+$/.test(artifactId)) {
      response.status(400).json({ error: "invalid_artifact_id" });
      return;
    }
    const workspace = await workspaceFromExistingJob(job.job);
    const workflowRoot = config.workflow.visualVerification?.artifactsRoot;
    const workspaceRoot = workspace.visualVerification?.artifactsRoot;
    const artifactsRoot = resolve(workspaceRoot ?? workflowRoot ?? join(workspace.path, ".ai-dev-team", "visual"));
    const file = resolve(artifactsRoot, request.params.id, `${artifactId}.png`);
    const rootResolved = resolve(artifactsRoot);
    const jobDir = resolve(rootResolved, request.params.id);
    if (!jobDir.startsWith(rootResolved + sep) && jobDir !== rootResolved) {
      response.status(404).json({ error: "not_found" });
      return;
    }
    if (!file.startsWith(jobDir + sep)) {
      response.status(404).json({ error: "not_found" });
      return;
    }
    try { await access(file); } catch { response.status(404).json({ error: "not_found" }); return; }
    response.type("image/png").set("Cache-Control", "private, max-age=60");
    createReadStream(file).pipe(response);
  } catch (error) { next(error); }
});

app.use("/api", (_request, response) => response.status(404).json({ error: "not_found" }));

const __dirname = dirname(fileURLToPath(import.meta.url));
const clientDir = resolve(__dirname, "../client");
app.use(express.static(clientDir));
app.use((_request, response) => response.sendFile(resolve(clientDir, "index.html")));

app.use(webErrorHandler);

const port = Number(process.env.PORT ?? "3000");
const host = process.env.HOST?.trim() || "127.0.0.1";
app.listen(port, host, () => {
  console.log(`ai-dev-team web listening on http://${host}:${port}`);
});

async function handleGithubWebhook(payload: Record<string, unknown>, eventName: string) {
  const installation = installationFromPayload(payload);
  if (installation) {
    await store.upsertGitHubInstallation(installation);
  }
  const repository = repositoryFromPayload(payload);
  if (repository) {
    await store.upsertGitHubRepository(repository);
  }

  if (eventName === "installation" || eventName === "installation_repositories") return null;

  const command = githubCommandFromWebhook(payload, config.github.commandPrefix);
  if (!command) return null;
  const workspace = {
    id: `github:${command.repository.fullName}`,
    label: command.repository.fullName,
    path: command.repository.cloneUrl,
    isolation: { ...config.workspaceIsolation, mode: "worktree" as const },
    source: {
      type: "github" as const,
      repository: command.repository.fullName,
      cloneUrl: command.repository.cloneUrl,
      defaultBranch: command.repository.defaultBranch ?? undefined,
      installationId: command.installationId,
      issueNumber: command.issueNumber,
      pullRequestNumber: command.pullRequestNumber
    }
  };
  const title = githubTitle(command, eventName);
  const job = await store.createJob({
    workspaceId: workspace.id,
    title,
    prompt: command.prompt,
    mode: "full",
    status: config.github.requireApprovalForWebhooks ? "pending_approval" : "queued"
  }, workspace, config.pipeline);
  await store.appendEvent({
    jobId: job.job.id,
    type: "github.webhook",
    message: `GitHub ${eventName} queued a session`,
    payload: {
      eventName,
      installationId: command.installationId,
      repository: {
        fullName: command.repository.fullName,
        cloneUrl: command.repository.cloneUrl,
        defaultBranch: command.repository.defaultBranch,
        installationId: command.installationId
      },
      issueNumber: command.issueNumber ?? null,
      pullRequestNumber: command.pullRequestNumber ?? null,
      commentId: command.commentId ?? null,
      sender: command.sender ?? null
    }
  });
  if (config.github.requireApprovalForWebhooks) {
    const approval = await store.createApproval({
      jobId: job.job.id,
      source: "github",
      externalId: command.commentId ? String(command.commentId) : null,
      requestedBy: command.sender ?? null
    });
    await store.appendEvent({
      jobId: job.job.id,
      type: "approval.requested",
      message: "GitHub-created job is waiting for approval",
      payload: { approvalId: approval.id, source: "github" }
    });
  }
  return job;
}


async function syncGithubRepositoriesIfStale(source: GithubRepositorySyncSource) {
  const now = Date.now();
  if (githubRepositorySyncInFlight) return githubRepositorySyncInFlight;
  if (now - githubRepositorySyncLastSucceededAt < GITHUB_REPOSITORY_SYNC_TTL_MS) {
    return { source, skipped: true, reason: "fresh" };
  }
  githubRepositorySyncInFlight = syncGithubRepositories(source)
    .then((result) => {
      githubRepositorySyncLastSucceededAt = Date.now();
      return result;
    })
    .finally(() => {
      githubRepositorySyncInFlight = null;
    });
  return githubRepositorySyncInFlight;
}

async function syncGithubRepositories(source: GithubRepositorySyncSource) {
  if (!config.github.enabled) return { source, enabled: false, installations: 0, repositories: 0 };
  const auth = await githubAppAuthFromConfig(config.github);
  if (!auth) return { source, enabled: true, configured: false, installations: 0, repositories: 0 };
  const installations = await listGitHubAppInstallations(auth);
  let repositoryCount = 0;
  for (const installation of installations) {
    await store.upsertGitHubInstallation({
      installationId: installation.installationId,
      accountLogin: installation.accountLogin,
      accountType: installation.accountType,
      appSlug: installation.appSlug
    });
    const repositories = await listGitHubInstallationRepositories(auth, installation.installationId);
    for (const repository of repositories) {
      await store.upsertGitHubRepository({
        repositoryId: repository.repositoryId,
        installationId: installation.installationId,
        fullName: repository.fullName,
        private: repository.private,
        defaultBranch: repository.defaultBranch,
        cloneUrl: repository.cloneUrl,
        htmlUrl: repository.htmlUrl
      });
      repositoryCount += 1;
    }
  }
  return { source, enabled: true, configured: true, installations: installations.length, repositories: repositoryCount };
}

function githubRepositorySummaries(repositories: GitHubRepository[]) {
  return repositories.map((repository) => ({
    id: `github:${repository.fullName}`,
    label: repository.fullName,
    fullName: repository.fullName,
    defaultBranch: repository.defaultBranch,
    htmlUrl: repository.htmlUrl,
    private: repository.private,
    updatedAt: repository.updatedAt
  }));
}

function externalActionFromBody(value: unknown): ExternalAction | null {
  if (typeof value !== "string") return null;
  return (EXTERNAL_ACTIONS as readonly string[]).includes(value) ? value as ExternalAction : null;
}

function jobModeFromBody(value: unknown): JobMode {
  if (typeof value !== "string") return "full";
  const mode = value.trim().toLowerCase();
  return (JOB_MODES as readonly string[]).includes(mode) ? mode as JobMode : "full";
}

function workflowProfileFromBody(value: unknown, fallback: string | null = null): string | null {
  if (typeof value !== "string") return fallback;
  const profile = value.trim();
  if (!profile) return fallback;
  if (!config.workflowProfiles.profiles[profile]) {
    throw new RequestError(400, "workflow_profile_not_found", `Unknown workflow profile: ${profile}`);
  }
  return profile;
}

function isActiveSessionStatus(status: string): boolean {
  return status === "pending_approval" || status === "queued" || status === "running";
}

function continuationTitle(title: string): string {
  const trimmed = title.trim();
  return trimmed ? `${trimmed} (continued)` : "Continued session";
}

function bodyRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function loopRunRequestFromBody(value: unknown): LoopRunRequest {
  const body = bodyRecord(value);
  const source = bodyRecord(body.source);
  const owner = String(source.owner ?? "").trim();
  const repo = String(source.repo ?? "").trim();
  const number = Number(source.number);
  if (!owner || !repo || !Number.isInteger(number) || number < 1) {
    throw new RequestError(400, "loop_source_required", "Loop run source must include owner, repo and issue number");
  }
  return {
    source: {
      kind: source.kind === "github_project_item" ? "github_project_item" : "github_issue",
      owner,
      repo,
      number,
      projectItemId: stringBody(source, "projectItemId") ?? undefined,
      url: stringBody(source, "url") ?? undefined
    },
    ticket: body.ticket && typeof body.ticket === "object" && !Array.isArray(body.ticket) ? body.ticket as LoopRunRequest["ticket"] : undefined,
    spec: body.spec && typeof body.spec === "object" && !Array.isArray(body.spec) ? body.spec as LoopRunRequest["spec"] : null,
    triage: body.triage && typeof body.triage === "object" && !Array.isArray(body.triage) ? body.triage as LoopRunRequest["triage"] : null,
    executor: typeof body.executor === "string" ? body.executor as LoopRunRequest["executor"] : config.loopEngineering.defaults.executor,
    agentProfile: typeof body.agentProfile === "string" ? body.agentProfile.trim() : config.loopEngineering.defaults.agentProfile,
    requestedBy: stringBody(body, "requestedBy")
  };
}

async function memoryScopeFromRequest(input: Record<string, unknown>): Promise<{ repoId: string; workspace: WorkspaceConfig }> {
  const workspaceId = stringBody(input, "workspaceId") ?? config.workspaceRoot.id;
  // Memory is scoped to the working root by default (notes that apply across the repos there).
  if (workspaceId === config.workspaceRoot.id) {
    return { repoId: config.workspaceRoot.id, workspace: config.workspaceRoot };
  }
  const repositoryName = workspaceId.startsWith("github:") ? normalizeRepositorySpec(workspaceId) : null;
  if (repositoryName) {
    const repository = await store.getGitHubRepository(repositoryName);
    if (!repository) throw new RequestError(404, "github_repository_not_registered", `GitHub repository is not registered: ${repositoryName}`);
    return {
      repoId: repository.fullName,
      workspace: workspaceFromGitHubRepository(repository)
    };
  }
  let workspace: WorkspaceConfig;
  try {
    workspace = workspaceById(config, workspaceId);
  } catch {
    throw new RequestError(404, "workspace_not_found", `Workspace is not configured: ${workspaceId}`);
  }
  const repoId = workspace.source?.type === "github" ? workspace.source.repository : workspace.id;
  return { repoId, workspace };
}

async function workspaceSelectionFromInternalRequest(body: Record<string, unknown>, prompt: string): Promise<WorkspaceSelection> {
  await syncGithubRepositoriesIfStale("auto").catch((error) => console.warn(`GitHub repository sync skipped: ${error instanceof Error ? error.message : String(error)}`));
  const explicit = await explicitWorkspacesFromBody(body);
  if (explicit.length) return workspaceSelection(explicit);

  const inferred = await inferWorkspacesFromPrompt(prompt);
  if (inferred.length) return workspaceSelection(inferred);

  throw new RequestError(
    409,
    "workspace_clarification_required",
    "Choose one or more repos/workspaces for this session.",
    { suggestions: await workspaceClarificationSuggestions(prompt), multiple: true }
  );
}

async function explicitWorkspacesFromBody(body: Record<string, unknown>): Promise<WorkspaceConfig[]> {
  const workspaces: WorkspaceConfig[] = [];
  for (const repositoryName of repositoryNamesFromBody(body)) {
    const repository = await store.getGitHubRepository(repositoryName);
    if (!repository) {
      throw new RequestError(404, "github_repository_not_registered", `GitHub repository is not registered: ${repositoryName}`);
    }
    workspaces.push(workspaceFromGitHubRepository(repository));
  }
  for (const workspaceId of workspaceIdsFromBody(body)) {
    try {
      workspaces.push(workspaceById(config, workspaceId));
    } catch {
      throw new RequestError(404, "workspace_not_found", `Workspace is not configured: ${workspaceId}`);
    }
  }
  return dedupeWorkspaces(workspaces);
}

function workspaceSelection(workspaces: WorkspaceConfig[]): WorkspaceSelection {
  const selected = dedupeWorkspaces(workspaces);
  if (selected.length <= 1) {
    const workspace = selected[0];
    if (!workspace) throw new RequestError(400, "workspace_required", "No workspace was provided.");
    return { workspace, multiRepoWorkspaces: [] };
  }
  const id = `multi:${randomUUID()}`;
  return {
    workspace: {
      id,
      label: `Multi-repo session (${selected.length} repos)`,
      path: join(config.github.cloneRoot ?? "/tmp/ai-dev-team-github", "_multi", id.replace(/^multi:/, "")),
      isolation: { ...config.workspaceIsolation, mode: "shared", cleanup: config.workspaceIsolation.cleanup ?? "never", subagents: "shared" },
      instructionFiles: ["AGENTS.md", "MULTI_REPO_WORKSPACE.md"]
    },
    multiRepoWorkspaces: selected
  };
}

async function inferWorkspacesFromPrompt(prompt: string): Promise<WorkspaceConfig[]> {
  const suggestions = await workspaceClarificationSuggestions(prompt);
  const strong = suggestions.filter((suggestion) => suggestion.score >= 25);
  if (strong.length > 1) {
    const workspaces = await Promise.all(strong.map(workspaceFromSuggestion));
    return dedupeWorkspaces(workspaces.filter((workspace): workspace is WorkspaceConfig => Boolean(workspace)));
  }
  if (strong.length === 1) {
    const workspace = await workspaceFromSuggestion(strong[0]);
    return workspace ? [workspace] : [];
  }
  return [];
}

async function appendMultiRepoSelectionEvent(jobId: string, selection: WorkspaceSelection, source: "web" | "ai_team" | "github"): Promise<void> {
  if (!selection.multiRepoWorkspaces.length) return;
  await store.appendEvent({
    jobId,
    type: "job.multi_repo",
    message: `Selected ${selection.multiRepoWorkspaces.length} repositories for this session`,
    payload: {
      source,
      workspaces: selection.multiRepoWorkspaces.map((workspace) => workspacePayload(workspace))
    }
  });
}

async function workspaceFromExistingJob(job: { workspaceId: string }): Promise<WorkspaceConfig> {
  if (job.workspaceId.startsWith("multi:")) {
    return {
      id: job.workspaceId,
      label: "Multi-repo session",
      path: "workspacePath" in job && typeof job.workspacePath === "string" ? job.workspacePath : join(config.github.cloneRoot ?? "/tmp/ai-dev-team-github", "_multi", job.workspaceId.replace(/^multi:/, "")),
      isolation: { ...config.workspaceIsolation, mode: "shared", cleanup: config.workspaceIsolation.cleanup ?? "never", subagents: "shared" },
      instructionFiles: ["AGENTS.md", "MULTI_REPO_WORKSPACE.md"]
    };
  }
  const repositoryName = job.workspaceId.startsWith("github:") ? normalizeRepositorySpec(job.workspaceId) : null;
  if (repositoryName) {
    const repository = await store.getGitHubRepository(repositoryName);
    if (!repository) throw new RequestError(404, "github_repository_not_registered", `GitHub repository is not registered: ${repositoryName}`);
    return workspaceFromGitHubRepository(repository);
  }
  return workspaceById(config, job.workspaceId);
}

async function copyMultiRepoSelectionEvent(sourceJobId: string, targetJobId: string, source: "web" | "ai_team"): Promise<void> {
  const event = (await store.listEvents(sourceJobId)).find((item) => item.type === "job.multi_repo");
  const workspaces = Array.isArray(event?.payload.workspaces) ? event.payload.workspaces : null;
  if (!workspaces?.length) return;
  await store.appendEvent({
    jobId: targetJobId,
    type: "job.multi_repo",
    message: `Selected ${workspaces.length} repositories for this session`,
    payload: { source, workspaces, parentJobId: sourceJobId }
  });
}

async function hasMultiRepoSelectionEvent(jobId: string): Promise<boolean> {
  return (await store.listEvents(jobId)).some((item) => item.type === "job.multi_repo" && Array.isArray(item.payload.workspaces) && item.payload.workspaces.length > 1);
}

function workspaceFromGitHubRepository(repository: GitHubRepository): WorkspaceConfig {
  return {
    id: `github:${repository.fullName}`,
    label: repository.fullName,
    path: repository.cloneUrl,
    isolation: { ...config.workspaceIsolation, mode: "worktree" as const },
    source: {
      type: "github" as const,
      repository: repository.fullName,
      cloneUrl: repository.cloneUrl,
      defaultBranch: repository.defaultBranch ?? undefined,
      installationId: repository.installationId
    }
  };
}

function repositoryPayloadFromWorkspace(workspace: WorkspaceConfig): Record<string, unknown> | null {
  if (workspace.source?.type !== "github") return null;
  return {
    fullName: workspace.source.repository,
    cloneUrl: workspace.source.cloneUrl,
    defaultBranch: workspace.source.defaultBranch,
    installationId: workspace.source.installationId,
    issueNumber: workspace.source.issueNumber,
    pullRequestNumber: workspace.source.pullRequestNumber
  };
}

function workspacePayload(workspace: WorkspaceConfig): Record<string, unknown> {
  return {
    workspaceId: workspace.id,
    label: workspace.label,
    path: workspace.path,
    directoryName: workspaceDirectoryName(workspace),
    repository: workspace.source?.type === "github" ? workspace.source.repository : null,
    cloneUrl: workspace.source?.type === "github" ? workspace.source.cloneUrl : null,
    defaultBranch: workspace.source?.type === "github" ? workspace.source.defaultBranch ?? null : null,
    installationId: workspace.source?.type === "github" ? workspace.source.installationId : null
  };
}

function repositoryNamesFromBody(body: Record<string, unknown>): string[] {
  const values = [
    ...stringListBody(body, "repositories"),
    ...stringListBody(body, "repository"),
    ...stringListBody(body, "repo"),
    ...stringListBody(body, "repos"),
    ...stringListBody(body, "workspaceIds")
      .filter((value) => value.startsWith("github:"))
      .map((value) => value.replace(/^github:/, "")),
    ...stringListBody(body, "workspaceId")
      .filter((value) => value.startsWith("github:"))
      .map((value) => value.replace(/^github:/, ""))
  ];
  return dedupeStrings(values.map(normalizeRepositorySpec).filter((value): value is string => Boolean(value)));
}

function workspaceIdsFromBody(body: Record<string, unknown>): string[] {
  return dedupeStrings([
    ...stringListBody(body, "workspaceIds"),
    ...stringListBody(body, "workspaceId")
  ].filter((value) => value !== "__auto__" && value !== "auto" && !value.startsWith("github:")));
}

function stringListBody(body: Record<string, unknown>, key: string): string[] {
  const value = body[key];
  if (Array.isArray(value)) {
    return value.flatMap((item) => typeof item === "string" ? splitSourceList(item) : []);
  }
  return typeof value === "string" ? splitSourceList(value) : [];
}

function splitSourceList(value: string): string[] {
  return value
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function dedupeWorkspaces(workspaces: WorkspaceConfig[]): WorkspaceConfig[] {
  const seen = new Set<string>();
  const output: WorkspaceConfig[] = [];
  for (const workspace of workspaces) {
    const key = workspace.source?.type === "github" ? `github:${workspace.source.repository}` : workspace.id;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(workspace);
  }
  return output;
}

function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    output.push(value);
  }
  return output;
}

function workspaceDirectoryName(workspace: WorkspaceConfig): string {
  const sourceName = workspace.source?.type === "github" ? workspace.source.repository : workspace.id;
  return stableWorkspacePathName(sourceName);
}

function stripRepoPrefix(prompt: string): string {
  return prompt.replace(/^repo(?:=|\s+)[^\s]+\s+/i, "").trim() || prompt;
}

function repositoryFromInput(body: Record<string, unknown>, prompt: string): string | null {
  return normalizeRepositorySpec(stringBody(body, "repository") ?? stringBody(body, "repo")) ?? githubRepositoryFromText(prompt);
}

function githubRepositoryFromText(text: string): string | null {
  const explicit = text.match(/\brepo(?:=|\s+)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?)/i);
  if (explicit) return normalizeRepositorySpec(explicit[1]);
  const url = text.match(/github\.com[:\/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\.git)?/i);
  if (url) return normalizeRepositorySpec(url[1]);
  return null;
}

async function workspaceClarificationSuggestions(prompt: string): Promise<WorkspaceClarificationSuggestion[]> {
  const githubRepositories = await store.listGitHubRepositories();
  const text = prompt.toLowerCase();
  const suggestions = [
    ...githubRepositories.map((repository) => ({
      kind: "github" as const,
      value: `github:${repository.fullName}`,
      label: repository.fullName,
      repository: repository.fullName,
      score: sourceMentionScore(text, [repository.fullName, repository.fullName.split("/").at(-1) ?? ""])
    })),
    ...config.workspaces.map((workspace) => ({
      kind: "workspace" as const,
      value: workspace.id,
      label: workspace.label,
      workspaceId: workspace.id,
      score: sourceMentionScore(text, [workspace.id, workspace.label])
    }))
  ];
  return suggestions
    .sort((left, right) => right.score - left.score || left.label.localeCompare(right.label))
    .slice(0, 8);
}

async function workspaceFromSuggestion(suggestion: WorkspaceClarificationSuggestion): Promise<WorkspaceConfig | null> {
  if (suggestion.kind === "workspace" && suggestion.workspaceId) {
    return workspaceById(config, suggestion.workspaceId);
  }
  if (suggestion.kind === "github" && suggestion.repository) {
    const repository = await store.getGitHubRepository(suggestion.repository);
    return repository ? workspaceFromGitHubRepository(repository) : null;
  }
  return null;
}

function sourceMentionScore(text: string, aliases: string[]): number {
  let score = 0;
  for (const alias of aliases) {
    const normalized = alias.trim().toLowerCase();
    if (!normalized) continue;
    if (containsAliasToken(text, normalized)) score = Math.max(score, normalized.includes("/") ? 40 : 25);
    const words = normalized.split(/[^a-z0-9]+/).filter((part) => part.length >= 3);
    if (words.length && words.every((word) => containsAliasToken(text, word))) score = Math.max(score, 20);
  }
  return score;
}

function containsAliasToken(text: string, alias: string): boolean {
  const pattern = new RegExp(`(^|[^a-z0-9_.-])${escapeRegExp(alias)}($|[^a-z0-9_.-])`, "i");
  return pattern.test(text);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeRepositorySpec(value: string | null): string | null {
  if (!value) return null;
  const githubUrl = value.match(/github\.com[:\/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\.git)?/i);
  const candidate = (githubUrl?.[1] ?? value).replace(/^github:/i, "").replace(/[),.;]+$/, "").replace(/\.git$/i, "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(candidate)) return null;
  return candidate;
}

function optionalBooleanBody(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    if (["1", "true", "yes", "y"].includes(clean)) return true;
    if (["0", "false", "no", "n"].includes(clean)) return false;
  }
  return fallback;
}

interface WorkspaceClarificationSuggestion {
  kind: "github" | "workspace";
  value: string;
  label: string;
  repository?: string;
  workspaceId?: string;
  score: number;
}

interface WorkspaceSelection {
  workspace: WorkspaceConfig;
  multiRepoWorkspaces: WorkspaceConfig[];
}

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
  }
}

function requestErrorPayload(error: RequestError): Record<string, unknown> {
  return { error: error.code, message: error.message, ...error.details };
}


async function approveJob(jobId: string, approvalId: string, actor: string | null, reason: string): Promise<void> {
  await decidePendingApproval(store, { jobId, approvalId, decision: "approved", actor, reason });
}

async function denyJob(jobId: string, approvalId: string, actor: string | null, reason: string): Promise<void> {
  await decidePendingApproval(store, { jobId, approvalId, decision: "denied", actor, reason });
}

function decisionApprovalId(body: unknown): string | null {
  const approvalId = String(bodyRecord(body).approvalId ?? "").trim();
  return approvalId || null;
}

function approvalSummary(approval: Approval | null, jobStatus: Job["status"]): { id: string; action: ExternalAction | null } | null {
  if (!approval) return null;
  if (approval.action && (jobStatus === "aborted" || jobStatus === "failed")) return null;
  if (!approval.action && jobStatus !== "pending_approval") return null;
  return { id: approval.id, action: approval.action };
}


function requireInternalAuth(request: express.Request, response: express.Response, next: express.NextFunction): void {
  const expected = process.env.AI_DEV_TEAM_INTERNAL_TOKEN?.trim();
  if (!expected) {
    response.status(503).json({ error: "internal_api_not_configured" });
    return;
  }
  const provided = bearerToken(request.header("authorization")) ?? String(request.header("x-ai-dev-team-token") ?? "").trim();
  if (!provided || !safeTokenEqual(provided, expected)) {
    response.status(401).json({ error: "unauthorized" });
    return;
  }
  next();
}

function bearerToken(header: string | undefined): string | null {
  const match = String(header ?? "").match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = Number(value ?? fallback);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(numeric)));
}

/** Walk parentJobId links up to the root, capping depth at 20. */
async function threadRootOf(
  jobId: string,
  parentMap: Map<string, string | null>,
  store: PostgresJobStore
): Promise<string> {
  let current = jobId;
  let depth = 0;
  const visited = new Set<string>();
  while (depth < 20) {
    if (visited.has(current)) break;
    visited.add(current);
    const parentId = parentMap.get(current);
    if (parentId === undefined) {
      // Parent not in the initial listJobs window; fetch it directly.
      const parentJob = await store.getJob(current);
      if (!parentJob) break;
      const events = await store.listEvents(current);
      const parentEvent = events.find((event) =>
        event.type === "session.forked" || event.type === "session.resumed" ||
        event.type === "session.continued" || event.type === "session.promoted"
      );
      const pid = typeof parentEvent?.payload.parentJobId === "string" ? parentEvent.payload.parentJobId : null;
      parentMap.set(current, pid);
      if (!pid) return current;
      current = pid;
      depth++;
      continue;
    }
    if (!parentId) return current;
    current = parentId;
    depth++;
  }
  return current;
}

/** Follow the active-leaf chain: root → continued/promoted children only, picking most recent at each fork. */
function activeLeafChain(
  rootId: string,
  parentMap: Map<string, string | null>,
  relationMap: Map<string, string | null>,
  jobs: JobWithSteps[]
): string[] {
  const chain: string[] = [rootId];
  const jobMap = new Map(jobs.map((j) => [j.job.id, j.job]));
  let current = rootId;
  while (true) {
    const children = jobs
      .filter((j) => {
        const parentId = parentMap.get(j.job.id);
        if (parentId !== current) return false;
        const relation = relationMap.get(j.job.id);
        return relation === "session.continued" || relation === "session.promoted";
      })
      .sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt));
    if (children.length === 0) break;
    current = children[0].job.id;
    chain.push(current);
  }
  return chain;
}

function safeTokenEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}

function stringBody(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function internalJobReport(job: Awaited<ReturnType<PostgresJobStore["getJob"]>>, events: Awaited<ReturnType<PostgresJobStore["listEvents"]>>) {
  if (!job) return null;
  const completion = [...events].reverse().find((event) => event.type === "pipeline.completed" || event.type === "pipeline.failed" || event.type === "pipeline.aborted");
  const metricsEvent = [...events].reverse().find((event) => event.type === "pipeline.metrics");
  const pullRequestEvent = [...events].reverse().find((event) => event.type === "github.pull_request");
  const loopSourceEvent = [...events].reverse().find((event) => event.type === "loop.source");
  const loopSpecEvent = [...events].reverse().find((event) => event.type === "loop.spec");
  const loopExecutorEvent = [...events].reverse().find((event) => event.type === "loop.executor");
  const loopProjectEvent = [...events].reverse().find((event) => event.type === "loop.project_status");
  const latestMeaningful = [...events].reverse().find((event) => !quietInternalEvent(event.type));
  const completionPayload = completion?.payload ?? {};
  const metrics = metricsRecord(metricsEvent?.payload.metrics ?? completionPayload.metrics);
  const verification = metricsRecord(completionPayload.verification);
  const qualityGate = metricsRecord(completionPayload.qualityGate);
  const fullReport = stringPayload(completionPayload, "fullReport") ?? stringPayload(completionPayload, "summary") ?? job.job.errorMessage ?? "";
  const summary = stringPayload(completionPayload, "slackSummary") ?? summarizeForSlack(fullReport, job.job.status);
  return {
    status: job.job.status,
    mode: job.job.mode,
    result: stringPayload(completionPayload, "reviewStatus") ?? job.job.status,
    latest: latestMeaningful ? { type: latestMeaningful.type, message: latestMeaningful.message, createdAt: latestMeaningful.createdAt } : null,
    cost: metrics ? {
      totalCostUsd: metrics.totalCostUsd,
      inputTokens: metrics.inputTokens,
      outputTokens: metrics.outputTokens,
      budgetStatus: metrics.budgetStatus,
      delegateCount: metrics.delegateCount,
      stepCount: metrics.stepCount
    } : null,
    verification: verification ? {
      status: verification.status,
      summary: verification.summary,
      commands: verification.commands
    } : null,
    qualityGate: qualityGate ? {
      status: qualityGate.status,
      reason: qualityGate.reason,
      publishAllowed: qualityGate.publishAllowed
    } : null,
    pullRequest: pullRequestEvent ? {
      url: stringPayload(pullRequestEvent.payload, "pullRequestUrl"),
      number: pullRequestEvent.payload.pullRequestNumber ?? null,
      repository: pullRequestEvent.payload.repository ?? null
    } : null,
    loop: loopSourceEvent ? {
      source: loopSourceEvent.payload.source ?? null,
      sourceKey: stringPayload(loopSourceEvent.payload, "sourceKey"),
      ticketUrl: stringPayload(loopSourceEvent.payload, "ticketUrl"),
      spec: loopSpecEvent?.payload ?? null,
      executor: loopExecutorEvent?.payload ?? null,
      projectStatus: loopProjectEvent?.payload ?? null
    } : null,
    summary,
    fullReport
  };
}

function quietInternalEvent(type: string): boolean {
  const normalized = type.toLowerCase();
  return normalized.startsWith("pi.")
    || normalized === "message.delta"
    || normalized === "thinking.delta"
    || normalized === "message.end"
    || normalized.endsWith(".update")
    || normalized.endsWith(".start")
    || normalized.endsWith("_start")
    || normalized === "pipeline.metrics";
}

function summarizeForSlack(report: string, status: string): string {
  const lines = report
    .replace(/\r\n/g, "\n")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
    .filter((line) => !/^AI_DEV_TEAM_REVIEW_STATUS:/i.test(line.trim()))
    .filter((line) => !/^[-*]\s*(repository|worktree|reviewed|reviewers)\b/i.test(line.trim()));
  return (lines.slice(0, 18).join("\n").trim() || `Job finished with status: ${status}.`).slice(0, 3800);
}

function stringPayload(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function metricsRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
