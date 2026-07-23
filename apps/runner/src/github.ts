import type { AppConfig, ExternalActionPolicyConfig, Job, JobEvent, JobStore, JobStep, WorkspaceConfig } from "@borge-labs/ai-dev-team-core";
import { evaluateExternalActionPolicy, githubApi, githubAppAuthFromConfig, redactSecrets } from "@borge-labs/ai-dev-team-core";
import { assertSafeGitRepository, collectWorkspacePatch, expectedGitHubRemoteUrl, git, hardenedGit, pushGitHubBranchWithAuth } from "./workspace.js";

const PR_REPORT_RECENT_EVENT_LIMIT = 1000;

export async function publishGitHubPullRequest(store: JobStore, config: AppConfig, job: Job, workspace: WorkspaceConfig): Promise<void> {
  const source = workspace.source;
  if (!config.github.publishPullRequests || source?.type !== "github") return;

  const existingPullRequest = await existingPullRequestEvent(store, job.id, source.repository);
  if (existingPullRequest) {
    await store.appendEvent({
      jobId: job.id,
      type: "github.publish.skipped",
      message: "GitHub pull request already recorded for this job",
      payload: {
        repository: source.repository,
        pullRequestUrl: existingPullRequest.pullRequestUrl,
        pullRequestNumber: existingPullRequest.pullRequestNumber
      }
    });
    return;
  }

  const publicationPolicy = await githubPublicationPolicyDecision(store, config.externalActions, job.id);
  if (!publicationPolicy.allowed) {
    await store.appendEvent({
      jobId: job.id,
      type: "github.publish.skipped",
      message: "GitHub publication is not allowed by externalActions policy",
      payload: { repository: source.repository, evaluations: publicationPolicy.evaluations }
    });
    return;
  }

  const baseSha = source.baseSha;
  if (!baseSha) throw new Error("GitHub publication requires the trusted base SHA captured during workspace preparation");
  const reviewedPatch = await collectWorkspacePatch(workspace);
  const changes = await publishableGitChanges(workspace.path, baseSha);
  if (!reviewedPatch || (!changes.hasUncommittedChanges && changes.aheadCount === 0)) {
    await store.appendEvent({
      jobId: job.id,
      type: "github.publish.skipped",
      message: "No GitHub diff to publish",
      payload: { repository: source.repository }
    });
    return;
  }

  const auth = await githubAppAuthFromConfig(config.github);
  if (!auth) throw new Error("GitHub App credentials are required to publish pull requests");
  const branch = `${config.github.branchPrefix}/${job.id}`;
  const baseBranch = source.defaultBranch ?? "main";
  const remoteUrl = expectedGitHubRemoteUrl(config.github.apiBaseUrl, source.repository);
  const publicationTitle = githubPublicationTitle();

  await hardenedGit(["checkout", "-B", branch], workspace.path);
  if (changes.hasUncommittedChanges) {
    await hardenedGit(["add", "-A"], workspace.path);
    await hardenedGit([
      "-c", "user.name=AI Dev Team",
      "-c", "user.email=ai-dev-team@users.noreply.github.com",
      "commit", "-m", publicationTitle
    ], workspace.path);
  }
  const publicationHead = (await git(["rev-parse", "--verify", "HEAD^{commit}"], workspace.path)).stdout.trim();
  const [publicationPatch, publicationStatus] = await Promise.all([
    git(["diff", "--no-ext-diff", "--no-textconv", "--binary", baseSha, publicationHead, "--", "."], workspace.path),
    git(["status", "--porcelain"], workspace.path)
  ]);
  if (publicationPatch.stdout !== reviewedPatch.diff || publicationStatus.stdout.trim()) {
    throw new Error("Workspace changed after GitHub publication review; refusing to push an unreviewed patch");
  }
  await pushGitHubBranchWithRetry(
    store,
    job.id,
    source.repository,
    auth,
    source.installationId,
    workspace.path,
    branch,
    publicationHead,
    remoteUrl,
    baseBranch,
    baseSha
  );

  const [owner, repo] = source.repository.split("/");
  if (!owner || !repo) throw new Error(`invalid GitHub repository: ${source.repository}`);
  await assertGitHubBaseUnchanged(auth, source.installationId, owner, repo, baseBranch, baseSha);
  const body = redactGitHubBoundText(await buildPullRequestBody(store, config, job, workspace));
  const pull = await githubApi<Record<string, unknown>>(auth, source.installationId, `/repos/${owner}/${repo}/pulls`, {
    method: "POST",
    body: JSON.stringify({
      title: publicationTitle,
      head: branch,
      base: baseBranch,
      body
    })
  }).catch(async (error) => {
    if (!(error instanceof Error) || !error.message.includes("Validation Failed")) throw error;
    const pulls = await githubApi<Array<Record<string, unknown>>>(auth, source.installationId, `/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open`);
    if (!pulls[0]) throw error;
    return pulls[0];
  });

  const htmlUrl = typeof pull.html_url === "string" ? pull.html_url : null;
  await store.appendEvent({
    jobId: job.id,
    type: "github.pull_request",
    message: htmlUrl ? `Opened GitHub pull request: ${htmlUrl}` : "Opened GitHub pull request",
    payload: {
      repository: source.repository,
      branch,
      pullRequestUrl: htmlUrl,
      pullRequestNumber: typeof pull.number === "number" ? pull.number : null
    }
  });

  const issueNumber = source.issueNumber ?? source.pullRequestNumber;
  if (issueNumber) {
    await githubApi(auth, source.installationId, `/repos/${owner}/${repo}/issues/${issueNumber}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: redactGitHubBoundText(htmlUrl ? `AI Dev Team finished and opened ${htmlUrl}` : "AI Dev Team finished and opened a pull request.") })
    }).catch(() => undefined);
  }
}

async function pushGitHubBranchWithRetry(
  store: JobStore,
  jobId: string,
  repository: string,
  auth: NonNullable<Awaited<ReturnType<typeof githubAppAuthFromConfig>>>,
  installationId: number,
  workspacePath: string,
  branch: string,
  publicationHead: string,
  remoteUrl: string,
  baseBranch: string,
  baseSha: string
): Promise<void> {
  const maxAttempts = 2;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await pushGitHubBranchWithAuth(auth, installationId, workspacePath, branch, publicationHead, remoteUrl, baseBranch, baseSha);
      return;
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isRetryableGitHubPushError(error)) throw error;
      await store.appendEvent({
        jobId,
        type: "github.publish.retry",
        message: "Retrying GitHub push with a fresh installation token",
        payload: {
          repository,
          branch,
          attempt,
          nextAttempt: attempt + 1,
          reason: gitErrorSummary(error)
        }
      });
    }
  }
  throw lastError;
}

export function isRetryableGitHubPushError(error: unknown): boolean {
  const text = gitErrorSummary(error).toLowerCase();
  return [
    "invalid username or token",
    "authentication failed",
    "could not read username",
    "terminal prompts disabled",
    "connection reset",
    "failed to connect",
    "the remote end hung up unexpectedly",
    "early eof",
    "http/2 stream",
    "http2: client connection lost",
    "timed out",
    "timeout",
    "tls",
    "temporarily unavailable",
    "internal server error",
    "bad gateway",
    "service unavailable",
    "gateway timeout"
  ].some((pattern) => text.includes(pattern));
}

function gitErrorSummary(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 1000);
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    return [record.message, record.stderr, record.stdout]
      .filter((value): value is string => typeof value === "string")
      .join("\n")
      .slice(0, 1000);
  }
  return String(error).slice(0, 1000);
}

export async function publishableGitChanges(workspacePath: string, baseSha: string): Promise<{ hasUncommittedChanges: boolean; aheadCount: number }> {
  if (!/^[0-9a-f]{40,64}$/i.test(baseSha)) throw new Error("invalid trusted GitHub base SHA");
  await assertSafeGitRepository(workspacePath);
  await git(["merge-base", "--is-ancestor", baseSha, "HEAD"], workspacePath).catch(() => {
    throw new Error("Workspace HEAD is not descended from the trusted GitHub base");
  });
  const status = await git(["status", "--porcelain"], workspacePath);
  return {
    hasUncommittedChanges: Boolean(status.stdout.trim()),
    aheadCount: await aheadCommitCount(workspacePath, baseSha)
  };
}

export async function githubPublicationPolicyDecision(
  store: JobStore,
  policy: ExternalActionPolicyConfig,
  jobId: string
): Promise<{
  allowed: boolean;
  evaluations: Array<ReturnType<typeof evaluateExternalActionPolicy>>;
}> {
  const actions = ["push_branch", "open_pull_request"] as const;
  const evaluations = [];
  for (const action of actions) {
    const approval = await store.getApprovalForAction(jobId, action);
    evaluations.push(evaluateExternalActionPolicy(policy, action, approval?.status ?? null));
  }
  return { allowed: evaluations.every((evaluation) => evaluation.decision === "allow"), evaluations };
}

async function aheadCommitCount(workspacePath: string, baseSha: string): Promise<number> {
  const count = await git(["rev-list", "--count", `${baseSha}..HEAD`], workspacePath);
  const parsed = Number(count.stdout.trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

async function assertGitHubBaseUnchanged(
  auth: NonNullable<Awaited<ReturnType<typeof githubAppAuthFromConfig>>>,
  installationId: number,
  owner: string,
  repo: string,
  baseBranch: string,
  baseSha: string
): Promise<void> {
  const ref = await githubApi<Record<string, unknown>>(
    auth,
    installationId,
    `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`
  );
  const object = ref.object && typeof ref.object === "object" && !Array.isArray(ref.object)
    ? ref.object as Record<string, unknown>
    : null;
  if (object?.sha !== baseSha) {
    throw new Error("GitHub base branch changed after workspace preparation; refusing to open a mismatched pull request");
  }
}

function githubPublicationTitle(): string {
  return "AI Dev Team proposed update";
}

/** Final boundary for every human-readable string sent to GitHub. */
export function redactGitHubBoundText(value: string): string {
  return redactSecrets(value)
    .replace(/\b((?:access|auth|api)[_-]?token|client[_-]?secret|password)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .slice(0, 60_000);
}

async function existingPullRequestEvent(store: JobStore, jobId: string, repository: string): Promise<{ pullRequestUrl: string | null; pullRequestNumber: number | null } | null> {
  const event = (await listEventsForReport(store, jobId))
    .filter((item) => item.type === "github.pull_request")
    .filter((item) => item.payload.repository === repository)
    .at(-1);
  if (!event) return null;
  const pullRequestUrl = typeof event.payload.pullRequestUrl === "string" ? event.payload.pullRequestUrl : null;
  const pullRequestNumber = typeof event.payload.pullRequestNumber === "number" ? event.payload.pullRequestNumber : null;
  return { pullRequestUrl, pullRequestNumber };
}

export function usageSummarySection(events: JobEvent[], config: AppConfig): string | null {
  const summary = usageMetricsFromEvents(events, config);
  if (!summary) return null;
  const { record, source } = summary;
  const lines = [
    `- Cost: ${costSummary(record)} (${String(record.budgetStatus ?? "under_soft_cap").replaceAll("_", " ")})`,
    `- Tokens: ${Number(record.inputTokens ?? 0)} input, ${Number(record.outputTokens ?? 0)} output`,
    `- Steps: ${Number(record.stepCount ?? 0)}; delegates: ${Number(record.delegateCount ?? 0)}`
  ];
  if (source !== "pipeline.metrics") lines.push(`- Source: ${source}`);
  if (config.budget.jobSoftCapUsd !== null || config.budget.jobHardCapUsd !== null) {
    lines.push(`- Caps: soft ${formatCap(config.budget.jobSoftCapUsd)}, hard ${formatCap(config.budget.jobHardCapUsd)}`);
  }
  const modelLines = modelMetrics(record.models);
  if (modelLines.length) {
    lines.push("- Models:");
    lines.push(...modelLines.map((line) => `  - ${line}`));
  }
  return lines.join("\n");
}

function usageMetricsFromEvents(events: JobEvent[], config: AppConfig): { record: Record<string, unknown>; source: string } | null {
  const pipeline = latestMetricsRecord(events, "pipeline.metrics");
  const observed = latestMetricsRecord(events, "observability.usage");
  const messageUsage = messageEndUsageMetrics(events, config);
  if (pipeline && (hasMeasuredUsage(pipeline) || !messageUsage)) return { record: pipeline, source: "pipeline.metrics" };
  if (observed && (hasMeasuredUsage(observed) || !messageUsage)) return { record: observed, source: "observability.usage" };
  if (messageUsage) return { record: messageUsage, source: "message.end fallback" };
  return pipeline ? { record: pipeline, source: "pipeline.metrics" } : observed ? { record: observed, source: "observability.usage" } : null;
}

function latestMetricsRecord(events: JobEvent[], type: string): Record<string, unknown> | null {
  const metrics = events.filter((event) => event.type === type).at(-1)?.payload.metrics;
  return metrics && typeof metrics === "object" && !Array.isArray(metrics) ? metrics as Record<string, unknown> : null;
}

function hasMeasuredUsage(record: Record<string, unknown>): boolean {
  return Number(record.totalCostUsd ?? 0) > 0
    || Number(record.inputTokens ?? 0) > 0
    || Number(record.outputTokens ?? 0) > 0
    || Number(record.usageUnavailableCount ?? 0) > 0
    || modelMetrics(record.models).length > 0;
}

function messageEndUsageMetrics(events: JobEvent[], config: AppConfig): Record<string, unknown> | null {
  const record: Record<string, unknown> = {
    inputTokens: 0,
    outputTokens: 0,
    totalCostUsd: 0,
    stepCount: 0,
    usageUnavailableCount: 0,
    delegateCount: 0,
    budgetStatus: "under_soft_cap",
    models: {}
  };
  const models = record.models as Record<string, Record<string, unknown>>;
  for (const event of events) {
    if (event.type !== "message.end") continue;
    const usage = normalizedUsage(event.payload.usage);
    if (!usage) continue;
    const provider = typeof event.payload.provider === "string" ? event.payload.provider : "unknown";
    const model = typeof event.payload.model === "string" ? event.payload.model : "unknown";
    const key = `${provider}/${model}`;
    const modelRecord = models[key] ?? {
      provider,
      model,
      inputTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
      stepCount: 0,
      usageUnavailableCount: 0
    };
    modelRecord.inputTokens = Number(modelRecord.inputTokens ?? 0) + usage.inputTokens;
    modelRecord.outputTokens = Number(modelRecord.outputTokens ?? 0) + usage.outputTokens;
    modelRecord.totalCostUsd = Number(modelRecord.totalCostUsd ?? 0) + usage.totalCostUsd;
    modelRecord.stepCount = Number(modelRecord.stepCount ?? 0) + 1;
    models[key] = modelRecord;
    record.inputTokens = Number(record.inputTokens ?? 0) + usage.inputTokens;
    record.outputTokens = Number(record.outputTokens ?? 0) + usage.outputTokens;
    record.totalCostUsd = Number(record.totalCostUsd ?? 0) + usage.totalCostUsd;
    record.stepCount = Number(record.stepCount ?? 0) + 1;
  }
  if (!hasMeasuredUsage(record)) return null;
  record.budgetStatus = budgetStatus(config, Number(record.totalCostUsd ?? 0));
  return record;
}

function normalizedUsage(value: unknown): { inputTokens: number; outputTokens: number; totalCostUsd: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const inputTokens = numericField(record, "inputTokens") ?? numericField(record, "input") ?? 0;
  const outputTokens = numericField(record, "outputTokens") ?? numericField(record, "output") ?? 0;
  const directCost = numericField(record, "totalCostUsd");
  const cost = record.cost && typeof record.cost === "object" && !Array.isArray(record.cost)
    ? numericField(record.cost as Record<string, unknown>, "total")
    : null;
  const totalCostUsd = directCost ?? cost ?? 0;
  if (inputTokens <= 0 && outputTokens <= 0 && totalCostUsd <= 0) return null;
  return { inputTokens, outputTokens, totalCostUsd };
}

function numericField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function budgetStatus(config: AppConfig, totalCostUsd: number): string {
  if (config.budget.jobHardCapUsd !== null && totalCostUsd > config.budget.jobHardCapUsd) return "over_hard_cap";
  if (config.budget.jobSoftCapUsd !== null && totalCostUsd > config.budget.jobSoftCapUsd) return "over_soft_cap";
  return "under_soft_cap";
}

export async function buildPullRequestBody(store: JobStore, config: AppConfig, job: Job, workspace: WorkspaceConfig): Promise<string> {
  const current = await store.getJob(job.id);
  const events = await listEventsForReport(store, job.id);
  const metrics = usageSummarySection(events, config);
  const repository = workspace.source?.type === "github" ? workspace.source.repository : null;
  const diff = events
    .filter((event) => event.type === "workspace.diff")
    .filter((event) => !repository || !event.payload.repository || event.payload.repository === repository)
    .at(-1);
  const workflow = events.filter((event) => event.type === "workflow.profile.selected").at(-1);
  const reviewEvents = events.filter((event) => event.type === "review.status");
  const policyEvents = events.filter((event) => event.type.startsWith("tool.policy."));
  const riskLabels = workflow?.payload.policy && typeof workflow.payload.policy === "object"
    ? (workflow.payload.policy as Record<string, unknown>).riskLabels
    : [];

  return [
    "## Summary",
    `AI Dev Team completed job \`${job.id}\`.`,
    "",
    "## Request",
    "The internal job title and prompt are intentionally omitted from GitHub output.",
    "",
    "## Files Changed",
    filesChangedSection(diff),
    "",
    "## Tests Run",
    testsRunSection(events, current?.steps ?? []),
    "",
    "## Cost",
    metrics ?? "No model usage was reported.",
    "",
    "## Workflow",
    workflowSection(workflow),
    "",
    "## Review Findings",
    reviewSection(reviewEvents),
    "",
    "## Risks / Human Review Notes",
    riskSection(riskLabels, diff, policyEvents),
    "",
    "## Artifacts",
    artifactSection(events, workspace)
  ].join("\n");
}

export async function listEventsForReport(store: JobStore, jobId: string): Promise<JobEvent[]> {
  const [initial, recent] = await Promise.all([
    store.listEvents(jobId),
    store.listRecentEvents(jobId, PR_REPORT_RECENT_EVENT_LIMIT)
  ]);
  const eventsById = new Map<number, JobEvent>();
  for (const event of [...initial, ...recent]) eventsById.set(event.id, event);
  return [...eventsById.values()].sort((left, right) => left.id - right.id);
}

function filesChangedSection(diffEvent: JobEvent | undefined): string {
  const stat = typeof diffEvent?.payload.stat === "string" ? diffEvent.payload.stat.trim() : "";
  if (!stat) return "No diff stat was captured.";
  return fenced(stat.slice(0, 4000));
}

export function testsRunSection(events: JobEvent[], steps: JobStep[]): string {
  return [
    deterministicVerificationSection(events),
    modelTesterNotesSection(steps)
  ].filter(Boolean).join("\n\n");
}

function deterministicVerificationSection(events: JobEvent[]): string {
  const latest = [...events].reverse().find((event) => (
    event.type === "verification.completed"
      || event.type === "verification.command.failed"
      || event.type === "verification.skipped"
  ));
  if (!latest) {
    return [
      "Runner-observed deterministic verification: NOT RUN.",
      "Model/reviewer statements about tests are advisory only and are not treated as green verification."
    ].join("\n");
  }

  const verification = latest.payload.verification && typeof latest.payload.verification === "object"
    ? latest.payload.verification as Record<string, unknown>
    : null;
  const status = String(verification?.status ?? (latest.type === "verification.completed" ? "passed" : latest.type === "verification.skipped" ? "skipped" : "failed"));
  const commandRows = Array.isArray(verification?.commands)
    ? verification.commands.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : deterministicCommandRows(events, Number(latest.payload.iteration ?? verification?.iteration ?? 0));
  const lines = [
    `Runner-observed deterministic verification: ${status.toUpperCase()}.`,
    ...commandRows.map((row, index) => {
      const commandStatus = String(row.status ?? (status === "passed" ? "passed" : "failed")).toUpperCase();
      const durationMs = Number(row.durationMs ?? 0);
      const duration = Number.isFinite(durationMs) && durationMs > 0 ? ` (${Math.round(durationMs / 1000)}s)` : "";
      return `- Verification command ${index + 1}: ${commandStatus}${duration} (command text omitted)`;
    })
  ];
  if (status !== "passed") {
    lines.push("Do not treat this PR as build/test-green until deterministic verification passes.");
  }
  return lines.join("\n");
}

function deterministicCommandRows(events: JobEvent[], iteration: number): Record<string, unknown>[] {
  return events
    .filter((event) => (
      (event.type === "verification.command.completed" || event.type === "verification.command.failed")
        && Number(event.payload.iteration ?? 0) === iteration
    ))
    .map((event) => ({
      label: event.payload.label,
      command: event.payload.command,
      durationMs: event.payload.durationMs,
      status: event.type === "verification.command.completed" ? "passed" : "failed"
    }));
}

function modelTesterNotesSection(steps: JobStep[]): string {
  const tests = steps.filter((step) => step.role.toLowerCase().includes("test") || step.role.toLowerCase().includes("verify"));
  if (!tests.length) return "";
  return tests.map((step, index) => `- Model tester ${index + 1}: ${step.status} (internal summary omitted)`).join("\n");
}

function workflowSection(event: JobEvent | undefined): string {
  if (!event) return "No workflow profile event was recorded.";
  const policy = event.payload.policy && typeof event.payload.policy === "object" ? event.payload.policy as Record<string, unknown> : {};
  return [
    `Profile: \`${String(event.payload.profile ?? "unknown")}\``,
    `Tandem planning: ${yesNo(policy.tandemPlanning)}`,
    `Tandem review: ${yesNo(policy.tandemReview)}`,
    `Tandem build: \`${String(policy.tandemBuild ?? "unknown")}\``,
    `Frontier gate: \`${String(policy.frontierGate ?? "unknown")}\``,
    `Human approval required: ${yesNo(policy.humanApprovalRequired)}`,
    `Hard cap: ${typeof policy.hardCapUsd === "number" ? `$${policy.hardCapUsd.toFixed(2)}` : "none"}`
  ].join("\n");
}

function reviewSection(events: JobEvent[]): string {
  if (!events.length) return "No independent review status was recorded.";
  return events.map((event) => {
    const status = String(event.payload.status ?? "unknown");
    const iteration = Number(event.payload.iteration ?? 0);
    return `- Iteration ${iteration}: ${statusIcon(status)} ${status}`;
  }).join("\n");
}

function riskSection(riskLabels: unknown, diffEvent: JobEvent | undefined, policyEvents: JobEvent[]): string {
  const labels = Array.isArray(riskLabels) ? riskLabels.map(String) : [];
  const diff = typeof diffEvent?.payload.diff === "string" ? diffEvent.payload.diff : "";
  const touchedMigration = /(^|\n)diff --git a\/.*(migration|migrations|schema|prisma)/i.test(diff);
  const touchedAuthBilling = /(^|\n)diff --git a\/.*(auth|billing|payment|security)/i.test(diff);
  const policyWarnings = policyEvents.filter((event) => event.type === "tool.policy.checked" && event.payload.action === "warn").length;
  const notes = [
    ...labels.map((label) => `- Workflow risk: \`${label}\``),
    touchedMigration ? "- Diff appears to touch migration/schema paths; review database impact." : "",
    touchedAuthBilling ? "- Diff appears to touch auth/billing/payment/security paths; review edge cases carefully." : "",
    policyEvents.length ? `- Tool policy checks recorded: ${policyEvents.length}${policyWarnings ? `, warnings: ${policyWarnings}` : ""}.` : "",
    "- No deploy, merge, release, or paid action was performed by PR publication."
  ].filter(Boolean);
  return notes.join("\n");
}

function artifactSection(events: JobEvent[], workspace: WorkspaceConfig): string {
  const hasDiff = events.some((event) => event.type === "workspace.diff");
  const hasMetrics = events.some((event) => event.type === "pipeline.metrics");
  const hasContext = events.some((event) => event.type === "context.pack");
  return [
    `- Repository: \`${workspace.source?.type === "github" ? workspace.source.repository : "local workspace"}\``,
    `- Events recorded: ${events.length}`,
    `- Diff captured: ${yesNo(hasDiff)}`,
    `- Cost report captured: ${yesNo(hasMetrics)}`,
    `- Context packs captured: ${yesNo(hasContext)}`
  ].join("\n");
}

function statusIcon(status: string): string {
  return status === "completed" || status === "clean" ? "OK" : status === "failed" || status === "needs_fix" ? "Needs attention" : "-";
}

function yesNo(value: unknown): string {
  return value ? "yes" : "no";
}

function fenced(value: string): string {
  return ["```text", value, "```"].join("\n");
}

function modelMetrics(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.values(value as Record<string, unknown>)
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    .sort((a, b) => Number(b.totalCostUsd ?? 0) - Number(a.totalCostUsd ?? 0))
    .slice(0, 8)
    .map((item) => {
      const provider = String(item.provider ?? "unknown");
      const model = String(item.model ?? "unknown");
      const unavailable = Number(item.usageUnavailableCount ?? 0);
      const unavailableSuffix = unavailable ? `, ${unavailable} usage unavailable` : "";
      const stepCount = Number(item.stepCount ?? 0);
      return `${provider}/${model}: ${costSummary(item)} (${Number(item.inputTokens ?? 0)} in, ${Number(item.outputTokens ?? 0)} out, ${stepCount} step${stepCount === 1 ? "" : "s"}${unavailableSuffix})`;
    });
}

function costSummary(record: Record<string, unknown>): string {
  const cost = Number(record.totalCostUsd ?? 0);
  const unavailable = Number(record.usageUnavailableCount ?? 0);
  if (unavailable > 0 && cost === 0) return "usage unavailable";
  if (unavailable > 0) return `$${cost.toFixed(6)} + unavailable`;
  return `$${cost.toFixed(6)}`;
}

function formatCap(value: number | null): string {
  return value === null ? "none" : `$${value.toFixed(2)}`;
}
