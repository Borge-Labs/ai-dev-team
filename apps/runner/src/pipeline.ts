import { existsSync, readFileSync, readdirSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { evaluateEngineEventToolPolicy, type AppConfig, type BudgetStatus, type CodingEngine, type DelegateAgentInfo, type DelegationRequest, type EngineEvent, type EngineRunResult, type Job, type JobEvent, type JobStep, type JobStore, type JobWithSteps, type McpServerConfig, type NewEventInput, type PipelineContext, type PipelineMetrics, type PipelineVerificationCommandResult, type PipelineVerificationSummary, type QueuedUserMessage, type RoleConfig, type RoleId, type TandemBuildConfig, type ToolPolicyDecision, type WorkflowProfileConfig, type WorkspaceConfig } from "@borge-labs/ai-dev-team-core";
import { buildRepoMemoryNote, loadRepoMemory, repoMemoryBlock, repoMemoryEnabled, saveRepoMemory } from "./repo-memory.js";
import { runHooksForEvent } from "./hooks.js";
import { loadProjectMemory } from "./memory.js";
import { routeRoleConfig } from "./routing.js";
import { publishGitHubPullRequest } from "./github.js";
import { diffDerivedVerificationCommands, formatCommand, hasTestFailureEvidence, isEnvironmentVerificationFailure, plannedVerificationCommands, runVerificationCommand, verificationFailurePayload, verificationFailureSummary, verificationOutputPayload, VerificationCommandError, type VerificationCommand } from "./verification.js";
import { artifactId, artifactPath, captureScreenshots, detectDevServerScript, planVisualCaptures, resolveVisualArtifactsRoot, resolveVisualConfig, startDevServer, waitForReady, type VisualArtifact, type VisualStageResult } from "./visual.js";
import { captureRootRepoBaselines, collectMultiRepoDiffs, collectRootRepoChanges, collectWorkspaceDiff, collectWorkspacePatch, git, prepareJobWorkspace, prepareMultiRepoWorkspace, prepareSubagentWorkspace, replaceWorkspacePatch, resolveJobWorkspace, resolveMultiRepoWorkspaces, type PreparedMultiRepoWorkspace, type RootRepoBaseline, type RootRepoChange } from "./workspace.js";

type PipelineTerminalStatus = "completed" | "failed" | "aborted";

export type ScoutSynthesisArtifact = Record<string, unknown>;
export type ScoutCoverage = "covered" | "partial" | "not_applicable" | "unknown";

export async function runPipeline(store: JobStore, config: AppConfig, jobWithSteps: JobWithSteps, engine: CodingEngine): Promise<void> {
  const { job, steps } = jobWithSteps;
  const originalWorkspace = await resolveJobWorkspace(store, config, job);
  const multiRepoWorkspaces = await resolveMultiRepoWorkspaces(store, config, job);
  const profileSelection = selectWorkflowProfile(config, job.workflowProfile);
  if (config.workflowProfiles.enabled) {
    config = applyWorkflowProfile(config, profileSelection.profile, job.mode);
  }
  // Per-job role overrides (for A/B testing planner/reviewer/judge models in parallel - these are
  // otherwise single global config values). The web emits a job.role_override event; apply each
  // field only if the named role exists. `planner: "none"` disables the planning ladder entirely.
  const roleOverride = (await store.listEvents(job.id)).find((event) => event.type === "job.role_override");
  if (roleOverride) {
    const ov = roleOverride.payload as Record<string, unknown>;
    let workflow = config.workflow;
    const reviewerOverride = typeof ov.reviewer === "string" ? ov.reviewer : null;
    if (reviewerOverride && config.roles[reviewerOverride] && reviewerOverride !== workflow.reviewer) {
      workflow = { ...workflow, reviewer: reviewerOverride };
    }
    const plannerOverride = typeof ov.planner === "string" ? ov.planner : null;
    if ((plannerOverride === "none" || plannerOverride === "off") && workflow.planning) {
      workflow = { ...workflow, planning: { ...workflow.planning, enabled: false } };
    } else if (plannerOverride && plannerOverride !== "none" && plannerOverride !== "off" && config.roles[plannerOverride]) {
      workflow = {
        ...workflow,
        planner: plannerOverride,
        planning: workflow.planning ? { ...workflow.planning, primary: plannerOverride } : workflow.planning
      };
    }
    const judgeOverride = typeof ov.judge === "string" ? ov.judge : null;
    if (judgeOverride && config.roles[judgeOverride] && workflow.build?.judgeRole && judgeOverride !== workflow.build.judgeRole) {
      workflow = { ...workflow, build: { ...workflow.build, judgeRole: judgeOverride } };
    }
    config = { ...config, workflow };
  }
  let workspace = originalWorkspace;
  const context: PipelineContext = {
    originalPrompt: job.prompt,
    outputs: {},
    history: [],
    delegations: [],
    reviewIterations: 0,
    lastUserMessageId: 0,
    projectMemory: "",
    repoMemory: "",
    metrics: emptyMetrics(),
    verification: null,
    reproTest: null
  };
  let terminalStatus: "completed" | "failed" | "aborted" = "failed";
  // job.mode is the entry mode; chat sessions may escalate to a concrete build/plan/review mode.
  // effectiveMode drives mode dispatch and the post-run publish decision.
  let effectiveMode: Job["mode"] = job.mode;
  let cleanup: (status: "completed" | "failed" | "aborted") => Promise<void> = async () => undefined;
  let multiRepo: PreparedMultiRepoWorkspace | null = null;
  let rootRepoBaselines: RootRepoBaseline[] | null = null;

  try {
    const preparedWorkspace = multiRepoWorkspaces
      ? await prepareMultiRepoWorkspace(store, config, job, originalWorkspace, multiRepoWorkspaces)
      : await prepareJobWorkspace(store, config, job, originalWorkspace);
    if ("entries" in preparedWorkspace) {
      multiRepo = preparedWorkspace;
    }
    workspace = preparedWorkspace.workspace;
    cleanup = preparedWorkspace.cleanup;
    if (!multiRepo && config.workspaceRoot && workspace.id === config.workspaceRoot.id) {
      rootRepoBaselines = await captureRootRepoBaselines(workspace.path);
    }
    context.projectMemory = await loadProjectMemory(config, workspace);
    context.repoMemory = await loadRepoMemory(store, job, workspace);
    await emitEvent(store, config, workspace, { jobId: job.id, type: "pipeline.start", message: "Pipeline started", payload: { workspacePath: workspace.path } });
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "workflow.profile.selected",
      message: `Workflow profile selected: ${profileSelection.profile.id}`,
      payload: {
        profile: profileSelection.profile.id,
        reason: profileSelection.reason,
        matched: profileSelection.matched,
        policy: workflowProfilePolicy(profileSelection.profile, job.mode),
        profileSelectionEnabled: config.workflowProfiles.enabled,
        classifierEnabled: config.workflowProfiles.enabled
      }
    });
    if (profileSelection.profile.humanApprovalRequired) {
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        type: "workflow.profile.approval_required",
        message: `${profileSelection.profile.id} profile requires human review before merge/release actions`,
        payload: { profile: profileSelection.profile.id, riskLabels: profileSelection.profile.riskLabels }
      });
    }
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "job.mode.selected",
      message: `${job.mode} mode selected`,
      payload: { mode: job.mode }
    });
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: config.workflow.orchestrator,
      type: "session.owner.selected",
      message: `${config.workflow.orchestrator} owns this session`,
      payload: { owner: config.workflow.orchestrator, mode: job.mode }
    });

    if (job.mode === "chat") {
      await assertJobNotAborted(store, job.id);
      const decision = await runChatModeSession(store, engine, config, job, steps, workspace, context);
      if (decision.intent === "chat" || decision.intent === "clarify") {
        for (const step of steps) {
          if (step.status === "pending") {
            await skipInitialStep(store, steps, step.role, decision.intent === "clarify" ? "waiting on user reply" : "chat answered directly");
          }
        }
        await transitionRunningJobToTerminal(store, job.id, "completed", { currentStep: null, errorMessage: null });
        terminalStatus = "completed";
        await emitPipelineMetrics(store, config, workspace, job, context.metrics);
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "pipeline.completed",
          message: decision.intent === "clarify" ? "Waiting for your reply" : "Chat reply completed",
          payload: { mode: "chat", intent: decision.intent, metrics: context.metrics, budget: config.budget }
        });
        return;
      }
      effectiveMode = decision.intent === "build" ? "full" : decision.intent;
      if (config.workflowProfiles.enabled) {
        config = applyWorkflowProfile(config, profileSelection.profile, effectiveMode);
      }
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        type: "job.intent.escalated",
        message: `Escalating to ${effectiveMode === "full" ? "build" : effectiveMode}`,
        payload: { from: "chat", to: effectiveMode, intent: decision.intent }
      });

    }

    if (effectiveMode === "plan") {
      await assertJobNotAborted(store, job.id);
      await runPlanModeSession(store, engine, config, job, steps, workspace, context);
      await transitionRunningJobToTerminal(store, job.id, "completed", { currentStep: null, errorMessage: null });
      terminalStatus = "completed";
      await emitPipelineMetrics(store, config, workspace, job, context.metrics);
      await emitEvent(store, config, workspace, { jobId: job.id, type: "pipeline.completed", message: "Planning completed", payload: { mode: job.mode, metrics: context.metrics, budget: config.budget } });
      return;
    }

    if (effectiveMode === "review") {
      await assertJobNotAborted(store, job.id);
      await applyReviewFixtureIfPresent(store, config, job, workspace);
      await skipInitialStep(store, steps, config.workflow.planner, "review mode is orchestrator-owned");
      if (config.workflow.tester) await skipInitialStep(store, steps, config.workflow.tester, "review mode does not run tests");
      context.reviewIterations = 1;
      await runReviewOrchestratorPass(store, engine, config, job, steps, workspace, context);
      const review = await runReviewStage(store, engine, config, job, steps, workspace, context, 1);
      const synthesized = await synthesizeReviewReport(store, engine, config, job, steps, workspace, context, review);
      const report = reviewCompletionReport(job, synthesized, context);
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        role: config.workflow.reviewer,
        type: "review.status",
        message: synthesized.status === "clean" ? "Review report is clean" : `Review report produced findings (${synthesized.status})`,
        payload: { status: synthesized.status, iteration: 1, summary: report.summary, fullReport: report.fullReport, rawReviewSummary: review.summary, mode: job.mode }
      });
      await transitionRunningJobToTerminal(store, job.id, "completed", { currentStep: null, errorMessage: null });
      terminalStatus = "completed";
      await emitPipelineMetrics(store, config, workspace, job, context.metrics);
      await emitEvent(store, config, workspace, { jobId: job.id, type: "pipeline.completed", message: "Review report completed", payload: { mode: job.mode, reviewStatus: synthesized.status, summary: report.summary, fullReport: report.fullReport, slackSummary: report.slackSummary, metrics: context.metrics, budget: config.budget } });
      return;
    }

    if (effectiveMode === "test") {
      await assertJobNotAborted(store, job.id);
      if (!config.workflow.tester) throw new Error("test mode requires a configured tester role");
      await skipInitialStep(store, steps, config.workflow.planner, "test mode is orchestrator-owned");
      await skipInitialStep(store, steps, config.workflow.reviewer, "test mode does not run review");
      await runOrchestratorPass(store, engine, config, job, steps, workspace, context, "test-orchestration", testOrchestrationFocus());
      await runConfiguredRole(store, engine, config, job, steps, workspace, context, config.workflow.tester, "test-only");
      await runConfiguredRole(store, engine, config, job, steps, workspace, context, config.workflow.orchestrator, "test-synthesis", testSynthesisFocus());
      await transitionRunningJobToTerminal(store, job.id, "completed", { currentStep: null, errorMessage: null });
      terminalStatus = "completed";
      await emitPipelineMetrics(store, config, workspace, job, context.metrics);
      await emitEvent(store, config, workspace, { jobId: job.id, type: "pipeline.completed", message: "Test report completed", payload: { mode: job.mode, metrics: context.metrics, budget: config.budget } });
      return;
    }


    await assertJobNotAborted(store, job.id);
    if (shouldRunPlanningArtifactLadder(config)) {
      await skipInitialStep(store, steps, config.workflow.planner, "orchestrator-owned planning artifacts");
      await runPlanningArtifactLadder(store, engine, config, job, steps, workspace, context);
    } else {
      await skipInitialStep(store, steps, config.workflow.planner, "orchestrator-led profile");
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        role: config.workflow.orchestrator,
        type: "planning.skipped",
        message: "Standalone planning skipped for orchestrator-led profile",
        payload: { reason: "orchestrator_led_default" }
      });
    }

    if (config.workflow.tester) {
      await skipInitialStep(store, steps, config.workflow.tester, "full mode uses runner-observed deterministic verification; model tester is reserved for test-only sessions");
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        role: config.workflow.tester,
        type: "tester.skipped",
        message: "Model tester skipped for full-mode build",
        payload: {
          reason: "runner_observed_deterministic_verification_is_authoritative",
          tester: config.workflow.tester
        }
      });
    }

    await assertJobNotAborted(store, job.id);
    await runImplementationScoutStage(store, engine, config, job, steps, workspace, context);
    await assertJobNotAborted(store, job.id);
    await runReproductionTestStage(store, engine, config, job, steps, workspace, context);
    await assertJobNotAborted(store, job.id);
    // Gate the (serial, additive) portfolio candidate+judge pass on prompt ambiguity: bounded asks
    // skip it entirely - the judge keeps the primary ~90% of the time anyway - while long/ambiguous
    // UI/feature work still gets the second independent attempt where it measurably wins.
    let portfolioCandidateContext: PipelineContext | null = null;
    if (shouldRunPortfolioTournament(config, "implementation")) {
      const gate = portfolioTournamentGate(config.workflow.build as TandemBuildConfig, context.originalPrompt);
      if (gate.run) {
        portfolioCandidateContext = forkPipelineContextForCandidateBuild(context);
      } else {
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          role: config.workflow.orchestrator,
          type: "build.tournament.policy_skipped",
          message: `Portfolio tournament skipped: ${gate.reason}`,
          payload: { reason: gate.reason, promptLength: context.originalPrompt.length }
        });
      }
    }
    const implementation = await runOrchestratorPass(store, engine, config, job, steps, workspace, context, "implementation", null);
    if (portfolioCandidateContext && implementation) {
      await runPortfolioTournamentAfterPrimary(
        store,
        engine,
        config,
        job,
        steps,
        workspace,
        context,
        portfolioCandidateContext,
        "implementation",
        null,
        implementation
      );
    }

    await assertJobNotAborted(store, job.id);
    await runAcceptanceTestStage(store, engine, config, job, steps, workspace, context);

    if (shouldCompleteBenchmarkAfterBuild(config)) {
      await assertJobNotAborted(store, job.id);
      const verificationFailure = await runDeterministicVerificationStageForRuntime(store, config, job, workspace, multiRepo, context, 1);
      let visualFailure: string | null = null;
      if (!verificationFailure) {
        visualFailure = await runVisualVerificationStageForRuntimeIfEnabled(store, config, job, workspace, multiRepo, context, 1);
      }
      if (!verificationFailure && !visualFailure) {
        await skipInitialStep(store, steps, config.workflow.reviewer, "benchmark repair loops disabled; patch export does not require model review");
        await transitionRunningJobToTerminal(store, job.id, "completed", { currentStep: null, errorMessage: null });
        terminalStatus = "completed";
        await emitPipelineMetrics(store, config, workspace, job, context.metrics);
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "pipeline.completed",
          message: "Benchmark pipeline completed after build",
          payload: pipelineStatusPayload(config, job, context, "completed", {
            reviewSkippedForBenchmark: true,
            reason: "benchmark_max_repair_loops_zero"
          })
        });
        return;
      }
    }

    for (let iteration = 1; iteration <= config.workflow.maxReviewIterations; iteration += 1) {
      await assertJobNotAborted(store, job.id);
      context.reviewIterations = iteration;
      const verificationFailure = await runDeterministicVerificationStageForRuntime(store, config, job, workspace, multiRepo, context, iteration);
      let visualFailure: string | null = null;
      if (!verificationFailure) {
        visualFailure = await runVisualVerificationStageForRuntimeIfEnabled(store, config, job, workspace, multiRepo, context, iteration);
      }
      const pipelineFailure = verificationFailure ?? visualFailure;
      const review = pipelineFailure
        ? { status: "needs_fix" as const, summary: pipelineFailure }
        : await runReviewStage(store, engine, config, job, steps, workspace, context, iteration);
      const status = review.status;
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        role: config.workflow.reviewer,
        type: "review.status",
        message: status === "clean" ? "Review is clean" : `Review requires fixes (${status})`,
        payload: { status, iteration, summary: review.summary }
      });

      if (status === "clean") {
        if (config.workflow.finalSmokeTest) {
          await emitEvent(store, config, workspace, {
            jobId: job.id,
            role: config.workflow.tester,
            type: "verification.final_smoke.skipped",
            message: "Final smoke model test skipped because deterministic verification already covered the final integrated workspace state",
            payload: {
              reason: "avoid_duplicate_model_test_execution",
              verification: context.verification ?? notRunVerification()
            }
          });
        }
        await transitionRunningJobToTerminal(store, job.id, "completed", { currentStep: null, errorMessage: null });
        terminalStatus = "completed";
        await emitPipelineMetrics(store, config, workspace, job, context.metrics);
        await emitEvent(store, config, workspace, { jobId: job.id, type: "pipeline.completed", message: "Pipeline completed", payload: pipelineStatusPayload(config, job, context, "completed") });
        return;
      }

      if (iteration === config.workflow.maxReviewIterations) {
        const message = `Review did not pass after ${config.workflow.maxReviewIterations} iteration(s)`;
        // ONE review-exhaustion behavior for prod and benchmark alike (no prod/bench divergence):
        // deliver the best-effort artifact instead of discarding the whole run when the final
        // iteration had NO deterministic/visual verification failure (`!pipelineFailure`) - the code
        // is green and only the model reviewer still wants more (e.g. completeness on a large task).
        // A real verification failure still hard-fails: never ship broken code. Opt out per-profile
        // with workflow.deliverBestEffortOnReviewExhaustion: false to restore strict hard-fail.
        const deliverBestEffort =
          (config.workflow.deliverBestEffortOnReviewExhaustion ?? true) && !pipelineFailure;
        if (deliverBestEffort) {
          await transitionRunningJobToTerminal(store, job.id, "completed", { currentStep: null, errorMessage: null });
          terminalStatus = "completed";
          await emitPipelineMetrics(store, config, workspace, job, context.metrics);
          await emitEvent(store, config, workspace, {
            jobId: job.id,
            type: "pipeline.completed",
            message: `Pipeline completed best-effort after ${config.workflow.maxReviewIterations} iteration(s): verification green, review still wants more`,
            payload: pipelineStatusPayload(config, job, context, "completed", {
              lastReviewStatus: status,
              reviewFindingsAccepted: true,
              reviewSummary: review.summary
            })
          });
          return;
        }
        await transitionRunningJobToTerminal(store, job.id, "failed", { currentStep: null, errorMessage: message });
        terminalStatus = "failed";
        await emitPipelineMetrics(store, config, workspace, job, context.metrics);
        await emitEvent(store, config, workspace, { jobId: job.id, type: "pipeline.failed", message, payload: pipelineStatusPayload(config, job, context, "failed", { lastReviewStatus: status, error: message }) });
        return;
      }

      await assertJobNotAborted(store, job.id);
      await runOrchestratorPass(store, engine, config, job, steps, workspace, context, `review-fix-${iteration}`, review.summary);
    }
  } catch (error) {
    if (error instanceof PipelineAbortedError) {
      await store.transitionJobStatus(job.id, ["pending_approval", "queued", "running"], "aborted", {
        currentStep: null,
        errorMessage: "Aborted by user"
      });
      terminalStatus = "aborted";
      await emitPipelineMetrics(store, config, workspace, job, context.metrics);
      await emitEvent(store, config, workspace, { jobId: job.id, type: "pipeline.aborted", message: "Pipeline aborted", payload: pipelineStatusPayload(config, job, context, "aborted", { error: "Aborted by user" }) });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const markedFailed = await store.transitionJobStatus(job.id, "running", "failed", { currentStep: null, errorMessage: message });
    const current = markedFailed ? null : await store.getJob(job.id);
    if (current?.job.status === "aborted") {
      terminalStatus = "aborted";
      await emitPipelineMetrics(store, config, workspace, job, context.metrics);
      await emitEvent(store, config, workspace, { jobId: job.id, type: "pipeline.aborted", message: "Pipeline aborted", payload: pipelineStatusPayload(config, job, context, "aborted", { error: "Aborted by user" }) });
      return;
    }
    terminalStatus = "failed";
    await emitPipelineMetrics(store, config, workspace, job, context.metrics);
    await emitEvent(store, config, workspace, { jobId: job.id, type: "pipeline.failed", message, payload: pipelineStatusPayload(config, job, context, "failed", { error: message }) });
    return;
  } finally {
    const isRoot = !multiRepo && Boolean(config.workspaceRoot) && workspace.id === config.workspaceRoot.id;
    let rootChanges: RootRepoChange[] | null = [];
    if (isRoot) {
      try {
        if (rootRepoBaselines === null) throw new Error("Root repository baseline was not captured");
        rootChanges = await collectRootRepoChanges(workspace.path, rootRepoBaselines);
      } catch (error) {
        rootChanges = null;
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "workspace.inspection.failed",
          message: "Could not compare the root workspace with its pre-run baseline; no publication was attempted",
          payload: { workspacePath: workspace.path, error: error instanceof Error ? error.message : String(error) }
        }).catch(() => undefined);
      }
    }
    const multiDiffs = multiRepo ? await collectMultiRepoDiffs(multiRepo).catch(() => []) : null;
    const diff = multiDiffs ? aggregateMultiRepoDiff(multiDiffs) : (isRoot ? null : await collectWorkspaceDiff(workspace).catch(() => null));
    if (multiDiffs) {
      for (const item of multiDiffs) {
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "workspace.diff",
          message: `Workspace diff captured for ${item.workspace.label}`,
          payload: {
            workspacePath: item.workspace.path,
            stat: item.stat,
            diff: item.diff,
            repository: item.workspace.source?.type === "github" ? item.workspace.source.repository : null,
            workspaceId: item.workspace.id,
            directoryName: item.directoryName,
            multiRepo: true
          }
        }).catch(() => undefined);
      }
      if (diff) {
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "workspace.diff.aggregate",
          message: `Captured diffs from ${multiDiffs.length} repositories`,
          payload: { workspacePath: workspace.path, stat: diff.stat, diff: diff.diff, multiRepo: true, repositories: multiDiffs.map((item) => multiRepoVerificationTarget(item.workspace, item.directoryName)) }
        }).catch(() => undefined);
      }
    } else if (isRoot) {
      for (const change of rootChanges ?? []) {
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "workspace.diff",
          message: `Code changes in ${change.name}`,
          payload: {
            workspacePath: change.path,
            stat: change.stat,
            diff: change.diff,
            repository: githubFullNameFromRemote(change.remote),
            directoryName: change.name,
            root: true,
            changeKind: change.changeKind,
            preexistingChanges: change.preexistingChanges
          }
        }).catch(() => undefined);
      }
    } else if (diff) {
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        type: "workspace.diff",
        message: "Workspace diff captured",
        payload: { workspacePath: workspace.path, stat: diff.stat, diff: diff.diff }
      }).catch(() => undefined);
    }
    if (terminalStatus === "completed" && effectiveMode === "full" && await publicationGateOpen(store, job.id)) {
      if (multiRepo) {
        for (const entry of multiRepo.entries) {
          if (entry.workspace.source?.type !== "github") continue;
          if (!await publicationGateOpen(store, job.id)) break;
          // Publish every github-sourced entry; publishGitHubPullRequest self-guards on
          // publishableGitChanges (committed OR uncommitted) and no-ops with a
          // github.publish.skipped event when a repo was untouched. Do NOT pre-gate on the
          // uncommitted-only multiDiffs - that silently drops repos whose build committed its work.
          await publishGitHubPullRequest(store, config, job, entry.workspace).catch((error) => (
            emitEvent(store, config, workspace, {
              jobId: job.id,
              type: "github.publish.failed",
              message: error instanceof Error ? error.message : String(error),
              payload: { repository: entry.workspace.source?.type === "github" ? entry.workspace.source.repository : null, workspacePath: entry.workspace.path, multiRepo: true }
            }).catch(() => undefined)
          ));
        }
      } else if (isRoot) {
        // Root-mode repositories were not prepared from an immutable, runner-
        // captured GitHub base SHA. Surface every change for manual review
        // instead of pretending the managed PR publisher can safely rebind it
        // after the job. Select a registered repository workspace up front when
        // managed publication is required.
        for (const change of rootChanges ?? []) {
          if (!await publicationGateOpen(store, job.id)) break;
          await emitEvent(store, config, workspace, {
            jobId: job.id,
            type: "changes.ready",
            message: `Changes ready in ${change.name} (root-mode changes require manual review and publication)`,
            payload: {
              directoryName: change.name,
              workspacePath: change.path,
              remote: change.remote,
              changeKind: change.changeKind,
              preexistingChanges: change.preexistingChanges
            }
          }).catch(() => undefined);
        }
      } else if (workspace.source?.type === "github") {
        if (await publicationGateOpen(store, job.id)) {
          await publishGitHubPullRequest(store, config, job, workspace).catch((error) => (
            emitEvent(store, config, workspace, {
              jobId: job.id,
              type: "github.publish.failed",
              message: error instanceof Error ? error.message : String(error),
              payload: { repository: workspace.source?.type === "github" ? workspace.source.repository : null }
            }).catch(() => undefined)
          ));
        }
      }
    }
    if (repoMemoryEnabled()) {
      await saveRepoMemory(store, job, workspace, buildRepoMemoryNote(context.repoMemory, job, context, terminalStatus, diff)).catch((error) => (
        emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "repo.memory.failed",
          message: error instanceof Error ? error.message : String(error),
          payload: { workspacePath: workspace.path }
        }).catch(() => undefined)
      ));
    }
    await cleanup(terminalStatus).catch(() => undefined);
  }
}

interface WorkflowProfileSelection {
  profile: WorkflowProfileConfig;
  reason: string;
  matched: string[];
}

export function selectWorkflowProfile(config: AppConfig, requestedProfileId?: string | null): WorkflowProfileSelection {
  const profiles = config.workflowProfiles.profiles;
  const fallback = profiles[config.workflowProfiles.defaultProfile] ?? Object.values(profiles)[0];
  if (!fallback) throw new Error("config.workflowProfiles.profiles must contain at least one profile");
  if (!config.workflowProfiles.enabled) {
    return { profile: fallback, reason: "classifier_disabled", matched: [] };
  }
  const requested = requestedProfileId?.trim();
  if (requested) {
    const selected = profiles[requested];
    if (selected) {
      return { profile: selected, reason: "explicit_profile", matched: [`workflowProfile:${selected.id}`] };
    }
    return { profile: fallback, reason: "unknown_explicit_profile", matched: [`workflowProfile:${requested}`] };
  }
  return { profile: fallback, reason: "default_profile", matched: [] };
}

function applyWorkflowProfile(config: AppConfig, profile: WorkflowProfileConfig, jobMode: Job["mode"]): AppConfig {
  const hardCap = profile.hardCapUsd ?? config.budget.jobHardCapUsd;
  const softCap = hardCap === null || config.budget.jobSoftCapUsd === null
    ? config.budget.jobSoftCapUsd
    : Math.min(config.budget.jobSoftCapUsd, hardCap);
  const planning = config.workflow.planning
    ? {
        ...config.workflow.planning,
        enabled: profile.tandemPlanning ? config.workflow.planning.enabled : false,
        partner: profile.tandemPlanning ? config.workflow.planning.partner : undefined,
        finalGate: profile.frontierGate !== "off" ? config.workflow.planning.finalGate : undefined
      }
    : undefined;
  const tandemReview = profile.tandemReview || jobMode === "review";
  const review = config.workflow.review
    ? {
        ...config.workflow.review,
        partner: tandemReview ? config.workflow.review.partner : undefined,
        finalGate: profile.frontierGate !== "off" ? config.workflow.review.finalGate : undefined
      }
    : undefined;
  const build = config.workflow.build
    ? { ...config.workflow.build, mode: profile.tandemBuild }
    : undefined;
  return {
    ...config,
    budget: { ...config.budget, jobSoftCapUsd: softCap, jobHardCapUsd: hardCap },
    workflow: {
      ...config.workflow,
      maxReviewIterations: profile.maxReviewIterations,
      finalSmokeTest: profile.finalSmokeTest,
      planning,
      frontierGate: profile.frontierGate,
      build,
      review
    }
  };
}

function workflowProfilePolicy(profile: WorkflowProfileConfig, jobMode: Job["mode"]): Record<string, unknown> {
  return {
    tandemPlanning: profile.tandemPlanning,
    tandemReview: profile.tandemReview || jobMode === "review",
    tandemBuild: profile.tandemBuild,
    frontierGate: profile.frontierGate,
    humanApprovalRequired: profile.humanApprovalRequired,
    maxReviewIterations: profile.maxReviewIterations,
    hardCapUsd: profile.hardCapUsd,
    finalSmokeTest: profile.finalSmokeTest,
    riskLabels: profile.riskLabels
  };
}

async function runDeterministicVerificationStageForRuntime(
  store: JobStore,
  config: AppConfig,
  job: Job,
  workspace: WorkspaceConfig,
  multiRepo: PreparedMultiRepoWorkspace | null,
  context: PipelineContext,
  iteration: number
): Promise<string | null> {
  if (!multiRepo) {
    return runDeterministicVerificationStage(store, config, job, workspace, context, iteration);
  }
  const diffs = await collectMultiRepoDiffs(multiRepo);
  if (!diffs.length) {
    const summary = "No child repository diffs were detected. Multi-repo deterministic verification was skipped.";
    context.verification = { status: "skipped", iteration, runnerObserved: true, commands: [], summary };
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "verification.skipped",
      message: "No child repository diffs detected",
      payload: { iteration, workspacePath: workspace.path, verification: context.verification, multiRepo: true }
    });
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "quality_gate.status",
      message: "No changed child repository had deterministic verification to run",
      payload: { verification: context.verification, publishAllowed: true, mergeConfidence: "unverified", multiRepo: true }
    });
    return null;
  }

  const commandResults: PipelineVerificationCommandResult[] = [];
  let plannedCount = 0;
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "verification.started",
    message: "Multi-repo deterministic verification started",
    payload: {
      iteration,
      multiRepo: true,
      repositories: diffs.map((diff) => multiRepoVerificationTarget(diff.workspace, diff.directoryName))
    }
  });

  for (const diff of diffs) {
    const commands = await plannedVerificationCommands(diff.workspace.path, {
      configured: diff.workspace.verification,
      workspaceDiff: diff.workspace.verification?.length ? null : diff.diff,
      container: diff.workspace.verificationContainer
    }).catch((error) => {
      throw new Error(`Deterministic verification planning failed for ${diff.workspace.label}: ${error instanceof Error ? error.message : String(error)}`);
    });
    plannedCount += commands.length;
    for (const command of commands) {
      const formatted = `[${diff.directoryName}] ${formatCommand(command)}`;
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        type: "verification.command.started",
        message: `Running ${formatted}`,
        payload: {
          iteration,
          label: command.label,
          command: formatCommand(command),
          displayCommand: formatted,
          timeoutMs: command.timeoutMs,
          repository: diff.workspace.source?.type === "github" ? diff.workspace.source.repository : null,
          workspaceId: diff.workspace.id,
          workspacePath: diff.workspace.path,
          directoryName: diff.directoryName
        }
      });
      try {
        const result = await runVerificationCommand(diff.workspace.path, command, diff.workspace.verificationContainer);
        commandResults.push({
          label: `${diff.directoryName}:${command.label}`,
          command: formatted,
          status: "passed",
          durationMs: result.durationMs
        });
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "verification.command.completed",
          message: `${formatted} completed`,
          payload: {
            iteration,
            repository: diff.workspace.source?.type === "github" ? diff.workspace.source.repository : null,
            workspaceId: diff.workspace.id,
            workspacePath: diff.workspace.path,
            directoryName: diff.directoryName,
            ...verificationOutputPayload(result)
          }
        });
      } catch (error) {
        if (!(error instanceof VerificationCommandError)) throw error;
        if (isEnvironmentVerificationFailure(error)) {
          commandResults.push({
            label: `${diff.directoryName}:${error.command.label}`,
            command: formatted,
            status: "environment_skipped",
            durationMs: error.durationMs
          });
          await emitEvent(store, config, workspace, {
            jobId: job.id,
            type: "verification.command.environment_skipped",
            message: `${formatted} could not produce evidence (environment/import failure); not treated as red`,
            payload: {
              iteration,
              repository: diff.workspace.source?.type === "github" ? diff.workspace.source.repository : null,
              workspaceId: diff.workspace.id,
              workspacePath: diff.workspace.path,
              directoryName: diff.directoryName,
              ...verificationFailurePayload(error)
            }
          });
          continue;
        }
        const summary = `Deterministic verification failed for ${diff.workspace.label}: ${verificationFailureSummary(error, iteration)}`;
        commandResults.push({
          label: `${diff.directoryName}:${error.command.label}`,
          command: formatted,
          status: "failed",
          durationMs: error.durationMs
        });
        context.verification = {
          status: "failed",
          iteration,
          runnerObserved: true,
          commands: commandResults,
          summary,
          failedCommand: formatted
        };
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "verification.command.failed",
          message: `${formatted} failed`,
          payload: {
            iteration,
            repository: diff.workspace.source?.type === "github" ? diff.workspace.source.repository : null,
            workspaceId: diff.workspace.id,
            workspacePath: diff.workspace.path,
            directoryName: diff.directoryName,
            ...verificationFailurePayload(error),
            verification: context.verification
          }
        });
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "quality_gate.blocked",
          message: "Runner-observed deterministic verification failed in a child repository",
          payload: { verification: context.verification, publishAllowed: false, mergeConfidence: "blocked", multiRepo: true }
        });
        context.history.push({ role: "deterministic-verifier", purpose: `verification-${iteration}`, summary });
        context.outputs["deterministic-verifier"] = summary;
        return summary;
      }
    }
  }

  if (!plannedCount || !commandResults.some((result) => result.status === "passed")) {
    const summary = plannedCount
      ? "Multi-repo deterministic verification produced no usable signal (all commands skipped on environment failures). Do not treat this as a green verification result."
      : "No deterministic verification commands were detected for changed child repositories. Do not treat model-reported tests or builds as a green verification result.";
    context.verification = { status: "skipped", iteration, runnerObserved: true, commands: commandResults, summary };
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "verification.skipped",
      message: plannedCount ? "Multi-repo deterministic verification produced no usable signal" : "No deterministic verification commands detected for changed child repositories",
      payload: { iteration, workspacePath: workspace.path, verification: context.verification, multiRepo: true }
    });
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "quality_gate.status",
      message: "Runner-observed deterministic verification produced no usable signal",
      payload: { verification: context.verification, publishAllowed: true, mergeConfidence: "unverified", multiRepo: true }
    });
    return null;
  }

  const summary = `Multi-repo deterministic verification passed on iteration ${iteration}: ${commandResults.map((result) => result.command).join("; ")}`;
  context.verification = { status: "passed", iteration, runnerObserved: true, commands: commandResults, summary };
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "verification.completed",
    message: "Multi-repo deterministic verification passed",
    payload: { iteration, summary, commands: commandResults.map((result) => result.command), verification: context.verification, multiRepo: true }
  });
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "quality_gate.status",
    message: "Runner-observed deterministic verification passed",
    payload: { verification: context.verification, publishAllowed: true, mergeConfidence: "verified", multiRepo: true }
  });
  context.history.push({ role: "deterministic-verifier", purpose: `verification-${iteration}`, summary });
  context.outputs["deterministic-verifier"] = summary;
  return null;
}

export async function runVisualVerificationStageForRuntimeIfEnabled(
  store: JobStore,
  config: AppConfig,
  job: Job,
  workspace: WorkspaceConfig,
  multiRepo: PreparedMultiRepoWorkspace | null,
  context: PipelineContext,
  iteration: number
): Promise<string | null> {
  // Skip when benchmark product surfaces are disabled
  if (config.benchmark.enabled && config.benchmark.disableProductSurfaces) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "visual.skipped",
      message: "Visual verification skipped (benchmark product surfaces disabled)",
      payload: { iteration }
    });
    return null;
  }

  if (!multiRepo) {
    const effectiveConfig = resolveVisualConfig(
      config.workflow.visualVerification,
      workspace.visualVerification
    );
    if (!effectiveConfig.enabled) {
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        type: "visual.skipped",
        message: "Visual verification disabled",
        payload: { iteration }
      });
      return null;
    }
    return runVisualVerificationStage(store, config, job, workspace, context, iteration, effectiveConfig);
  }

  // Multi-repo: run per changed child repo that has a web server
  const diffs = await collectMultiRepoDiffs(multiRepo);
  for (const diff of diffs) {
    const effectiveConfig = resolveVisualConfig(
      config.workflow.visualVerification,
      diff.workspace.visualVerification
    );
    if (!effectiveConfig.enabled) {
      await emitEvent(store, config, diff.workspace, {
        jobId: job.id,
        type: "visual.skipped",
        message: "Visual verification disabled",
        payload: { iteration, directoryName: diff.directoryName }
      });
      continue;
    }
    const failure = await runVisualVerificationStage(store, config, job, diff.workspace, context, iteration, effectiveConfig, diff.directoryName);
    if (failure) return failure;
  }
  return null;
}

async function runVisualVerificationStage(
  store: JobStore,
  config: AppConfig,
  job: Job,
  workspace: WorkspaceConfig,
  context: PipelineContext,
  iteration: number,
  visualConfig: ReturnType<typeof resolveVisualConfig>,
  directoryName?: string
): Promise<string | null> {
  const artifactsRoot = resolveVisualArtifactsRoot(visualConfig, workspace);
  const prefix = directoryName ? `[${directoryName}] ` : "";

  // Detect dev server script
  const devServer = await detectDevServerScript(workspace.path, visualConfig);
  if (!devServer) {
    const summary = `${prefix}No web dev server detected. Visual verification skipped.`;
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "visual.skipped",
      message: summary,
      payload: { iteration, directoryName, workspacePath: workspace.path }
    });
    return null;
  }

  const captures = planVisualCaptures(visualConfig);
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "visual.started",
    message: `${prefix}Visual verification started`,
    payload: {
      iteration,
      directoryName,
      workspacePath: workspace.path,
      routes: visualConfig.routes,
      viewports: visualConfig.viewports.map((v) => ({ id: v.id, label: v.label, width: v.width, height: v.height })),
      serverCommand: devServer.command,
      captureCount: captures.length
    }
  });

  const artifacts: VisualArtifact[] = [];
  let stageError: string | undefined;
  let devHandle: { stderr(): string } | undefined;

  try {
    // Start dev server, capture, stop
    const server = await startDevServer(workspace.path, devServer.command, visualConfig);
    devHandle = server;
    try {
      await waitForReady(server.baseUrl, visualConfig.readyPath, visualConfig.readyTimeoutMs);
      const captured = await captureScreenshots(
        server.baseUrl,
        captures,
        artifactsRoot,
        job.id,
        { captureTimeoutMs: visualConfig.captureTimeoutMs }
      );
      artifacts.push(...captured);
    } finally {
      await server.stop().catch(() => undefined);
    }
  } catch (error) {
    const base = error instanceof Error ? error.message : String(error);
    const stderr = devHandle?.stderr() ?? "";
    stageError = stderr ? `${base}\nServer stderr:\n${stderr}` : base;
  }

  // Emit per-artifact events
  for (const artifact of artifacts) {
    const artId = artifact.artifactId || artifactId(job.id, artifact.route, artifact.viewport);
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "visual.captured",
      message: `${prefix}Captured ${artifact.route} at ${artifact.viewport.label}`,
      payload: {
        iteration,
        directoryName,
        artifactId: artId,
        route: artifact.route,
        viewport: { id: artifact.viewport.id, label: artifact.viewport.label, width: artifact.viewport.width, height: artifact.viewport.height },
        contentType: "image/png",
        bytes: artifact.bytes,
        capturedAt: artifact.capturedAt,
        ...(artifact.error ? { error: artifact.error } : {}),
        ...(artifact.consoleErrors?.length ? { consoleErrors: artifact.consoleErrors } : {})
      }
    });
  }

  const pageErrorArtifacts = artifacts.filter((a) => a.consoleErrors?.length);
  if (stageError || (visualConfig.mode === "required" && (!artifacts.length || artifacts.some((a) => a.error || a.consoleErrors?.length)))) {
    const summary = stageError
      ? `${prefix}Visual verification failed: ${stageError}`
      : pageErrorArtifacts.length
        ? `${prefix}Visual verification found page errors - ${pageErrorArtifacts.map((a) => `${a.route}@${a.viewport.id}: ${a.consoleErrors!.join("; ")}`).join(" | ").slice(0, 800)}`
        : `${prefix}Visual verification failed to capture screenshots`;
    context.visualVerification = { status: "failed", summary, artifactCount: artifacts.filter((a) => !a.error && !a.consoleErrors?.length).length };
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "visual.failed",
      message: summary,
      payload: { iteration, directoryName, error: stageError, artifactCount: artifacts.length }
    });
    if (visualConfig.mode === "required") {
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        type: "quality_gate.blocked",
        message: "Visual verification required and failed",
        payload: { visualVerification: context.visualVerification, publishAllowed: false, mergeConfidence: "blocked" }
      });
    } else {
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        type: "quality_gate.status",
        message: "Visual verification failed (advisory)",
        payload: { visualVerification: context.visualVerification, publishAllowed: true, mergeConfidence: "unverified" }
      });
    }
    return visualConfig.mode === "required" ? summary : null;
  }

  const summary = pageErrorArtifacts.length
    ? `${prefix}Visual verification captured ${artifacts.length} screenshot${artifacts.length === 1 ? "" : "s"} but observed page errors (advisory) on: ${pageErrorArtifacts.map((a) => `${a.route}@${a.viewport.id}`).join(", ")}`
    : `${prefix}Visual verification passed: ${artifacts.length} screenshot${artifacts.length === 1 ? "" : "s"} captured`;
  context.visualVerification = { status: "passed", summary, artifactCount: artifacts.length };
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "visual.completed",
    message: summary,
    payload: { iteration, directoryName, artifactCount: artifacts.length, pageErrorCount: pageErrorArtifacts.length, summary }
  });
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "quality_gate.status",
    message: pageErrorArtifacts.length ? "Visual verification passed with page errors (advisory)" : "Visual verification passed",
    payload: { visualVerification: context.visualVerification, publishAllowed: true, mergeConfidence: pageErrorArtifacts.length ? "unverified" : "verified" }
  });
  return null;
}

function multiRepoVerificationTarget(workspace: WorkspaceConfig, directoryName: string): Record<string, unknown> {
  return {
    workspaceId: workspace.id,
    label: workspace.label,
    directoryName,
    workspacePath: workspace.path,
    repository: workspace.source?.type === "github" ? workspace.source.repository : null
  };
}

function aggregateMultiRepoDiff(diffs: Array<{ workspace: WorkspaceConfig; directoryName: string; stat: string; diff: string }>): { stat: string; diff: string } | null {
  if (!diffs.length) return null;
  const stat = diffs
    .map((item) => [`# ${item.directoryName} (${item.workspace.label})`, item.stat.trim()].filter(Boolean).join("\n"))
    .join("\n\n")
    .slice(0, 8000);
  const diff = diffs
    .map((item) => [`# ${item.directoryName} (${item.workspace.label})`, item.diff.trim()].filter(Boolean).join("\n"))
    .join("\n\n")
    .slice(0, 60000);
  return { stat, diff };
}

async function runDeterministicVerificationStage(
  store: JobStore,
  config: AppConfig,
  job: Job,
  workspace: WorkspaceConfig,
  context: PipelineContext,
  iteration: number
): Promise<string | null> {
  const workspaceDiff = workspace.verification?.length
    ? null
    : (await collectWorkspacePatch(workspace).catch(() => null))?.diff ?? null;
  const commands = await plannedVerificationCommands(workspace.path, {
    configured: workspace.verification,
    workspaceDiff,
    container: workspace.verificationContainer
  }).catch((error) => {
    throw new Error(`Deterministic verification planning failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (context.reproTest) commands.unshift(context.reproTest.command);
  if (context.acceptanceTest) commands.unshift(context.acceptanceTest.command);
  if (!commands.length) {
    const summary = "No deterministic verification commands detected. Do not treat model-reported tests or builds as a green verification result.";
    context.verification = {
      status: "skipped",
      iteration,
      runnerObserved: true,
      commands: [],
      summary
    };
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "verification.skipped",
      message: "No deterministic verification commands detected",
      payload: { iteration, workspacePath: workspace.path, verification: context.verification }
    });
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "quality_gate.status",
      message: "No runner-observed deterministic verification commands were detected",
      payload: { verification: context.verification, publishAllowed: true, mergeConfidence: "unverified" }
    });
    return null;
  }

  const commandResults: PipelineVerificationCommandResult[] = [];

  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "verification.started",
    message: "Deterministic verification started",
    payload: { iteration, commands: commands.map(formatCommand) }
  });

  for (const command of commands) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "verification.command.started",
      message: `Running ${formatCommand(command)}`,
      payload: { iteration, label: command.label, command: formatCommand(command), timeoutMs: command.timeoutMs }
    });
    try {
      const result = await runVerificationCommand(workspace.path, command, workspace.verificationContainer);
      commandResults.push({
        label: command.label,
        command: formatCommand(command),
        status: "passed",
        durationMs: result.durationMs
      });
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        type: "verification.command.completed",
        message: `${formatCommand(command)} completed`,
        payload: { iteration, ...verificationOutputPayload(result) }
      });
    } catch (error) {
      if (!(error instanceof VerificationCommandError)) throw error;
      if (isEnvironmentVerificationFailure(error)) {
        commandResults.push({
          label: error.command.label,
          command: formatCommand(error.command),
          status: "environment_skipped",
          durationMs: error.durationMs
        });
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          type: "verification.command.environment_skipped",
          message: `${formatCommand(error.command)} could not produce evidence (environment/import failure); not treated as red`,
          payload: { iteration, ...verificationFailurePayload(error) }
        });
        continue;
      }
      const summary = verificationFailureSummary(error, iteration);
      commandResults.push({
        label: error.command.label,
        command: formatCommand(error.command),
        status: "failed",
        durationMs: error.durationMs
      });
      context.verification = {
        status: "failed",
        iteration,
        runnerObserved: true,
        commands: commandResults,
        summary,
        failedCommand: formatCommand(error.command)
      };
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        type: "verification.command.failed",
        message: `${formatCommand(error.command)} failed`,
        payload: { iteration, ...verificationFailurePayload(error), verification: context.verification }
      });
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        type: "quality_gate.blocked",
        message: "Runner-observed deterministic verification failed",
        payload: { verification: context.verification, publishAllowed: false, mergeConfidence: "blocked" }
      });
      context.history.push({ role: "deterministic-verifier", purpose: `verification-${iteration}`, summary });
      context.outputs["deterministic-verifier"] = summary;
      return summary;
    }
  }

  if (!commandResults.some((result) => result.status === "passed")) {
    // Every command was environment_skipped: nothing produced a green signal, so do not
    // claim the patch is verified. Proceed without a repair loop (there is no red signal
    // either), but report merge confidence as unverified instead of verified.
    const summary = "Deterministic verification produced no usable signal (all commands skipped on environment failures). Do not treat this as a green verification result.";
    context.verification = { status: "skipped", iteration, runnerObserved: true, commands: commandResults, summary };
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "verification.skipped",
      message: "Deterministic verification produced no usable signal",
      payload: { iteration, workspacePath: workspace.path, verification: context.verification }
    });
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      type: "quality_gate.status",
      message: "Runner-observed deterministic verification produced no usable signal",
      payload: { verification: context.verification, publishAllowed: true, mergeConfidence: "unverified" }
    });
    return null;
  }

  const summary = `Deterministic verification passed on iteration ${iteration}: ${commands.map(formatCommand).join("; ")}`;
  context.verification = {
    status: "passed",
    iteration,
    runnerObserved: true,
    commands: commandResults,
    summary
  };
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "verification.completed",
    message: "Deterministic verification passed",
    payload: { iteration, summary, commands: commands.map(formatCommand), verification: context.verification }
  });
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "quality_gate.status",
    message: "Runner-observed deterministic verification passed",
    payload: { verification: context.verification, publishAllowed: true, mergeConfidence: "verified" }
  });
  context.history.push({ role: "deterministic-verifier", purpose: `verification-${iteration}`, summary });
  context.outputs["deterministic-verifier"] = summary;
  return null;
}

function pipelineStatusPayload(
  config: AppConfig,
  job: Job,
  context: PipelineContext,
  status: "completed" | "failed" | "aborted",
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  const verification = context.verification ?? notRunVerification();
  const qualityGate = qualityGateFor(status, verification);
  const report = fullJobCompletionReport(job, status, verification, qualityGate, context);
  return {
    mode: job.mode,
    metrics: context.metrics,
    budget: config.budget,
    verification,
    qualityGate,
    ...report,
    ...extra
  };
}

function notRunVerification(): PipelineVerificationSummary {
  return {
    status: "not_run",
    iteration: null,
    runnerObserved: true,
    commands: [],
    summary: "Deterministic verification was not run."
  };
}

function qualityGateFor(status: "completed" | "failed" | "aborted", verification: PipelineVerificationSummary): Record<string, unknown> {
  if (status !== "completed") {
    return {
      status: "blocked",
      reason: status,
      runnerObservedVerification: verification.status,
      publishAllowed: false
    };
  }
  if (verification.status === "passed") {
    return {
      status: "verified",
      reason: "runner_observed_verification_passed",
      runnerObservedVerification: verification.status,
      publishAllowed: true
    };
  }
  return {
    status: "unverified",
    reason: verification.status === "skipped" ? "no_deterministic_commands_detected" : "deterministic_verification_missing",
    runnerObservedVerification: verification.status,
    publishAllowed: true
  };
}

function shouldCompleteBenchmarkAfterBuild(config: AppConfig): boolean {
  return config.benchmark.enabled && config.benchmark.budgets.maxRepairLoops === 0;
}

function fullJobCompletionReport(
  job: Job,
  status: "completed" | "failed" | "aborted",
  verification: PipelineVerificationSummary,
  qualityGate: Record<string, unknown>,
  context?: PipelineContext
): { summary: string; fullReport: string; slackSummary: string } {
  const verificationLines = verificationReportLines(verification);
  const qualityStatus = String(qualityGate.status ?? "unknown");
  const visualLines = visualReportLines(context?.visualVerification);
  const summaryLines = [
    `Result: ${status}`,
    `Quality gate: ${qualityStatus}`,
    ...verificationLines.slice(0, 8),
    ...visualLines.slice(0, 4)
  ].filter(Boolean);
  const fullLines = [
    `Result: ${status}`,
    `Quality gate: ${qualityStatus}`,
    "",
    "Runner-observed verification:",
    ...verificationLines,
    ...visualLines.length ? ["", "Visual verification:", ...visualLines] : [],
    "",
    "Important: model or reviewer statements about tests are advisory only. This report treats only runner-observed deterministic commands as green verification evidence."
  ];
  return {
    summary: summaryLines.join("\n"),
    fullReport: fullLines.join("\n"),
    slackSummary: [
      `AI Dev Team ${job.mode} job ${status}.`,
      `Quality gate: ${qualityStatus}.`,
      ...verificationLines.slice(0, 10),
      ...visualLines.slice(0, 3)
    ].join("\n")
  };
}

function visualReportLines(visual: PipelineContext["visualVerification"]): string[] {
  if (!visual) return [];
  if (visual.status === "passed") {
    return [`Visual verification: passed - ${visual.artifactCount} screenshot${visual.artifactCount === 1 ? "" : "s"} captured.`];
  }
  if (visual.status === "failed") {
    return [`Visual verification: failed - ${visual.summary}`];
  }
  return [`Visual verification: ${visual.status}.`];
}

function verificationReportLines(verification: PipelineVerificationSummary): string[] {
  if (verification.status === "passed") {
    return [
      `Verification: passed on iteration ${verification.iteration ?? "unknown"}.`,
      ...verification.commands.map((command) => `- ${command.status === "passed" ? "PASS" : "FAIL"} \`${command.command}\` (${Math.round(command.durationMs / 1000)}s)`)
    ];
  }
  if (verification.status === "failed") {
    return [
      `Verification: failed on iteration ${verification.iteration ?? "unknown"}.`,
      verification.failedCommand ? `Failed command: \`${verification.failedCommand}\`.` : "",
      ...verification.commands.map((command) => `- ${command.status === "passed" ? "PASS" : "FAIL"} \`${command.command}\` (${Math.round(command.durationMs / 1000)}s)`)
    ].filter(Boolean);
  }
  if (verification.status === "skipped") {
    return [
      "Verification: skipped.",
      "No deterministic commands were detected; do not treat this as a green build/test result."
    ];
  }
  return [
    "Verification: not run.",
    "Do not treat this as a green build/test result."
  ];
}

type EngineInput = Parameters<CodingEngine["run"]>[0];

async function runEngineForStep(engine: CodingEngine, input: EngineInput, store: JobStore, config: AppConfig, workspace: WorkspaceConfig, options: { timeoutMs?: number } = {}) {
  const abortController = new AbortController();
  let timedOut = false;
  const timeout = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        abortController.abort();
      }, options.timeoutMs)
    : null;
  const stopAbortWatcher = startAbortWatcher(store, input.job.id, abortController);
  const stream = engine.run({ ...input, abortSignal: abortController.signal });
  const guard = createEngineStepGuard(input);
  try {
    const first = await nextEngineResult(stream, abortController.signal);
    if (first.kind === "aborted") return await abortEngineStepAndThrow(stream, store, config, workspace, input, timedOut, options.timeoutMs);
    let next: IteratorResult<EngineEvent, EngineRunResult> = first.result;
    while (!next.done) {
      recordEngineEventMetric(input.context.metrics, next.value);
      await emitEvent(store, config, workspace, {
        jobId: input.job.id,
        stepId: input.step.id,
        role: input.role,
        type: next.value.type,
        message: next.value.message,
        payload: next.value.payload ?? {}
      });
      const guardReason = guard(next.value);
      if (guardReason) {
        await emitEvent(store, config, workspace, {
          jobId: input.job.id,
          stepId: input.step.id,
          role: input.role,
          type: "step.guard.aborted",
          message: guardReason,
          payload: { purpose: input.purpose ?? null }
        });
        abortController.abort();
        disposeEngineStream(stream);
        throw new Error(guardReason);
      }
      const deniedPolicy = terminalDeniedPolicyForEvent(next.value);
      if (deniedPolicy) {
        if (isFatalToolPolicyBlock(deniedPolicy)) {
          abortController.abort();
          disposeEngineStream(stream);
          throw new ToolPolicyBlockedError(deniedPolicy);
        }
      }
      const policy = policyDecisionForEvent(config, next.value, input.workspace.path);
      if (policy) {
        if (policy.action !== "allow") {
          await emitEvent(store, config, workspace, {
            jobId: input.job.id,
            stepId: input.step.id,
            role: input.role,
            type: policy.action === "block" ? "tool.policy.blocked" : "tool.policy.checked",
            message: policy.reason,
            payload: { ...policy }
          });
        }
        if (policy.action === "block") {
          if (isFatalToolPolicyBlock(policy)) {
            abortController.abort();
            disposeEngineStream(stream);
            throw new ToolPolicyBlockedError(policy);
          }
        }
      }
      if (abortController.signal.aborted) {
        return await abortEngineStepAndThrow(stream, store, config, workspace, input, timedOut, options.timeoutMs);
      }
      const nextResult = await nextEngineResult(stream, abortController.signal);
      if (nextResult.kind === "aborted") {
        return await abortEngineStepAndThrow(stream, store, config, workspace, input, timedOut, options.timeoutMs);
      }
      next = nextResult.result;
    }
    if (abortController.signal.aborted) {
      return await abortEngineStepAndThrow(stream, store, config, workspace, input, timedOut, options.timeoutMs);
    }
    return next.value;
  } finally {
    if (timeout) clearTimeout(timeout);
    stopAbortWatcher();
  }
}

type EngineNextResult =
  | { kind: "next"; result: IteratorResult<EngineEvent, EngineRunResult> }
  | { kind: "aborted" };

function nextEngineResult(
  stream: AsyncGenerator<EngineEvent, EngineRunResult, void>,
  signal: AbortSignal
): Promise<EngineNextResult> {
  if (signal.aborted) return Promise.resolve({ kind: "aborted" });
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve({ kind: "aborted" });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    stream.next().then(
      (result) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve({ kind: "next", result });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function disposeEngineStream(stream: AsyncGenerator<EngineEvent, EngineRunResult, void>): void {
  void stream.return?.(undefined as never).catch(() => undefined);
}

async function abortEngineStepAndThrow(
  stream: AsyncGenerator<EngineEvent, EngineRunResult, void>,
  store: JobStore,
  config: AppConfig,
  workspace: WorkspaceConfig,
  input: EngineInput,
  timedOut: boolean,
  timeoutMs: number | undefined
): Promise<never> {
  disposeEngineStream(stream);
  await emitEvent(store, config, workspace, {
    jobId: input.job.id,
    stepId: input.step.id,
    role: input.role,
    type: "engine.aborted",
    message: timedOut ? `${input.role} timed out after ${timeoutMs}ms` : `${input.role} aborted`,
    payload: { timedOut, timeoutMs: timeoutMs ?? null, synthetic: true }
  }).catch(() => undefined);
  throw engineStepAbortError(timedOut, timeoutMs);
}

function engineStepAbortError(timedOut: boolean, timeoutMs: number | undefined): Error {
  if (timedOut) return new Error(`Engine step timed out after ${timeoutMs}ms`);
  return new PipelineAbortedError();
}

export type ChatIntent = "chat" | "clarify" | "plan" | "build" | "review";

const CHAT_INTENTS: readonly ChatIntent[] = ["chat", "clarify", "plan", "build", "review"];

/**
 * The chat role ends its turn with one `AI_DEV_TEAM_INTENT: <intent>` line. Parse the last
 * such marker. Anything missing or unrecognized falls back to `chat` so the team is never
 * launched silently - escalation must be an explicit, recognized intent.
 */
export function parseChatIntent(summary: string | null | undefined): ChatIntent {
  if (!summary) return "chat";
  const matches = [...summary.matchAll(/AI_DEV_TEAM_INTENT:\s*([a-zA-Z_]+)/gi)];
  const token = matches.at(-1)?.[1]?.toLowerCase();
  return token && (CHAT_INTENTS as readonly string[]).includes(token) ? token as ChatIntent : "chat";
}

/** Parse a github owner/repo from a git `origin` remote URL (https or ssh). */
export function githubFullNameFromRemote(remote: string | null): string | null {
  if (!remote) return null;
  const match = remote.match(/github\.com[:\/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  return match?.[1] ?? null;
}

/**
 * The default web entry point: one read-only conversational turn that either answers directly
 * or, via its intent marker, asks the runtime to escalate into plan/build/review. Root-scoped
 * jobs stay in the mounted root and require manual publication; an explicitly selected
 * workspace remains authoritative.
 */
async function runChatModeSession(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext
): Promise<{ intent: ChatIntent; summary: string }> {
  const role = config.workflow.chat ?? config.workflow.orchestrator;
  const rootScoped = job.workspaceId === config.workspaceRoot.id;
  const repos = rootScoped ? config.workspaces.map((item) => item.label).filter(Boolean) : [];
  const focus = rootScoped
    ? [
        `This is a root-scoped session in ${workspace.path}; repositories are subfolders.`,
        repos.length ? `Repositories present include: ${repos.join(", ")}.` : "",
        "Use read-only inspection to identify the relevant repository or repositories. A build escalation remains root-scoped and its changes require manual review and publication."
      ].filter(Boolean).join(" ")
    : [
        `This session is explicitly scoped to the selected workspace ${workspace.label} at ${workspace.path}.`,
        "The selection is authoritative for chat and every escalation: stay inside this workspace and do not choose, create, or switch to another repository."
      ].join(" ");
  const result = await runConfiguredRole(store, engine, config, job, initialSteps, workspace, context, role, "chat", focus);
  const intent = parseChatIntent(result.summary);
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role,
    type: "job.intent.selected",
    message: `Chat intent: ${intent}`,
    payload: { intent, mode: job.mode }
  });
  return { intent, summary: result.summary };
}

async function runPlanModeSession(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext
): Promise<void> {
  await skipInitialStep(store, initialSteps, config.workflow.planner, "plan mode is orchestrator-owned");
  if (config.workflow.tester) await skipInitialStep(store, initialSteps, config.workflow.tester, "plan mode does not run tests");
  await skipInitialStep(store, initialSteps, config.workflow.reviewer, "plan mode does not run implementation review");

  if (shouldRunPlanningArtifactLadder(config)) {
    await runPlanningArtifactLadder(store, engine, config, job, initialSteps, workspace, context);
    return;
  }

  await runOrchestratorPass(store, engine, config, job, initialSteps, workspace, context, "plan-orchestration", planOrchestrationFocus(config));
}

interface PlanningArtifactDefinition {
  id: string;
  title: string;
  instruction: string;
}

const PLANNING_ARTIFACTS: PlanningArtifactDefinition[] = [
  {
    id: "intent-brief",
    title: "Intent Brief",
    instruction: "Capture the user intent, problem statement, scope, non-goals, assumptions, open questions, repository constraints, and approval-sensitive areas."
  },
  {
    id: "implementation-plan",
    title: "Implementation Plan",
    instruction: "Describe likely files/modules, sequencing, delegate opportunities, migration or compatibility concerns, verification checkpoints, and fallback/rollback notes."
  },
  {
    id: "acceptance-risk-test-plan",
    title: "Acceptance, Risk, and Test Plan",
    instruction: "Define acceptance criteria, exact tests or commands to run, risk areas, required human approvals, external evidence needed, and what would make the work incomplete."
  }
];

interface FrozenPlanningArtifact {
  id: string;
  title: string;
  body: string;
}

const BROAD_PATCH_TOURNAMENT_KEYWORDS = [
  "architecture",
  "auth",
  "authorization",
  "billing",
  "concurrency",
  "database",
  "migration",
  "multi-tenant",
  "performance",
  "refactor",
  "schema",
  "security"
];

async function runPlanningArtifactLadder(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext
): Promise<FrozenPlanningArtifact[]> {
  const planning = config.workflow.planning;
  const partner = planning?.partner;
  const maxReviewRounds = Math.max(1, planning?.maxIterations ?? 1);
  const frozen: FrozenPlanningArtifact[] = [];
  // The planning artifacts are authored by the configured planner role when one is set
  // (e.g. a frontier GLM planner), so a cheap orchestrator/build team executes a
  // frontier-quality plan. Falls back to the orchestrator when no planner is configured.
  const author = config.workflow.planner ?? config.workflow.orchestrator;

  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: author,
    type: "planning.artifact_ladder.started",
    message: "Planning artifact ladder started",
    payload: { owner: author, reviewer: partner ?? null, artifacts: PLANNING_ARTIFACTS.map((artifact) => artifact.id), maxReviewRounds }
  });

  for (const artifact of PLANNING_ARTIFACTS) {
    await assertJobNotAborted(store, job.id);
    let draft = await runConfiguredRole(
      store,
      engine,
      config,
      job,
      initialSteps,
      workspace,
      context,
      author,
      `planning-artifact:${artifact.id}`,
      planningArtifactDraftFocus(artifact, frozen),
      delegationOptions(store, engine, config, job, initialSteps, workspace, context, `planning-artifact:${artifact.id}`)
    );
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: author,
      type: "planning.artifact.drafted",
      message: `${artifact.title} drafted`,
      payload: { artifact: artifact.id, title: artifact.title, body: draft.summary }
    });

    if (partner) {
      let approved = false;
      for (let round = 1; round <= maxReviewRounds; round += 1) {
        await assertJobNotAborted(store, job.id);
        const review = await runConfiguredRole(
          store,
          engine,
          config,
          job,
          initialSteps,
          workspace,
          context,
          partner,
          `planning-artifact-review:${artifact.id}:${round}`,
          planningArtifactReviewFocus(artifact, draft.summary, frozen),
          delegationOptions(store, engine, config, job, initialSteps, workspace, context, `planning-artifact-review:${artifact.id}:${round}`)
        );
        const status = parseGateStatus(review.summary);
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          role: partner,
          type: "planning.artifact.reviewed",
          message: `${artifact.title} reviewed (${status})`,
          payload: { artifact: artifact.id, title: artifact.title, round, status, reviewer: partner, summary: review.summary }
        });
        if (status !== "needs_revision") {
          approved = true;
          break;
        }
        if (round >= maxReviewRounds) {
          throw new Error(`${artifact.title} did not pass planning review after ${maxReviewRounds} round(s): ${review.summary.slice(0, 1000)}`);
        }
        await assertJobNotAborted(store, job.id);
        draft = await runConfiguredRole(
          store,
          engine,
          config,
          job,
          initialSteps,
          workspace,
          context,
          author,
          `planning-artifact-revise:${artifact.id}:${round}`,
          planningArtifactRevisionFocus(artifact, draft.summary, review.summary, frozen),
          delegationOptions(store, engine, config, job, initialSteps, workspace, context, `planning-artifact-revise:${artifact.id}:${round}`)
        );
      }
      if (!approved) throw new Error(`${artifact.title} could not be approved`);
    }

    const frozenArtifact = { id: artifact.id, artifact: artifact.id, title: artifact.title, body: draft.summary };
    frozen.push(frozenArtifact);
    // Hand the planner's acceptance criteria to the (later) spec-derived acceptance-test stage so
    // it tests the full enumerated scope instead of improvising - the lever that turns variable
    // acceptance coverage into consistent, comprehensive coverage.
    if (artifact.id === "acceptance-risk-test-plan") context.acceptancePlan = draft.summary;
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: author,
      type: "planning.artifact.frozen",
      message: `${artifact.title} frozen`,
      payload: frozenArtifact
    });
  }

  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: author,
    type: "planning.artifact_ladder.completed",
    message: "Planning artifacts frozen",
    payload: { artifacts: frozen.map((artifact) => ({ id: artifact.id, title: artifact.title })) }
  });

  if (!planning?.finalGate) return frozen;
  const planningGate = frontierGateDecision(config, context, "plan");
  if (!planningGate.shouldRun) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: planning.finalGate,
      type: "planning.gate.skipped",
      message: "Frontier plan gate skipped for cheap default",
      payload: { mode: config.workflow.frontierGate ?? "off", reason: planningGate.reason }
    });
    return frozen;
  }

  for (let attempt = 1; attempt <= planning.finalGateMaxRetries + 1; attempt += 1) {
    await assertJobNotAborted(store, job.id);
    const gate = await runConfiguredRole(
      store,
      engine,
      config,
      job,
      initialSteps,
      workspace,
      context,
      planning.finalGate,
      `planning-gate-${attempt}`,
      compressedPlanningArtifact(context)
    );
    const status = parseGateStatus(gate.summary);
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: planning.finalGate,
      type: "planning.gate.status",
      message: status === "needs_revision" ? "Plan gate requested revision" : "Plan gate approved or gave advisory feedback",
      payload: { status, attempt, finalGate: planning.finalGate }
    });
    if (status !== "needs_revision") return frozen;
    if (attempt > planning.finalGateMaxRetries) {
      throw new Error(`Plan gate did not approve after ${attempt} attempt(s): ${gate.summary.slice(0, 1000)}`);
    }
  }

  return frozen;
}

async function skipInitialStep(store: JobStore, initialSteps: JobStep[], role: RoleId, reason: string): Promise<void> {
  const step = initialSteps.find((item) => item.role === role && item.status === "pending");
  if (!step) return;
  step.status = "skipped";
  await store.updateStepStatus(step.id, "skipped", { summary: `Skipped: ${reason}` });
}

function shouldRunPlanningArtifactLadder(config: AppConfig): boolean {
  return Boolean(config.workflow.planning?.enabled);
}

async function runOrchestratorPass(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  purpose: string,
  reviewFeedback: string | null
): Promise<EngineRunResult | null> {
  const forcedTournament = shouldRunPatchTournament(config, purpose);
  const canRunRequestedTournament = canRunRequestedPatchTournament(config, purpose);
  const preflightRequest = canRunRequestedTournament
    ? await modelTriggeredPatchTournamentRequest(store, engine, config, job, initialSteps, workspace, context, purpose, reviewFeedback)
    : { requested: false, reason: null, candidateLimit: null };
  const executePrePrimaryTournament = shouldExecutePrePrimaryPatchTournament(config, purpose, reviewFeedback, forcedTournament, preflightRequest);
  const prePrimaryTournamentContext = executePrePrimaryTournament
    ? forkPipelineContextForCandidateBuild(context)
    : null;
  const tournamentContext = executePrePrimaryTournament
    ? prePrimaryTournamentContext
    : null;
  const tournamentPromise = tournamentContext
    ? runPatchTournamentCandidates(store, engine, config, job, initialSteps, workspace, tournamentContext, purpose, reviewFeedback, preflightRequest.requested ? preflightRequest.candidateLimit ?? 1 : null)
      .then((result) => ({ result, error: null }))
      .catch((error: unknown) => ({ result: null, error }))
    : Promise.resolve<{ result: PatchTournamentCandidate[] | null; error: unknown | null }>({ result: null, error: null });
  const tandemPromise = !tournamentContext && shouldRunTandemBuild(config, context, purpose, reviewFeedback)
    ? runTandemBuildPartner(store, engine, config, job, initialSteps, workspace, context, purpose, reviewFeedback)
      .then((result) => ({ result, error: null }))
      .catch((error: unknown) => ({ result: null, error }))
    : Promise.resolve<{ result: EngineRunResult | null; error: unknown | null }>({ result: null, error: null });

  const orchestrator = await runConfiguredRole(store, engine, config, job, initialSteps, workspace, context, config.workflow.orchestrator, purpose, reviewFeedback, delegationOptions(store, engine, config, job, initialSteps, workspace, context, purpose));
  const tandemOutcome = await tandemPromise;
  if (tandemOutcome.error) throw tandemOutcome.error;
  const tandem = tandemOutcome.result;
  let integration: EngineRunResult | null = null;
  const delegations = parseDelegationRequests(orchestrator.summary, config.workflow.delegateAgents, config.workflow.maxDelegationsPerPass);

  if (delegations.length) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: config.workflow.orchestrator,
      type: "delegation.requested",
      message: `Orchestrator requested ${delegations.length} subagent task(s)`,
      payload: { delegations, source: "contract" }
    });

    await runDelegationBatch(store, engine, config, job, initialSteps, workspace, context, delegations, purpose, "contract");
  }

  if (delegations.length || tandem) {
    integration = await runConfiguredRole(
      store,
      engine,
      config,
      job,
      initialSteps,
      workspace,
      context,
      config.workflow.orchestrator,
      `${purpose}-integrate`,
      tandem ? [
        "Integrate this tandem build partner result and any delegate results into the main workspace.",
        "Compare candidate approaches explicitly. Choose main, tandem, hybrid, or reject both, then summarize the decision under a `Candidate decision` heading.",
        tandem.summary
      ].join("\n\n") : null
    );
  }

  if (tournamentContext) {
    const tournamentOutcome = await tournamentPromise;
    if (tournamentOutcome.error) throw tournamentOutcome.error;
    const candidates = tournamentOutcome.result ?? [];
    try {
      mergePipelineMetrics(context.metrics, tournamentContext.metrics);
      updateBudgetStatus(config, context.metrics);
      assertBudgetWithinHardCap(config, context.metrics);
      await runPatchTournamentJudge(store, engine, config, job, initialSteps, workspace, context, purpose, reviewFeedback, integration ?? orchestrator, candidates);
    } catch (error) {
      await cleanupPatchTournamentCandidates(candidates, "failed");
      throw error;
    }
  } else if (canRunRequestedTournament) {
    await runRequestedPatchTournamentIfNeeded(
      store,
      engine,
      config,
      job,
      initialSteps,
      workspace,
      context,
      prePrimaryTournamentContext ?? forkPipelineContextForCandidateBuild(context),
      purpose,
      reviewFeedback,
      integration ?? orchestrator,
      [orchestrator.summary, integration?.summary ?? ""].filter(Boolean).join("\n")
    );
  }
  return integration ?? orchestrator;
}

// Controlled reviewer A/B: when a review job carries a `review.fixture_patch` event, apply that patch
// to the worktree as the uncommitted change under review. Every reviewer model then evaluates the
// identical diff, removing the build-variance confound of comparing reviewers across different builds.
async function applyReviewFixtureIfPresent(
  store: JobStore,
  config: AppConfig,
  job: Job,
  workspace: WorkspaceConfig
): Promise<void> {
  const fixtureEvent = (await store.listEvents(job.id)).find((event) => event.type === "review.fixture_patch");
  const patch = typeof fixtureEvent?.payload.patch === "string" ? fixtureEvent.payload.patch : null;
  if (!patch?.trim()) return;
  await replaceWorkspacePatch(workspace, patch);
  const diff = await collectWorkspaceDiff(workspace).catch(() => null);
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "review.fixture_applied",
    message: "Applied review fixture patch (controlled reviewer A/B)",
    payload: { patchBytes: patch.length, stat: diff?.stat ?? null }
  });
}

async function runReviewOrchestratorPass(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext
): Promise<void> {
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.orchestrator,
    type: "review.orchestrator.started",
    message: "Review orchestrator started",
    payload: { delegateAgents: config.workflow.delegateAgents }
  });
  await runOrchestratorPass(
    store,
    engine,
    config,
    job,
    initialSteps,
    workspace,
    context,
    "review-orchestration",
    reviewOrchestrationFocus(config)
  );
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.orchestrator,
    type: "review.orchestrator.completed",
    message: "Review orchestrator completed",
    payload: { delegateCount: context.delegations.length }
  });
}

function shouldRunTandemBuild(config: AppConfig, context: PipelineContext, purpose: string, reviewFeedback: string | null): boolean {
  const build = config.workflow.build;
  if (!build?.tandemRole || build.tandemRole === config.workflow.orchestrator || build.mode === "off") return false;
  if (build.mode === "parallel_worktree") return true;
  if (build.mode === "model_triggered" || isPatchTournamentBuildMode(build.mode)) return false;

  const text = [context.originalPrompt, purpose, reviewFeedback ?? ""].join("\n").toLowerCase();
  if (context.originalPrompt.length >= build.policyMinPromptChars) return true;
  if (build.policyPromptIncludes.some((keyword) => text.includes(keyword.toLowerCase()))) return true;
  return purpose.startsWith("review-fix") && context.reviewIterations > 1;
}

function shouldRunPatchTournament(config: AppConfig, purpose: string): boolean {
  const build = config.workflow.build;
  if (!isPrePrimaryPatchTournamentBuildMode(build?.mode)) return false;
  if (purpose !== "implementation") return false;
  return patchTournamentCandidateRoles(config).length > 0;
}

function isPatchTournamentBuildMode(mode: string | undefined): boolean {
  return mode === "patch_tournament" || mode === "protected_patch_tournament" || mode === "portfolio_tournament";
}

function isPrePrimaryPatchTournamentBuildMode(mode: string | undefined): boolean {
  return mode === "patch_tournament" || mode === "protected_patch_tournament";
}

function isProtectedPatchTournament(config: AppConfig): boolean {
  return config.workflow.build?.mode === "protected_patch_tournament" || config.workflow.build?.mode === "portfolio_tournament";
}

function shouldRunPortfolioTournament(config: AppConfig, purpose: string, prompt?: string): boolean {
  const build = config.workflow.build;
  if (build?.mode !== "portfolio_tournament") return false;
  if (purpose !== "implementation") return false;
  if (patchTournamentCandidateRoles(config).length === 0) return false;
  if (prompt !== undefined && !portfolioTournamentGate(build, prompt).run) return false;
  return true;
}

// Decide whether the portfolio candidate+judge pass earns its keep for THIS prompt. It is a serial
// extra build pass and ~90% of the time the judge keeps the primary anyway; candidate wins cluster on
// long/ambiguous UI/feature prompts (measured: wins 891-1871 chars all mention "UI"; primary-kept
// losers are 142-205-char bounded asks like "add rate limiting"). Run when the prompt is long enough
// OR matches a frontend/ambiguity keyword; skip the short bounded majority. If neither gate is
// configured, stay always-on so existing configs don't silently lose the tournament.
export function portfolioTournamentGate(build: TandemBuildConfig, prompt: string): { run: boolean; reason: string } {
  const minChars = build.portfolioPolicyMinPromptChars;
  const keywords = build.portfolioPolicyPromptIncludes;
  const hasLengthGate = typeof minChars === "number" && minChars > 0;
  const hasKeywordGate = Array.isArray(keywords) && keywords.length > 0;
  if (!hasLengthGate && !hasKeywordGate) return { run: true, reason: "portfolio gate not configured (always-on)" };
  if (hasLengthGate && prompt.length >= (minChars as number)) {
    return { run: true, reason: `prompt length ${prompt.length} >= ${minChars}` };
  }
  if (hasKeywordGate) {
    // Word-boundary match, NOT substring: a short keyword like "ui" must match the standalone word
    // "UI", never "b<ui>ld" / "g<ui>de" - otherwise "build me X" (ubiquitous) would keep every job.
    const matched = (keywords as string[]).find((kw) => {
      if (!kw) return false;
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`\\b${escaped}\\b`, "i").test(prompt);
    });
    if (matched) return { run: true, reason: `matched keyword "${matched}"` };
  }
  return { run: false, reason: `bounded prompt (${prompt.length} chars, no ambiguity keyword)` };
}

function canRunRequestedPatchTournament(config: AppConfig, purpose: string): boolean {
  const build = config.workflow.build;
  if (build?.mode !== "model_triggered") return false;
  if (purpose !== "implementation" && !purpose.startsWith("review-fix")) return false;
  return patchTournamentCandidateRoles(config).length > 0;
}

function shouldExecutePrePrimaryPatchTournament(
  config: AppConfig,
  purpose: string,
  reviewFeedback: string | null,
  forcedTournament: boolean,
  request: PatchTournamentRequest
): boolean {
  if (forcedTournament) return true;
  if (!request.requested) return false;
  const execution = candidateExecutionMode(config);
  if (execution === "enabled") return true;
  if (execution === "prompt_only") return true;
  return purpose.startsWith("review-fix") && isDeterministicVerificationFeedback(reviewFeedback);
}

function isDeterministicVerificationFeedback(reviewFeedback: string | null): boolean {
  return Boolean(reviewFeedback && /Deterministic verification failed/i.test(reviewFeedback));
}

function candidateExecutionMode(config: AppConfig): "enabled" | "prompt_only" | "adaptive" {
  return config.workflow.build?.candidateExecution ?? (config.workflow.build?.mode === "model_triggered" ? "adaptive" : "enabled");
}

function patchTournamentCandidateRoles(config: AppConfig, limit?: number | null): RoleId[] {
  const roles = config.workflow.build?.candidateRoles ?? [];
  const filtered = [...new Set(roles)].filter((role) => role !== config.workflow.orchestrator && Boolean(config.roles[role]));
  if (limit === undefined || limit === null) return filtered;
  return filtered.slice(0, Math.max(1, Math.floor(limit)));
}

async function modelTriggeredPatchTournamentRequest(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  purpose: string,
  reviewFeedback: string | null
): Promise<PatchTournamentRequest> {
  const policyRequest = patchTournamentPolicyRequest(config, context, purpose, reviewFeedback);
  if (candidateExecutionMode(config) === "adaptive" && purpose === "implementation") {
    // Adaptive build keeps the primary patch on the implementation pass. Candidates are
    // only spawned on the review-fix pass after deterministic verification fails, so the
    // primary never competes against unverified alternatives chosen by the judge.
    return { requested: false, reason: "adaptive primary pass decides after verification", candidateLimit: null };
  }
  if (policyRequest.requested) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: config.workflow.orchestrator,
      type: "build.tournament.requested",
      message: "Build policy requested a patch tournament",
      payload: { purpose, source: "policy", reason: policyRequest.reason, candidateLimit: policyRequest.candidateLimit ?? 1 }
    });
    return policyRequest;
  }
  return runPatchTournamentPreflight(store, engine, config, job, initialSteps, workspace, context, purpose);
}

function patchTournamentPolicyRequest(config: AppConfig, context: PipelineContext, purpose: string, reviewFeedback: string | null): PatchTournamentRequest {
  const build = config.workflow.build;
  if (!build || (purpose !== "implementation" && !purpose.startsWith("review-fix"))) return { requested: false, reason: null, candidateLimit: null };
  const candidateLimit = patchTournamentPolicyCandidateLimit(config, context, purpose, reviewFeedback);
  if (purpose.startsWith("review-fix") && isDeterministicVerificationFeedback(reviewFeedback)) {
    return { requested: true, reason: "deterministic verification failed", candidateLimit };
  }
  if (purpose !== "implementation") return { requested: false, reason: null, candidateLimit: null };
  // Adaptive execution is failure-only: a primary patch is kept unless deterministic
  // verification fails (handled above on the review-fix pass). Prompt length and keyword
  // policy only escalate the eager "enabled" mode, where candidates run before the primary
  // is verified. This prevents the judge from replacing a primary patch that already passes.
  if (candidateExecutionMode(config) === "adaptive") return { requested: false, reason: null, candidateLimit: null };
  if (context.originalPrompt.length >= build.policyMinPromptChars) {
    return { requested: true, reason: `prompt length >= ${build.policyMinPromptChars}`, candidateLimit };
  }
  const text = [context.originalPrompt, purpose, reviewFeedback ?? ""].join("\n").toLowerCase();
  const keyword = build.policyPromptIncludes.find((item) => item && text.includes(item.toLowerCase()));
  if (keyword) return { requested: true, reason: `matched policy keyword: ${keyword}`, candidateLimit };
  return { requested: false, reason: null, candidateLimit: null };
}

function patchTournamentPolicyCandidateLimit(config: AppConfig, context: PipelineContext, purpose: string, reviewFeedback: string | null): number {
  const available = patchTournamentCandidateRoles(config).length;
  if (available <= 1) return 1;
  const text = [context.originalPrompt, purpose, reviewFeedback ?? ""].join("\n").toLowerCase();
  const broadRisk = BROAD_PATCH_TOURNAMENT_KEYWORDS.some((keyword) => text.includes(keyword));
  const broadPrompt = context.originalPrompt.length >= Math.max(config.workflow.build?.policyMinPromptChars ?? 1200, 3000);
  const repeatedFix = purpose.startsWith("review-fix") && context.reviewIterations > 1;
  return broadRisk || broadPrompt || repeatedFix ? Math.min(2, available) : 1;
}

async function runPatchTournamentPreflight(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  purpose: string
): Promise<PatchTournamentRequest> {
  const result = await runConfiguredRole(
    store,
    engine,
    config,
    job,
    initialSteps,
    workspace,
    context,
    config.workflow.orchestrator,
    `patch-tournament-preflight:${purpose}`,
    patchTournamentPreflightFocus(config)
  );
  const request = parsePatchTournamentRequest(result.summary);
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.orchestrator,
    type: "build.tournament.preflight.completed",
    message: request.requested ? "Primary preflight requested a patch tournament" : "Primary preflight kept build single-pass",
    payload: { purpose, requested: request.requested, reason: request.reason, candidateLimit: request.candidateLimit }
  });
  if (request.requested) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: config.workflow.orchestrator,
      type: "build.tournament.requested",
      message: "Primary preflight requested a patch tournament",
      payload: { purpose, source: "preflight", reason: request.reason, candidateLimit: request.candidateLimit ?? 1 }
    });
  }
  return request;
}

function patchTournamentPreflightFocus(config: AppConfig): string {
  const candidateRoles = patchTournamentCandidateRoles(config);
  return [
    "Decision-only preflight for candidate patch spending. Do not edit files, do not run broad commands, and do not solve the issue here.",
    "Decide whether independent candidate patch solvers are worth running in parallel with your main implementation pass.",
    "Request candidates for ambiguous root causes, multiple plausible fixes, hidden-test risk, weak or missing tests, security/auth/billing/data/concurrency risk, broad refactors, or when the task likely needs fresh model-family diversity.",
    "For SWE-bench, benchmark, regression, or issue-report bugfix prompts, hidden tests are the evaluation target. Request 1 candidate unless the fix is plainly tiny, single-location, and mechanically verifiable from the prompt.",
    "Do not request candidates for typos, docs-only changes, small deterministic fixes, or tasks where the likely patch is localized and easy to verify.",
    `Available candidate roles, in cost-preferred order: ${candidateRoles.join(", ")}.`,
    "For everyday product work, default to no. For hidden-test benchmark bugfixes, default to 1 candidate when uncertain. Use 2 only for broader risk.",
    "End with exactly one of these status lines:",
    "AI_DEV_TEAM_PATCH_TOURNAMENT_REQUESTED: no",
    "AI_DEV_TEAM_PATCH_TOURNAMENT_REQUESTED: yes - <short reason>",
    "If yes, optionally add: AI_DEV_TEAM_PATCH_TOURNAMENT_CANDIDATES: 1"
  ].join("\n");
}

interface PatchTournamentCandidate {
  role: RoleId;
  summary: string;
  workspacePath: string;
  sessionFile: string | null;
  diffStat: string | null;
  diff: string | null;
  cleanup?: (status: PipelineTerminalStatus) => Promise<void>;
  terminalStatus?: PipelineTerminalStatus;
}

export interface PatchTournamentValidationResult {
  label: string;
  command: string;
  status: "passed" | "failed" | "skipped";
  stdout: string;
  stderr: string;
  durationMs: number;
  skipReason?: string;
}

export interface PatchTournamentValidationReport {
  commands: VerificationCommand[];
  primary: PatchTournamentValidationResult[];
  candidates: Array<{ role: RoleId; results: PatchTournamentValidationResult[] }>;
}

export type DecisiveTournamentDecision =
  | { kind: "primary"; reason: string }
  | { kind: "candidate"; role: RoleId; reason: string };

/**
 * Deterministic tournament selection from runner-observed validation evidence. When exactly
 * one patch-bearing contender passes every discriminating validation command (a command at
 * least one contender passed and at least one failed), pick it without consulting the LLM
 * judge: real command results outrank model opinion, and skipping the judge removes both its
 * cost and its error rate on the clearest cases. Returns null when the evidence does not
 * single out one winner, so ambiguous cases still go to the judge.
 */
export function decisiveTournamentWinner(
  report: PatchTournamentValidationReport,
  primaryHasPatch: boolean,
  candidates: Array<Pick<PatchTournamentCandidate, "role" | "diff">>
): DecisiveTournamentDecision | null {
  const contenders = [
    { id: "primary" as const, role: null as RoleId | null, hasPatch: primaryHasPatch, results: report.primary },
    ...candidates.map((candidate) => ({
      id: "candidate" as const,
      role: candidate.role as RoleId | null,
      hasPatch: Boolean(candidate.diff?.trim()),
      results: report.candidates.find((entry) => entry.role === candidate.role)?.results ?? []
    }))
  ].filter((contender) => contender.hasPatch);

  if (!contenders.length) return null;
  if (contenders.length === 1) {
    const sole = contenders[0];
    if (sole.id === "primary") return { kind: "primary", reason: "no candidate produced a patch" };
    if (!primaryHasPatch) return { kind: "candidate", role: sole.role as RoleId, reason: "only this candidate produced a patch" };
    return null;
  }

  const discriminating: number[] = [];
  for (let index = 0; index < report.commands.length; index += 1) {
    const statuses = contenders.map((contender) => contender.results[index]?.status ?? "skipped");
    if (statuses.includes("passed") && statuses.includes("failed")) discriminating.push(index);
  }
  if (!discriminating.length) return null;

  const passesAll = contenders.filter((contender) =>
    discriminating.every((index) => contender.results[index]?.status === "passed")
  );
  if (passesAll.length !== 1) return null;
  const winner = passesAll[0];
  const losersAllFail = contenders.every((contender) =>
    contender === winner || discriminating.some((index) => contender.results[index]?.status === "failed")
  );
  if (!losersAllFail) return null;

  const commandLabels = discriminating.map((index) => report.commands[index]?.label ?? String(index)).join(", ");
  const reason = `sole patch passing discriminating validation (${commandLabels})`;
  return winner.id === "primary"
    ? { kind: "primary", reason }
    : { kind: "candidate", role: winner.role as RoleId, reason };
}

async function applyDecisiveTournamentDecision(
  store: JobStore,
  config: AppConfig,
  job: Job,
  workspace: WorkspaceConfig,
  context: PipelineContext,
  purpose: string,
  judgeRole: RoleId,
  decision: DecisiveTournamentDecision,
  validation: PatchTournamentValidationReport,
  primaryDiff: { stat: string; diff: string } | null,
  candidates: PatchTournamentCandidate[]
): Promise<boolean> {
  const selected = decision.kind === "candidate"
    ? candidates.find((candidate) => candidate.role === decision.role) ?? null
    : null;
  if (decision.kind === "candidate" && selected?.diff?.trim()) {
    try {
      await replaceWorkspacePatch(workspace, selected.diff);
    } catch (error) {
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        role: judgeRole,
        type: "build.tournament.validation.decisive.apply_failed",
        message: `Deterministic validation selected ${selected.role}, but its patch did not apply; falling back to the judge`,
        payload: { purpose, decision, applyError: error instanceof Error ? error.message : String(error) }
      });
      return false;
    }
  }
  const summary = decision.kind === "primary"
    ? `Deterministic validation kept the primary patch without consulting the judge model: ${decision.reason}.`
    : `Deterministic validation selected candidate ${decision.role} without consulting the judge model: ${decision.reason}. Runner applied that candidate patch.`;
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: judgeRole,
    type: "build.tournament.judge.completed",
    message: `Patch tournament decision: ${decision.kind === "candidate" ? `candidate:${decision.role}` : "primary"} (deterministic validation)`,
    payload: {
      purpose,
      judgeRole,
      decision: decision.kind === "candidate" ? { kind: "candidate", role: decision.role } : { kind: "primary" },
      decisionSource: "deterministic_validation",
      judgeModelSkipped: true,
      selectedRole: selected?.role ?? null,
      applied: Boolean(selected),
      applyError: null,
      validation: patchTournamentValidationStatusPayload(validation),
      summary
    }
  });
  await emitPatchTournamentSelectorArtifact(store, config, job, workspace, {
    purpose,
    judgeRole,
    decision: decision.kind === "candidate" ? { kind: "candidate", role: decision.role } : { kind: "primary" },
    decisionSource: "deterministic_validation",
    selectedRole: selected?.role ?? null,
    applied: Boolean(selected),
    applyError: null,
    primaryDiff,
    candidates,
    validation,
    summary
  });
  context.history.push({ role: judgeRole, purpose: `patch-tournament-judge:${purpose}`, summary });
  return true;
}

async function runPatchTournamentCandidates(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  purpose: string,
  reviewFeedback: string | null,
  candidateLimit: number | null = null
): Promise<PatchTournamentCandidate[]> {
  const candidateRoles = patchTournamentCandidateRoles(config, candidateLimit);
  if (config.workflow.build?.candidateExecution === "prompt_only") {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: config.workflow.orchestrator,
      type: "build.tournament.candidates.skipped",
      message: "Patch tournament candidate generation skipped by prompt-only candidate execution mode",
      payload: { purpose, candidateRoles, candidateLimit, candidateExecution: "prompt_only" }
    });
    return [];
  }
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.orchestrator,
    type: "build.tournament.started",
    message: "Patch tournament candidate generation started",
    payload: { purpose, candidateRoles, candidateLimit }
  });
  const settled = await Promise.allSettled(
    candidateRoles.map((role) => runPatchTournamentCandidate(store, engine, config, job, initialSteps, workspace, context, role, purpose, reviewFeedback))
  );
  const candidates: PatchTournamentCandidate[] = [];
  for (const [index, result] of settled.entries()) {
    if (result.status === "fulfilled") candidates.push(result.value);
    else {
      const role = candidateRoles[index] as RoleId;
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        role,
        type: "build.tournament.candidate.failed",
        message: result.reason instanceof Error ? result.reason.message : String(result.reason),
        payload: { role, purpose }
      });
    }
  }
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.orchestrator,
    type: "build.tournament.candidates.completed",
    message: `Patch tournament produced ${candidates.length} candidate(s)`,
    payload: {
      purpose,
      candidates: candidates.map((candidate) => ({
        role: candidate.role,
        workspacePath: candidate.workspacePath,
        sessionFile: candidate.sessionFile,
        diffStat: candidate.diffStat,
        nonEmptyPatch: Boolean(candidate.diff?.trim())
      }))
    }
  });
  return candidates;
}

async function runRequestedPatchTournamentIfNeeded(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  candidateContext: PipelineContext,
  purpose: string,
  reviewFeedback: string | null,
  primary: EngineRunResult,
  requestSource: string
): Promise<void> {
  const request = parsePatchTournamentRequest(requestSource);
  if (!request.requested) return;
  const candidateLimit = request.candidateLimit ?? 1;
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.orchestrator,
    type: "build.tournament.requested",
    message: "Primary orchestrator requested a patch tournament",
    payload: { purpose, source: "primary", reason: request.reason, candidateLimit }
  });
  const candidates = await runPatchTournamentCandidates(
    store,
    engine,
    config,
    job,
    initialSteps,
    workspace,
    candidateContext,
    purpose,
    reviewFeedback,
    candidateLimit
  );
  try {
    mergePipelineMetrics(context.metrics, candidateContext.metrics);
    updateBudgetStatus(config, context.metrics);
    assertBudgetWithinHardCap(config, context.metrics);
    await runPatchTournamentJudge(store, engine, config, job, initialSteps, workspace, context, purpose, reviewFeedback, primary, candidates);
  } catch (error) {
    await cleanupPatchTournamentCandidates(candidates, "failed");
    throw error;
  }
}

async function runPortfolioTournamentAfterPrimary(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  candidateContext: PipelineContext,
  purpose: string,
  reviewFeedback: string | null,
  primary: EngineRunResult
): Promise<void> {
  if (!shouldRunPortfolioTournament(config, purpose, context.originalPrompt)) return;
  const baselineDiff = await collectWorkspacePatch(workspace).catch(() => null);
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.orchestrator,
    type: "build.portfolio.baseline.captured",
    message: baselineDiff?.diff.trim()
      ? "Portfolio tournament banked the primary patch before challenger runs"
      : "Portfolio tournament found no primary patch to bank before challenger runs",
    payload: {
      purpose,
      primaryRole: config.workflow.orchestrator,
      diffStat: baselineDiff?.stat ?? null,
      nonEmptyPatch: Boolean(baselineDiff?.diff.trim()),
      diff: patchTournamentArtifactDiff(config, baselineDiff?.diff ?? null)
    }
  });

  const candidates = await runPatchTournamentCandidates(
    store,
    engine,
    config,
    job,
    initialSteps,
    workspace,
    candidateContext,
    purpose,
    reviewFeedback
  );
  try {
    mergePipelineMetrics(context.metrics, candidateContext.metrics);
    updateBudgetStatus(config, context.metrics);
    assertBudgetWithinHardCap(config, context.metrics);
    await runPatchTournamentJudge(store, engine, config, job, initialSteps, workspace, context, purpose, reviewFeedback, primary, candidates);
  } catch (error) {
    await cleanupPatchTournamentCandidates(candidates, "failed");
    throw error;
  }
}

async function runPatchTournamentCandidate(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  role: RoleId,
  purpose: string,
  reviewFeedback: string | null
): Promise<PatchTournamentCandidate> {
  const preparedWorkspace = await prepareSubagentWorkspace(store, config, job, workspace, role, { forceWorktree: true, cleanup: "always" });
  const candidateWorkspace = preparedWorkspace.workspace;
  let terminalStatus: "completed" | "failed" | "aborted" = "failed";
  await copyReproTestToCandidateWorkspace(workspace, candidateWorkspace, context);

  await emitEvent(store, config, candidateWorkspace, {
    jobId: job.id,
    role,
    type: "build.tournament.candidate.started",
    message: `${role} started independent candidate build`,
    payload: { role, purpose, workspacePath: candidateWorkspace.path, timeoutMs: config.workflow.build?.candidateTimeoutMs ?? null }
  });

  try {
    const candidateOptions = delegationOptions(store, engine, config, job, initialSteps, candidateWorkspace, context, `candidate-build:${purpose}`);
    const result = await runConfiguredRole(
      store,
      engine,
      config,
      job,
      initialSteps,
      candidateWorkspace,
      context,
      role,
      `candidate-build:${purpose}`,
      patchTournamentCandidateFocus(role, reviewFeedback),
      { ...candidateOptions, nonTerminalFailure: true, timeoutMs: config.workflow.build?.candidateTimeoutMs }
    );
    const diff = await collectWorkspacePatch(candidateWorkspace).catch(() => null);
    terminalStatus = "completed";
    const candidate: PatchTournamentCandidate = {
      role,
      summary: result.summary,
      workspacePath: candidateWorkspace.path,
      sessionFile: result.sessionFile ?? null,
      diffStat: diff?.stat ?? null,
      diff: diff?.diff ?? null,
      cleanup: preparedWorkspace.cleanup,
      terminalStatus
    };
    await emitEvent(store, config, candidateWorkspace, {
      jobId: job.id,
      role,
      type: "build.tournament.candidate.completed",
      message: `${role} completed independent candidate build`,
      payload: {
        role,
        purpose,
        summary: result.summary,
        sessionFile: result.sessionFile ?? null,
        workspacePath: candidateWorkspace.path,
        diffStat: candidate.diffStat,
        diff: candidate.diff?.slice(0, 60000) ?? null,
        nonEmptyPatch: Boolean(candidate.diff?.trim())
      }
    });
    return candidate;
  } catch (error) {
    if (error instanceof PipelineAbortedError) terminalStatus = "aborted";
    const diff = terminalStatus === "aborted" ? null : await collectWorkspacePatch(candidateWorkspace).catch(() => null);
    if (diff?.diff.trim()) {
      const message = error instanceof Error ? error.message : String(error);
      const summary = `${role} wrote a candidate patch, but the candidate run ended with a non-terminal failure before final summary: ${message}`;
      const candidate: PatchTournamentCandidate = {
        role,
        summary,
        workspacePath: candidateWorkspace.path,
        sessionFile: null,
        diffStat: diff.stat,
        diff: diff.diff,
        cleanup: preparedWorkspace.cleanup,
        terminalStatus
      };
      await emitEvent(store, config, candidateWorkspace, {
        jobId: job.id,
        role,
        type: "build.tournament.candidate.partial",
        message: `${role} produced a patch before the candidate run failed; preserving it for tournament selection`,
        payload: {
          role,
          purpose,
          errorMessage: message,
          workspacePath: candidateWorkspace.path,
          diffStat: candidate.diffStat,
          diff: candidate.diff?.slice(0, 60000) ?? null,
          nonEmptyPatch: true
        }
      });
      return candidate;
    }
    await preparedWorkspace.cleanup(terminalStatus).catch(() => undefined);
    throw error;
  }
}

async function copyReproTestToCandidateWorkspace(source: WorkspaceConfig, candidate: WorkspaceConfig, context: PipelineContext): Promise<void> {
  const reproPath = context.reproTest?.path;
  if (!reproPath) return;
  const sourcePath = join(source.path, reproPath);
  if (!existsSync(sourcePath)) return;
  const targetPath = join(candidate.path, reproPath);
  await mkdir(dirname(targetPath), { recursive: true });
  await copyFile(sourcePath, targetPath);
  await excludeReproPathFromGit(candidate.path, reproPath).catch(() => undefined);
}

async function runPatchTournamentJudge(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  purpose: string,
  reviewFeedback: string | null,
  primary: EngineRunResult,
  candidates: PatchTournamentCandidate[]
): Promise<void> {
  if (!candidates.length) return;
  try {
    const primaryDiff = await collectWorkspacePatch(workspace).catch(() => null);
    await emitPatchTournamentPatchesCaptured(store, config, job, workspace, purpose, primaryDiff, candidates);
    const validation = await runPatchTournamentValidation(store, config, job, workspace, context, purpose, primaryDiff, candidates);
    const judgeRole = config.workflow.build?.judgeRole ?? config.workflow.orchestrator;
    const decisive = decisiveTournamentWinner(validation, Boolean(primaryDiff?.diff?.trim()), candidates);
    if (decisive) {
      const applied = await applyDecisiveTournamentDecision(store, config, job, workspace, context, purpose, judgeRole, decisive, validation, primaryDiff, candidates);
      if (applied) return;
    }
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: judgeRole,
      type: "build.tournament.judge.started",
      message: `${judgeRole} started patch tournament judging`,
      payload: {
        purpose,
        judgeRole,
        primaryDiffStat: primaryDiff?.stat ?? null,
        validation: patchTournamentValidationStatusPayload(validation),
        candidates: candidates.map((candidate) => ({ role: candidate.role, diffStat: candidate.diffStat }))
      }
    });
    const protectedMode = isProtectedPatchTournament(config);
    const judgeFocus = patchTournamentJudgeFocus(primary, primaryDiff, candidates, reviewFeedback, validation, protectedMode);
    let result = await runConfiguredRole(
      store,
      engine,
      config,
      job,
      initialSteps,
      workspace,
      context,
      judgeRole,
      `patch-tournament-judge:${purpose}`,
      judgeFocus
    );
    let decision = parsePatchTournamentDecision(result.summary, candidates.map((candidate) => candidate.role));
    if (decision.kind === "unknown") {
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        role: judgeRole,
        type: "build.tournament.judge.unusable",
        message: `${judgeRole} did not return a parseable tournament decision; retrying once`,
        payload: { purpose, judgeRole, summary: result.summary.slice(0, 4000) }
      });
      result = await runConfiguredRole(
        store,
        engine,
        config,
        job,
        initialSteps,
        workspace,
        context,
        judgeRole,
        `patch-tournament-judge:${purpose}-retry`,
        patchTournamentJudgeRetryFocus(judgeFocus, result.summary, protectedMode)
      );
      decision = parsePatchTournamentDecision(result.summary, candidates.map((candidate) => candidate.role));
    }
    if (decision.kind === "unknown") {
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        role: judgeRole,
        type: "build.tournament.judge.defaulted",
        message: `${judgeRole} still did not return a parseable tournament decision; defaulting to primary`,
        payload: { purpose, judgeRole, summary: result.summary.slice(0, 4000) }
      });
      decision = { kind: "primary" };
    }
    if (protectedMode && (decision.kind === "hybrid" || decision.kind === "reject")) {
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        role: judgeRole,
        type: "build.tournament.judge.protected_defaulted",
        message: "Protected patch tournament defaulted a non-primary/non-candidate decision to primary",
        payload: { purpose, judgeRole, decision, summary: result.summary.slice(0, 4000) }
      });
      decision = { kind: "primary" };
    }
    const selected = decision.kind === "candidate"
      ? candidates.find((candidate) => candidate.role === decision.role) ?? null
      : null;
    let applied = false;
    let applyError: string | null = null;
    if (selected?.diff?.trim()) {
      try {
        await replaceWorkspacePatch(workspace, selected.diff);
        applied = true;
      } catch (error) {
        applyError = error instanceof Error ? error.message : String(error);
      }
    }
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: judgeRole,
      type: "build.tournament.judge.completed",
      message: `Patch tournament decision: ${formatPatchTournamentDecision(decision)}`,
      payload: {
        purpose,
        judgeRole,
        decision,
        selectedRole: selected?.role ?? null,
        applied,
        applyError,
        validation: patchTournamentValidationStatusPayload(validation),
        summary: result.summary
      }
    });
    await emitPatchTournamentSelectorArtifact(store, config, job, workspace, {
      purpose,
      judgeRole,
      decision,
      decisionSource: "judge",
      selectedRole: selected?.role ?? null,
      applied,
      applyError,
      primaryDiff,
      candidates,
      validation,
      summary: result.summary
    });
    context.history.push({
      role: judgeRole,
      purpose: `patch-tournament-judge:${purpose}`,
      summary: [
        result.summary,
        selected && applied ? `Runner applied selected candidate patch from ${selected.role}.` : "",
        selected && applyError ? `Runner could not apply selected candidate patch from ${selected.role}: ${applyError}` : ""
      ].filter(Boolean).join("\n")
    });
  } finally {
    await cleanupPatchTournamentCandidates(candidates, "completed");
  }
}

async function emitPatchTournamentSelectorArtifact(
  store: JobStore,
  config: AppConfig,
  job: Job,
  workspace: WorkspaceConfig,
  artifact: {
    purpose: string;
    judgeRole: RoleId;
    decision: PatchTournamentDecision;
    decisionSource: "deterministic_validation" | "judge";
    selectedRole: RoleId | null;
    applied: boolean;
    applyError: string | null;
    primaryDiff: { stat: string; diff: string } | null;
    candidates: PatchTournamentCandidate[];
    validation: PatchTournamentValidationReport;
    summary: string;
  }
): Promise<void> {
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: artifact.judgeRole,
    type: "build.tournament.selector.artifact",
    message: "Patch tournament selector artifact recorded",
    payload: {
      purpose: artifact.purpose,
      judgeRole: artifact.judgeRole,
      decision: artifact.decision,
      decisionSource: artifact.decisionSource,
      selectedRole: artifact.selectedRole,
      applied: artifact.applied,
      applyError: artifact.applyError,
      primary: patchTournamentSelectorPatchPayload("primary", artifact.primaryDiff?.stat ?? null, artifact.primaryDiff?.diff ?? null),
      candidates: artifact.candidates.map((candidate) => patchTournamentSelectorPatchPayload(candidate.role, candidate.diffStat, candidate.diff)),
      validation: patchTournamentValidationStatusPayload(artifact.validation),
      judgeSummary: artifact.summary.slice(0, 8000)
    }
  });
}

function patchTournamentSelectorPatchPayload(role: RoleId | "primary", diffStat: string | null, diff: string | null): Record<string, unknown> {
  return {
    role,
    changedFiles: patchChangedFiles(diff),
    patchBytes: diff?.length ?? 0,
    nonEmptyPatch: Boolean(diff?.trim()),
    diffStat: diffStat ?? null
  };
}

function patchChangedFiles(diff: string | null | undefined): string[] {
  if (!diff?.trim()) return [];
  const files = new Set<string>();
  for (const line of diff.split("\n")) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (!match) continue;
    const left = match[1];
    const right = match[2];
    files.add(right !== "/dev/null" ? right : left);
  }
  return [...files].sort();
}

async function emitPatchTournamentPatchesCaptured(
  store: JobStore,
  config: AppConfig,
  job: Job,
  workspace: WorkspaceConfig,
  purpose: string,
  primaryDiff: { stat: string; diff: string } | null,
  candidates: PatchTournamentCandidate[]
): Promise<void> {
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.build?.judgeRole ?? config.workflow.orchestrator,
    type: "build.tournament.patches.captured",
    message: "Patch tournament captured primary and candidate patches before selection",
    payload: {
      purpose,
      primary: {
        diffStat: primaryDiff?.stat ?? null,
        diff: patchTournamentArtifactDiff(config, primaryDiff?.diff ?? null)
      },
      candidates: candidates.map((candidate) => ({
        role: candidate.role,
        diffStat: candidate.diffStat,
        diff: patchTournamentArtifactDiff(config, candidate.diff)
      }))
    }
  });
}

function patchTournamentArtifactDiff(config: AppConfig, diff: string | null | undefined): string | null {
  if (!diff?.trim()) return null;
  return config.benchmark.enabled ? diff : diff.slice(0, 60000);
}

async function runPatchTournamentValidation(
  store: JobStore,
  config: AppConfig,
  job: Job,
  workspace: WorkspaceConfig,
  context: PipelineContext,
  purpose: string,
  primaryDiff: { stat: string; diff: string } | null,
  candidates: PatchTournamentCandidate[]
): Promise<PatchTournamentValidationReport> {
  const commands = patchTournamentValidationCommands(
    [primaryDiff?.diff ?? null, ...candidates.map((candidate) => candidate.diff)],
    context.reproTest?.command
  );
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.build?.judgeRole ?? config.workflow.orchestrator,
    type: "build.tournament.validation.started",
    message: commands.length
      ? `Patch tournament validation started with ${commands.length} command(s)`
      : "Patch tournament validation skipped; no cheap targeted commands detected",
    payload: { purpose, commands: commands.map(formatCommand) }
  });

  const [primary, ...candidateResults] = await Promise.all([
    runPatchTournamentValidationCommands(workspace.path, commands),
    ...candidates.map((candidate) => (
      candidate.diff?.trim()
        ? runPatchTournamentValidationCommands(candidate.workspacePath, commands)
        : Promise.resolve(commands.map((command) => skippedPatchTournamentValidationResult(command, "candidate produced no patch")))
    ))
  ]);
  const report: PatchTournamentValidationReport = {
    commands,
    primary,
    candidates: candidates.map((candidate, index) => ({
      role: candidate.role,
      results: candidateResults[index] ?? []
    }))
  };
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.build?.judgeRole ?? config.workflow.orchestrator,
    type: "build.tournament.validation.completed",
    message: "Patch tournament validation completed",
    payload: { purpose, validation: patchTournamentValidationStatusPayload(report) }
  });
  return report;
}

async function runPatchTournamentValidationCommands(workspacePath: string, commands: VerificationCommand[]): Promise<PatchTournamentValidationResult[]> {
  const results: PatchTournamentValidationResult[] = [];
  for (const command of commands) {
    try {
      const result = await runVerificationCommand(workspacePath, command);
      const payload = verificationOutputPayload(result);
      results.push({
        label: command.label,
        command: formatCommand(command),
        status: "passed",
        stdout: String(payload.stdout ?? ""),
        stderr: String(payload.stderr ?? ""),
        durationMs: result.durationMs
      });
    } catch (error) {
      if (error instanceof VerificationCommandError) {
        const payload = verificationFailurePayload(error);
        results.push({
          label: command.label,
          command: formatCommand(command),
          status: "failed",
          stdout: String(payload.stdout ?? ""),
          stderr: String(payload.stderr ?? ""),
          durationMs: error.durationMs
        });
      } else {
        results.push({
          label: command.label,
          command: formatCommand(command),
          status: "failed",
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
          durationMs: 0
        });
      }
    }
  }
  return results;
}

export function patchTournamentValidationCommands(diffs: Array<string | null | undefined>, reproCommand?: VerificationCommand | null): VerificationCommand[] {
  const commands = diffDerivedVerificationCommands(diffs);
  return reproCommand ? [reproCommand, ...commands] : commands;
}

function skippedPatchTournamentValidationResult(command: VerificationCommand, reason: string): PatchTournamentValidationResult {
  return {
    label: command.label,
    command: formatCommand(command),
    status: "skipped",
    stdout: "",
    stderr: "",
    durationMs: 0,
    skipReason: reason
  };
}

function patchTournamentValidationStatusPayload(report: PatchTournamentValidationReport): Record<string, unknown> {
  return {
    commands: report.commands.map(formatCommand),
    primary: summarizePatchTournamentValidationResults(report.primary),
    candidates: report.candidates.map((candidate) => ({
      role: candidate.role,
      results: summarizePatchTournamentValidationResults(candidate.results)
    }))
  };
}

function summarizePatchTournamentValidationResults(results: PatchTournamentValidationResult[]): Record<string, unknown>[] {
  return results.map((result) => ({
    label: result.label,
    command: result.command,
    status: result.status,
    durationMs: result.durationMs,
    skipReason: result.skipReason ?? null,
    stdout: result.stdout ? result.stdout.slice(-4000) : "",
    stderr: result.stderr ? result.stderr.slice(-4000) : ""
  }));
}

async function cleanupPatchTournamentCandidates(candidates: PatchTournamentCandidate[], status?: PipelineTerminalStatus): Promise<void> {
  await Promise.all(candidates.map((candidate) => (
    candidate.cleanup?.(status ?? candidate.terminalStatus ?? "completed").catch(() => undefined) ?? Promise.resolve()
  )));
}

async function runTandemBuildPartner(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  purpose: string,
  reviewFeedback: string | null
): Promise<EngineRunResult> {
  const tandemRole = config.workflow.build?.tandemRole;
  if (!tandemRole) throw new Error("missing tandem build role");
  const preparedWorkspace = await prepareSubagentWorkspace(store, config, job, workspace, tandemRole);
  const tandemWorkspace = preparedWorkspace.workspace;
  let terminalStatus: "completed" | "failed" | "aborted" = "failed";

  await emitEvent(store, config, tandemWorkspace, {
    jobId: job.id,
    role: tandemRole,
    type: "tandem_build.started",
    message: `${tandemRole} started parallel build pass`,
    payload: { tandemRole, purpose, workspacePath: tandemWorkspace.path }
  });

  try {
    const focus = [
      "Work as an independent tandem build partner in this isolated worktree.",
      "Implement useful changes or produce a concrete alternative if the main orchestrator may miss something.",
      "Keep changes focused, run targeted checks when practical, and summarize files changed, risks, and integration notes.",
      reviewFeedback ? `Review feedback to address:\n${reviewFeedback}` : ""
    ].filter(Boolean).join("\n\n");
    const result = await runConfiguredRole(
      store,
      engine,
      config,
      job,
      initialSteps,
      tandemWorkspace,
      context,
      tandemRole,
      `tandem-build:${purpose}`,
      focus,
      delegationOptions(store, engine, config, job, initialSteps, tandemWorkspace, context, `tandem-build:${purpose}`)
    );
    const diff = await collectWorkspaceDiff(tandemWorkspace).catch(() => null);
    const summary = [
      result.summary,
      `Tandem workspace: ${tandemWorkspace.path}`,
      diff?.stat ? `Tandem diff stat:\n${diff.stat}` : ""
    ].filter(Boolean).join("\n\n");
    terminalStatus = "completed";
    await emitEvent(store, config, tandemWorkspace, {
      jobId: job.id,
      role: tandemRole,
      type: "tandem_build.completed",
      message: `${tandemRole} completed parallel build pass`,
      payload: {
        tandemRole,
        purpose,
        summary,
        sessionFile: result.sessionFile ?? null,
        workspacePath: tandemWorkspace.path,
        diffStat: diff?.stat ?? null,
        diff: diff?.diff ?? null
      }
    });
    return { ...result, summary };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PipelineAbortedError) terminalStatus = "aborted";
    await emitEvent(store, config, tandemWorkspace, {
      jobId: job.id,
      role: tandemRole,
      type: "tandem_build.failed",
      message,
      payload: { tandemRole, purpose }
    });
    throw error;
  } finally {
    await preparedWorkspace.cleanup(terminalStatus).catch(() => undefined);
  }
}

async function runReviewStage(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  iteration: number
): Promise<{ status: "clean" | "needs_fix" | "unknown"; summary: string }> {
  type ReviewResult = { role: RoleId; status: "clean" | "needs_fix" | "unknown"; summary: string; scoutCoverage: ScoutCoverage };
  const primary = await runReviewerWithValidation(
    store,
    engine,
    config,
    job,
    initialSteps,
    workspace,
    context,
    config.workflow.reviewer,
    `review-${iteration}`,
    reviewFocus(job, false)
  );
  const reviews: ReviewResult[] = [primary];

  const partnerRole = config.workflow.review?.partner;
  const partnerMode = config.workflow.review?.partnerMode ?? "blocking";
  let partner: ReviewResult | null = null;
  if (partnerRole && partnerRole !== config.workflow.reviewer) {
    await assertJobNotAborted(store, job.id);
    partner = await runReviewerWithValidation(
      store,
      engine,
      config,
      job,
      initialSteps,
      workspace,
      context,
      partnerRole,
      `review-partner-${iteration}`,
      reviewFocus(job, true)
    );
    reviews.push(partner);
  }

  let combined = partnerMode === "advisory" && partner
    ? combineAdvisoryReviewResults(primary, partner)
    : combineReviewResults(reviews);
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.reviewer,
    type: "review.tandem.status",
    message: partnerMode === "advisory"
      ? "Advisory tandem review recorded"
      : combined.status === "clean" ? "Tandem reviewers are clean" : "Tandem reviewers require fixes",
    payload: { iteration, partnerMode, reviews: reviews.map((review) => ({ role: review.role, status: review.status, scoutCoverage: review.scoutCoverage })) }
  });

  if (partnerMode === "advisory" && partner && primary.status === "clean" && partner.status === "needs_fix") {
    const advisory = await runAdvisoryReviewDecisionPass(
      store,
      engine,
      config,
      job,
      initialSteps,
      workspace,
      context,
      iteration,
      primary,
      partner
    );
    combined = combineAdvisoryReviewResults(primary, partner, advisory);
  }

  const finalGate = config.workflow.review?.finalGate;
  const reviewGate = frontierGateDecision(config, context, "final_review", combined.summary);
  if (!reviewGate.shouldRun) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: finalGate,
      type: "review.gate.skipped",
      message: "Frontier final-review gate skipped for cheap default",
      payload: { mode: config.workflow.frontierGate ?? "off", reason: reviewGate.reason }
    });
    return combined;
  }

  if (!finalGate || combined.status !== "clean") return combined;

  const maxRetries = config.workflow.review?.finalGateMaxRetries ?? 0;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    await assertJobNotAborted(store, job.id);
    let gate: EngineRunResult;
    try {
      gate = await runConfiguredRole(
        store,
        engine,
        config,
        job,
        initialSteps,
        workspace,
        context,
        finalGate,
        `final-review-gate-${attempt}`,
        compressedFinalReviewArtifact(context, combined.summary),
        { nonTerminalFailure: true }
      );
    } catch (error) {
      if (error instanceof PipelineAbortedError || error instanceof BudgetExceededError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (attempt <= maxRetries) {
        await emitEvent(store, config, workspace, {
          jobId: job.id,
          role: finalGate,
          type: "review.gate.retrying",
          message: `Final review gate attempt ${attempt} failed; retrying`,
          payload: { attempt, finalGate, error: message, maxRetries }
        });
        continue;
      }
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        role: finalGate,
        type: "review.gate.unavailable",
        message: `Final review gate unavailable: ${message}`,
        payload: { attempt, finalGate, error: message }
      });
      return combined;
    }
    const gateStatus = parseGateStatus(gate.summary);
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role: finalGate,
      type: "review.gate.status",
      message: gateStatus === "needs_revision" ? "Final review gate requested fixes" : "Final review gate approved or gave advisory feedback",
      payload: { status: gateStatus, attempt, finalGate }
    });
    if (gateStatus !== "needs_revision") return combined;
    combined = {
      status: "needs_fix",
      summary: [combined.summary, `## ${finalGate} (final gate)\n${gate.summary}`].join("\n\n")
    };
    if (attempt > maxRetries) return combined;
  }

  return combined;
}

async function runAdvisoryReviewDecisionPass(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  iteration: number,
  primary: { role: RoleId; status: "clean" | "needs_fix" | "unknown"; summary: string },
  partner: { role: RoleId; status: "clean" | "needs_fix" | "unknown"; summary: string }
): Promise<{ decision: "accepted" | "partially_accepted" | "ignored" | "unknown"; summary: string }> {
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.orchestrator,
    type: "review.advisory.started",
    message: `${config.workflow.orchestrator} started advisory review decision`,
    payload: { iteration, primary: primary.role, partner: partner.role, partnerStatus: partner.status }
  });

  const result = await runConfiguredRole(
    store,
    engine,
    config,
    job,
    initialSteps,
    workspace,
    context,
    config.workflow.orchestrator,
    `review-advisory-${iteration}`,
    advisoryReviewDecisionFocus(primary, partner),
    delegationOptions(store, engine, config, job, initialSteps, workspace, context, `review-advisory-${iteration}`)
  );
  const decision = parseAdvisoryReviewDecision(result.summary);
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.orchestrator,
    type: "review.advisory.decision",
    message: `Advisory review decision: ${decision}`,
    payload: { iteration, primary: primary.role, partner: partner.role, partnerStatus: partner.status, decision }
  });
  return { decision, summary: result.summary };
}

async function runReviewerWithValidation(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  role: RoleId,
  purpose: string,
  focus: string
): Promise<{ role: RoleId; status: "clean" | "needs_fix" | "unknown"; summary: string; scoutCoverage: ScoutCoverage }> {
  const first = await runConfiguredRole(
    store,
    engine,
    config,
    job,
    initialSteps,
    workspace,
    context,
    role,
    purpose,
    focus,
    delegationOptions(store, engine, config, job, initialSteps, workspace, context, purpose)
  );
  const firstProblem = reviewOutputProblem(first.summary, role);
  if (!firstProblem) return { role, status: parseReviewStatus(first.summary), summary: first.summary, scoutCoverage: parseScoutCoverage(first.summary) };

  // The review is substantive but omitted the structured status marker. Don't re-run the (expensive)
  // review or guess with a brittle regex: treat it as needs_fix so it is never a silent pass, and let
  // the ORCHESTRATOR judge the actual findings. For an advisory tandem partner this routes straight
  // into the existing advisory-decision path (the owner reads the prose and accepts or ignores each
  // finding); for the primary it surfaces the concerns into the repair pass. An empty / generic
  // non-review carries nothing to judge, so it stays "unknown" (reviewer unavailable).
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role,
    type: "review.output.unusable",
    message: `${role} review lacked a status marker (${firstProblem}); routing findings to orchestrator judgment`,
    payload: { role, purpose, reason: firstProblem, summary: first.summary.slice(0, 1200) }
  });
  if (firstProblem === "missing_review_status") {
    return { role, status: "needs_fix", summary: first.summary, scoutCoverage: parseScoutCoverage(first.summary) };
  }
  return {
    role,
    status: "unknown",
    scoutCoverage: "unknown",
    summary: [
      `${role} produced no usable structured review (${firstProblem}).`,
      "Treat this reviewer as unavailable; do not claim tandem agreement from this output.",
      "Last output:",
      first.summary.slice(0, 2000)
    ].join("\n")
  };
}

async function runReviewScoutStage(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext
): Promise<void> {
  const delegations = reviewScoutDelegations(config);
  if (!delegations.length) return;
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "review.scout.started",
    message: "Cheap review scout started",
    payload: { agents: delegations.map((item) => item.agent), maxDelegationsPerPass: config.workflow.maxDelegationsPerPass }
  });
  const results = await runDelegationBatch(store, engine, config, job, initialSteps, workspace, context, delegations, "review-scout", "contract");
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "review.scout.completed",
    message: "Cheap review scout completed",
    payload: {
      results: results.map((result) => ({
        agent: result.delegation.agent,
        status: result.status,
        summary: result.status === "fulfilled" ? result.value.summary.slice(0, 4000) : undefined,
        error: result.status === "rejected" ? (result.reason instanceof Error ? result.reason.message : String(result.reason)) : undefined
      }))
    }
  });
}

/**
 * Reproduction-test-first stage. The dominant residual failure mode on hidden-test
 * benchmarks (and under-specified real issues) is a patch that passes every visible check
 * while solving the wrong interpretation of the issue. Writing one failing test from the
 * issue text BEFORE implementation converts that interpretation into a runner-observed
 * red/green signal, so the proven verification->repair loop targets the intended behavior.
 * The test lives at an untracked path and never enters the exported patch.
 */
async function runReproductionTestStage(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext
): Promise<void> {
  const repro = config.workflow.reproTest;
  if (!repro?.enabled) return;
  const role = repro.role ?? config.workflow.orchestrator;
  const reproPath = repro.path;
  const absolutePath = join(workspace.path, reproPath);
  // Guarantee the repro test never enters the exported patch even if the agent runs
  // `git add .`: a local git exclude keeps it untracked, so `git diff` skips it.
  await excludeReproPathFromGit(workspace.path, reproPath).catch(() => undefined);
  const command: VerificationCommand = {
    label: "repro",
    command: repro.runner.command,
    args: [...repro.runner.args, reproPath],
    timeoutMs: repro.timeoutMs
  };
  let lastProblem = "";
  for (let attempt = 1; attempt <= repro.maxAttempts; attempt += 1) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role,
      type: "repro.test.started",
      message: `${role} writing reproduction test (attempt ${attempt}/${repro.maxAttempts})`,
      payload: { attempt, path: reproPath }
    });
    await runConfiguredRole(
      store, engine, config, job, initialSteps, workspace, context,
      role,
      attempt === 1 ? "repro-test" : `repro-test-retry-${attempt - 1}`,
      reproTestFocus(repro, lastProblem)
    );
    if (!existsSync(absolutePath)) {
      lastProblem = `No file was created at ${reproPath}. Create exactly that file.`;
      await emitEvent(store, config, workspace, {
        jobId: job.id, role, type: "repro.test.missing",
        message: `Reproduction test file was not created at ${reproPath}`,
        payload: { attempt }
      });
      continue;
    }
    try {
      const result = await runVerificationCommand(workspace.path, command, workspace.verificationContainer);
      lastProblem = [
        "The reproduction test PASSED on the current unpatched code, so it does not reproduce the issue.",
        "Rewrite it so it fails now and passes only once the issue is fixed.",
        `Test output:\n${String(verificationOutputPayload(result).stdout ?? "").slice(-2000)}`
      ].join("\n");
      await emitEvent(store, config, workspace, {
        jobId: job.id, role, type: "repro.test.not_failing",
        message: "Reproduction test passed on unpatched code; it does not reproduce the issue",
        payload: { attempt }
      });
    } catch (error) {
      if (!(error instanceof VerificationCommandError)) throw error;
      if (isEnvironmentVerificationFailure(error) || !hasTestFailureEvidence(error)) {
        await rm(absolutePath, { force: true }).catch(() => undefined);
        await emitEvent(store, config, workspace, {
          jobId: job.id, role, type: "repro.test.environment_skipped",
          message: "Reproduction test did not observably run and fail in this environment; continuing without it",
          payload: { attempt, ...verificationFailurePayload(error) }
        });
        return;
      }
      context.reproTest = { path: reproPath, command };
      context.history.push({
        role,
        purpose: "repro-test",
        summary: `Validated failing reproduction test at ${reproPath}. Deterministic verification now requires it to pass; the implementation must satisfy the behavior it encodes. Do not delete, weaken, or git-add this file.`
      });
      await emitEvent(store, config, workspace, {
        jobId: job.id, role, type: "repro.test.validated",
        message: `Reproduction test fails on unpatched code as required (attempt ${attempt})`,
        payload: { attempt, path: reproPath, ...verificationFailurePayload(error) }
      });
      return;
    }
  }
  await rm(absolutePath, { force: true }).catch(() => undefined);
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role,
    type: "repro.test.discarded",
    message: `No failing reproduction test after ${repro.maxAttempts} attempt(s); continuing without one`,
    payload: { attempts: repro.maxAttempts }
  });
}

export async function excludeReproPathFromGit(workspacePath: string, reproPath: string): Promise<void> {
  const dir = reproPath.includes("/") ? reproPath.split("/")[0] : reproPath;
  if (!existsSync(join(workspacePath, ".git"))) return;
  // Resolve the real exclude file via git. In a worktree `.git` is a FILE (not a directory), so the
  // old hardcoded `<workspace>/.git/info/exclude` path silently failed there - and the gate's test
  // leaked into the exported patch (PRs from chat->build, which always use worktrees). `git
  // rev-parse --git-path info/exclude` returns the correct shared path for both plain repos and
  // worktrees.
  let excludeFile: string;
  try {
    const out = (await git(["rev-parse", "--git-path", "info/exclude"], workspacePath)).stdout.trim();
    if (!out) return;
    excludeFile = isAbsolute(out) ? out : join(workspacePath, out);
  } catch {
    return;
  }
  const current = existsSync(excludeFile) ? await readFile(excludeFile, "utf8") : "";
  if (current.split("\n").includes(`/${dir}/`)) return;
  await mkdir(dirname(excludeFile), { recursive: true });
  await writeFile(excludeFile, `${current}${current.endsWith("\n") || !current ? "" : "\n"}/${dir}/\n`);
}

function reproTestFocus(repro: NonNullable<AppConfig["workflow"]["reproTest"]>, lastProblem: string): string {
  return [
    `Write ONE reproduction test file at exactly ${repro.path} (create the directory if needed).`,
    `It will be executed as: ${[repro.runner.command, ...repro.runner.args, repro.path].join(" ")} - write the test so that exact invocation runs it and reports failures.`,
    "The test must encode the intended behavior described in the issue: it must FAIL on the current unpatched code and PASS once the issue is correctly fixed.",
    "Derive the intended behavior from the issue text. Cover paired/inverse API surfaces when relevant (read/write, parse/serialize, encode/decode, round-trip), not only the literal example in the issue.",
    "Keep it self-contained and fast: no network, no new dependencies, minimal fixtures.",
    "Do not modify any other file in this stage. Do not git add or commit anything.",
    "You may run the test yourself to confirm it fails before finishing.",
    lastProblem ? `Previous attempt problem:\n${lastProblem}` : ""
  ].filter(Boolean).join("\n");
}

/**
 * Spec-derived acceptance-test stage. Runs AFTER the build (so the test author uses the real
 * built API) but derives the asserted behaviors from the TASK, not from the build's own tests.
 * This closes the failure mode where a build passes every visible check while implementing only
 * a subset of the canonical behavior the task implies (e.g. SUM(1,2) works but the SUM(A1:A3)
 * range idiom is unimplemented and untested), so review converges "clean" on a green-but-
 * incomplete signal. The acceptance file lives at an untracked path - it never enters the
 * exported patch and the build cannot weaken or git-add it - and is joined into deterministic
 * verification, so the proven verification->repair loop targets real spec compliance. If the
 * generated suite does not observably run (wrong API, env, syntax) it is discarded rather than
 * gating on a miscalibrated test.
 */
interface AcceptanceProfile {
  language: string;   // human label for the generation prompt, e.g. "Python"
  framework: string;  // e.g. "vitest", "pytest"
  runner: { command: string; args: string[] };
  path: string;       // workspace-relative test file path (sample suffix inserted for ensembles)
}

// Pick the acceptance-test runner/path/language from the built repo's actual stack, mirroring the
// language detection the deterministic verification already does - so the gate fires on whatever
// the build IS (vitest for JS/TS, pytest for Python, ...) instead of assuming one language. The
// configured runner/path is only the fallback for stacks we don't recognise.
export function detectAcceptanceProfile(workspacePath: string, acceptance: NonNullable<AppConfig["workflow"]["acceptanceTest"]>): AcceptanceProfile {
  // JS/TS: package.json is the reliable signal; prefer the repo's own framework.
  const pkgPath = join(workspacePath, "package.json");
  if (existsSync(pkgPath)) {
    let framework = "vitest";
    let runner = { command: "npx", args: ["vitest", "run"] };
    let path = "ai-dev-team-acceptance/acceptance.test.ts";
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      const testScript = pkg.scripts?.test ?? "";
      if (!deps.vitest && !deps.jest && (/node:test/.test(testScript) || /\bnode\b[^&|]*--test/.test(testScript))) {
        // Node's built-in runner (`node --test`): no framework dependency, tests are plain .mjs/.js
        // importing from `node:test`. Bolting vitest onto such a repo would pollute package.json with
        // a dep it doesn't use; match what the repo actually runs instead.
        framework = "node:test";
        runner = { command: "node", args: ["--test"] };
        path = "ai-dev-team-acceptance/acceptance.test.mjs";
      } else if (deps.jest && !deps.vitest) {
        framework = "jest"; runner = { command: "npx", args: ["jest"] };
      }
    } catch { /* unparsable package.json -> default vitest */ }
    return { language: "TypeScript/JavaScript", framework, runner, path };
  }
  // Python: a manifest, or any source .py near the root.
  const pyManifest = ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg"].some((f) => existsSync(join(workspacePath, f)));
  if (pyManifest || hasSourceWithExt(workspacePath, ".py")) {
    return { language: "Python", framework: "pytest", runner: { command: "python", args: ["-m", "pytest", "-q"] }, path: "ai_dev_team_acceptance/test_acceptance.py" };
  }
  // Fallback: whatever the operator configured (defaults to vitest).
  return { language: "the project's language", framework: "the configured test runner", runner: acceptance.runner, path: acceptance.path };
}

function hasSourceWithExt(workspacePath: string, ext: string): boolean {
  for (const dir of [workspacePath, join(workspacePath, "src")]) {
    try { if (readdirSync(dir).some((file) => file.endsWith(ext))) return true; } catch { /* missing dir */ }
  }
  return false;
}

async function runAcceptanceTestStage(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext
): Promise<void> {
  const acceptance = config.workflow.acceptanceTest;
  if (!acceptance?.enabled) return;
  const role = acceptance.role ?? config.workflow.orchestrator;
  const samples = Math.max(1, Math.min(acceptance.samples ?? 1, 4));
  const lenses = acceptanceLenses(samples);
  // Detect the runner/path/language from the built repo's stack (vitest for JS, pytest for Python,
  // ...) instead of assuming one language.
  const profile = detectAcceptanceProfile(workspace.path, acceptance);
  // One git-exclude of the containing directory keeps every sample out of the exported patch.
  await excludeReproPathFromGit(workspace.path, profile.path).catch(() => undefined);

  // Generate each sample independently and keep only the ones that observably run, so a single
  // miscalibrated draw can neither gate on its own nor suppress the rest. The union of the
  // survivors gates verification - comprehensive even when any one draw is narrow.
  const gating: string[] = [];
  let anyGap = false;
  for (let s = 0; s < samples; s += 1) {
    const samplePath = samples === 1 ? profile.path : ensembleSamplePath(profile.path, s + 1);
    const outcome = await generateAcceptanceSample(
      store, engine, config, job, initialSteps, workspace, context, role, acceptance, profile, samplePath, lenses[s], samples, s + 1
    );
    if (outcome === "gaps") { gating.push(samplePath); anyGap = true; }
    else if (outcome === "passing") gating.push(samplePath);
  }

  if (!gating.length) return; // nothing observably ran; per-sample skip events already emitted

  const command: VerificationCommand = {
    label: "acceptance",
    command: profile.runner.command,
    args: [...profile.runner.args, ...gating],
    timeoutMs: acceptance.timeoutMs
  };
  context.acceptanceTest = { path: gating.join(","), command };
  context.history.push({
    role,
    purpose: "acceptance-test",
    summary: anyGap
      ? `Independent spec-derived acceptance tests (${gating.length} suite(s): ${gating.join(", ")}) now gate deterministic verification and currently FAIL: the build is missing canonical behavior the task requires. Make them pass. Do not delete, weaken, or git-add these files.`
      : `Independent spec-derived acceptance tests (${gating.length} suite(s)) pass and now guard deterministic verification. Keep them passing; do not delete, weaken, or git-add these files.`
  });
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role,
    type: anyGap ? "acceptance.test.gaps_found" : "acceptance.test.passing",
    message: anyGap
      ? `Acceptance ensemble reveals spec gaps (${gating.length}/${samples} suite(s)); joined into verification`
      : `Acceptance ensemble passes (${gating.length}/${samples} suite(s)); joined into verification as a guard`,
    payload: { suites: gating, samples }
  });
}

function acceptanceLenses(samples: number): string[] {
  if (samples <= 1) return [""];
  // Diverse facets so independent draws cover different ground; their union is comprehensive even
  // when any single draw is narrow. Domain-agnostic on purpose.
  const facets = [
    "the core/primary operations and their main happy-path behavior across the full input domain",
    "every named function, operation, or command and its CANONICAL input forms - the broad idioms (ranges, lists, batches, variadic args, wildcards, nested/compound inputs) a real user expects, not just the narrowest form",
    "edge cases and error handling: empty / zero / negative / boundary / malformed inputs, and correct recomputation or state updates after later changes",
    "composition between features (one capability feeding another) plus less-common but standard options and formats"
  ];
  return Array.from({ length: samples }, (_, i) => facets[i % facets.length]);
}

// Insert an underscore suffix before the first dot: foo/bar.test.ts -> foo/bar_2.test.ts, and
// test_x.py -> test_x_2.py. Underscore (not dot) keeps Python module names valid for pytest.
function ensembleSamplePath(basePath: string, index: number): string {
  const slash = basePath.lastIndexOf("/");
  const dir = slash >= 0 ? basePath.slice(0, slash + 1) : "";
  const name = slash >= 0 ? basePath.slice(slash + 1) : basePath;
  const dot = name.indexOf(".");
  return dot < 0 ? `${dir}${name}_${index}` : `${dir}${name.slice(0, dot)}_${index}${name.slice(dot)}`;
}

// One independent acceptance sample: generate (retrying until it observably runs), then classify
// "gaps" (ran, real failures -> build missing canonical behavior), "passing" (ran clean), or
// "skipped" (never observably ran -> excluded from the gate so it can't false-red).
async function generateAcceptanceSample(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  role: RoleId,
  acceptance: NonNullable<AppConfig["workflow"]["acceptanceTest"]>,
  profile: AcceptanceProfile,
  samplePath: string,
  lens: string,
  samples: number,
  sampleIndex: number
): Promise<"gaps" | "passing" | "skipped"> {
  const absolutePath = join(workspace.path, samplePath);
  const suffix = samples > 1 ? `-${sampleIndex}` : "";
  const command: VerificationCommand = {
    label: samples > 1 ? `acceptance-${sampleIndex}` : "acceptance",
    command: profile.runner.command,
    args: [...profile.runner.args, samplePath],
    timeoutMs: acceptance.timeoutMs
  };
  let lastProblem = "";
  for (let attempt = 1; attempt <= acceptance.maxAttempts; attempt += 1) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role,
      type: "acceptance.test.started",
      message: `${role} writing spec-derived acceptance tests${samples > 1 ? ` (sample ${sampleIndex}/${samples})` : ""} (attempt ${attempt}/${acceptance.maxAttempts})`,
      payload: { attempt, path: samplePath, sample: sampleIndex, samples }
    });
    await runConfiguredRole(
      store, engine, config, job, initialSteps, workspace, context,
      role,
      attempt === 1 ? `acceptance-test${suffix}` : `acceptance-test${suffix}-retry-${attempt - 1}`,
      acceptanceTestFocus(acceptance, lastProblem, context.acceptancePlan, { path: samplePath, lens, profile })
    );
    if (!existsSync(absolutePath)) {
      lastProblem = `No file was created at ${samplePath}. Create exactly that file.`;
      await emitEvent(store, config, workspace, {
        jobId: job.id, role, type: "acceptance.test.missing",
        message: `Acceptance test file was not created at ${samplePath}`,
        payload: { attempt, sample: sampleIndex }
      });
      continue;
    }
    try {
      await runVerificationCommand(workspace.path, command, workspace.verificationContainer);
    } catch (error) {
      if (!(error instanceof VerificationCommandError)) throw error;
      if (isEnvironmentVerificationFailure(error) || !hasTestFailureEvidence(error)) {
        // Did not observably run (wrong API, missing dep, syntax). Don't gate on a miscalibrated
        // suite - retry for a runnable one, then exclude it.
        lastProblem = [
          "The acceptance tests did not observably run and report results. They likely reference an API",
          "that does not exist or have a setup error. Read the built source for the real exported names",
          "and signatures, and write tests that actually execute under the given runner.",
          `Output:\n${String(verificationOutputPayload(error).stdout ?? "").slice(-2000)}`
        ].join("\n");
        await emitEvent(store, config, workspace, {
          jobId: job.id, role, type: "acceptance.test.environment_skipped",
          message: `Acceptance tests${samples > 1 ? ` (sample ${sampleIndex})` : ""} did not observably run${attempt < acceptance.maxAttempts ? "; retrying for a runnable suite" : "; excluded"}`,
          payload: { attempt, sample: sampleIndex, ...verificationFailurePayload(error) }
        });
        await rm(absolutePath, { force: true }).catch(() => undefined);
        if (attempt < acceptance.maxAttempts) continue;
        return "skipped";
      }
      return "gaps";
    }
    return "passing";
  }
  return "skipped";
}

export function acceptanceTestFocus(acceptance: NonNullable<AppConfig["workflow"]["acceptanceTest"]>, lastProblem: string, acceptancePlan?: string | null, opts?: { path?: string; lens?: string; profile?: AcceptanceProfile }): string {
  const plan = acceptancePlan?.trim();
  const runner = opts?.profile?.runner ?? acceptance.runner;
  const path = opts?.path ?? opts?.profile?.path ?? acceptance.path;
  const language = opts?.profile?.language ?? "the project's language";
  const framework = opts?.profile?.framework ?? "the configured test runner";
  const lens = opts?.lens?.trim();
  return [
    `Write ONE acceptance-test file at exactly ${path}, as a ${framework} test in ${language} (create the directory if needed). Match the build's language and test framework - do not switch languages.`,
    `It will be executed as: ${[runner.command, ...runner.args, path].join(" ")} - write the tests so that exact invocation runs them and reports failures.`,
    // Separate the two concerns that get conflated: the API SURFACE comes from the code (so tests
    // run), but the EXPECTED BEHAVIOR must come from the spec (so tests assert what SHOULD happen,
    // not whatever narrow slice the build happens to implement and pass). This is general - it is
    // what stops "the build does X narrowly, so the test checks X narrowly, so it passes".
    "Read the built source ONLY to learn the API SURFACE - exported names, constructors, method names and signatures - so your tests call the real thing and actually run. Never invent names.",
    "Do NOT take the expected BEHAVIOR from the build or from its existing tests. Decide which inputs to feed and which outputs to expect from the TASK and its acceptance criteria, then assert the FULL canonical behavior a real user expects, so any capability the build left narrow or unimplemented FAILS. When the standard idiom for a capability is broader than what the build's own tests exercise, test the broad idiom anyway. This is a general rule, e.g.: an aggregate that works on an explicit list but not the contiguous-range form; a date parser that round-trips one format but not ISO-8601; a router that matches a static path but not :param / wildcard segments; a serializer that handles ASCII but not unicode/escaping; a paginator that returns page 1 but not the last or empty page. Use well-known, hand-checkable expected values so a failure means a real gap, not a wrong expectation.",
    plan
      // Anchored mode: cover EVERY criterion the planner enumerated, so coverage is comprehensive
      // and consistent rather than improvised - the variance-killer.
      ? [
          "Cover EVERY distinct behavior, function, operator, idiom, and edge/error case named in the",
          "planner's Acceptance, Risk, and Test Plan below - at least one test each, do not stop after",
          "the first feature. If the plan names a capability the build does not yet support, still write",
          "the test (it must fail so the gap is caught).",
          "",
          "=== ACCEPTANCE, RISK, AND TEST PLAN ===",
          plan,
          "=== END PLAN ==="
        ].join("\n")
      // Fallback (no planning): enumerate the canonical scope from the task itself.
      : "No frozen plan is available, so enumerate the canonical scope yourself from the TASK: list every standard behavior, function, idiom, and edge/error condition a competent implementation must support, then write at least one test for each - not only the one example shown.",
    // Ensemble diversity: each independent sample emphasizes a different facet so the union is
    // comprehensive even when any single draw is narrow.
    lens ? `For THIS suite specifically, emphasize ${lens} - while still covering the rest of the scope above.` : "",
    "Keep them self-contained and fast: no network, no new dependencies, minimal fixtures.",
    "Do not modify any other file in this stage. Do not git add or commit anything.",
    lastProblem ? `Previous attempt problem:\n${lastProblem}` : ""
  ].filter(Boolean).join("\n");
}

async function runImplementationScoutStage(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext
): Promise<void> {
  const delegations = implementationScoutDelegations(config);
  if (!delegations.length) return;
  const scoutHistoryStart = context.history.length;
  const scoutDelegationStart = context.delegations.length;
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "implementation.scout.started",
    message: "Pre-implementation scout started",
    payload: {
      agents: delegations.map((item) => item.agent),
      maxAgents: config.workflow.scout?.maxAgents ?? 0,
      synthesisRole: config.workflow.scout?.synthesisRole ?? null
    }
  });
  const results = await runDelegationBatch(store, engine, config, job, initialSteps, workspace, context, delegations, "implementation-scout", "contract", {
    forceWorktree: true
  });
  const rawScoutDelegations = context.delegations.slice(scoutDelegationStart);
  const synthesis = await synthesizeImplementationScoutEvidence(store, engine, config, job, initialSteps, workspace, context, rawScoutDelegations);
  if (synthesis) {
    const synthesizedHistory = context.history.slice(scoutHistoryStart).filter((item) => item.purpose === "implementation-scout-synthesis");
    context.history.splice(scoutHistoryStart, context.history.length - scoutHistoryStart, ...synthesizedHistory);
    context.delegations.splice(scoutDelegationStart, context.delegations.length - scoutDelegationStart, {
      agent: synthesis.role,
      task: "Synthesize pre-implementation scout evidence for the primary implementer.",
      reason: "Condensed parallel scout findings before the build pass.",
      summary: synthesis.summary
    });
  }
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "implementation.scout.completed",
    message: "Pre-implementation scout completed",
    payload: {
      synthesis: synthesis ? {
        role: synthesis.role,
        summary: synthesis.summary.slice(0, 4000),
        artifact: synthesis.artifact,
        artifactValid: synthesis.artifactValid
      } : null,
      results: results.map((result) => ({
        agent: result.delegation.agent,
        status: result.status,
        summary: result.status === "fulfilled" ? result.value.summary.slice(0, 4000) : undefined,
        error: result.status === "rejected" ? (result.reason instanceof Error ? result.reason.message : String(result.reason)) : undefined
      }))
    }
  });
}

async function synthesizeImplementationScoutEvidence(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  records: { agent: RoleId; task: string; summary: string; reason?: string }[]
): Promise<{ role: RoleId; summary: string; artifact: ScoutSynthesisArtifact | null; artifactValid: boolean } | null> {
  const scout = config.workflow.scout;
  const role = scout?.synthesisRole;
  if (!role || records.length <= 1) return null;
  try {
    const result = await runConfiguredRole(
      store,
      engine,
      config,
      job,
      initialSteps,
      workspace,
      context,
      role,
      "implementation-scout-synthesis",
      implementationScoutSynthesisFocus(records),
      { nonTerminalFailure: true }
    );
    const rawSummary = result.summary.trim() || "SCOUT_SYNTHESIS: no scout synthesis produced.";
    const artifact = parseScoutSynthesisArtifact(rawSummary);
    const normalized = truncateText(
      artifact ? renderScoutSynthesisArtifactForBuilder(artifact, rawSummary) : normalizeScoutSynthesisText(rawSummary),
      scout.synthesisMaxChars
    );
    const historyItem = [...context.history].reverse().find((item) => item.role === role && item.purpose === "implementation-scout-synthesis");
    if (historyItem) historyItem.summary = normalized;
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role,
      type: "implementation.scout.synthesis.completed",
      message: "Pre-implementation scout synthesis completed",
      payload: {
        role,
        sourceAgents: records.map((record) => record.agent),
        summary: normalized,
        artifact,
        artifactValid: Boolean(artifact),
        artifactBytes: artifact ? JSON.stringify(artifact).length : 0,
        synthesisBytes: normalized.length
      }
    });
    return { role, summary: normalized, artifact, artifactValid: Boolean(artifact) };
  } catch (error) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      role,
      type: "implementation.scout.synthesis.failed",
      message: error instanceof Error ? error.message : String(error),
      payload: { role, sourceAgents: records.map((record) => record.agent) }
    }).catch(() => undefined);
    return null;
  }
}

type DelegationRunOutcome =
  | { delegation: DelegationRequest; status: "fulfilled"; value: EngineRunResult }
  | { delegation: DelegationRequest; status: "rejected"; reason: unknown };

async function runDelegationBatch(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  delegations: DelegationRequest[],
  purpose: string,
  source: "tool" | "contract",
  options: { forceWorktree?: boolean } = {}
): Promise<DelegationRunOutcome[]> {
  const runnable: DelegationRequest[] = [];
  const outcomes: DelegationRunOutcome[] = [];
  let localDelegateUsed = false;

  for (const delegation of delegations) {
    const skipReason = delegationSkipReason(config, delegation, localDelegateUsed);
    if (skipReason) {
      const value = await skipDelegationRequest(store, config, job, workspace, context, delegation, purpose, source, skipReason);
      outcomes.push({ delegation, status: "fulfilled", value });
      continue;
    }
    if (isLocalDelegateRole(config, delegation.agent)) localDelegateUsed = true;
    runnable.push(delegation);
  }

  const settled = await Promise.allSettled(
    runnable.map((delegation) => runDelegationRequest(store, engine, config, job, initialSteps, workspace, context, delegation, purpose, source, options))
  );
  outcomes.push(...settled.map((result, index) => {
    const delegation = runnable[index] as DelegationRequest;
    return result.status === "fulfilled"
      ? { delegation, status: "fulfilled" as const, value: result.value }
      : { delegation, status: "rejected" as const, reason: result.reason };
  }));
  return outcomes;
}

async function skipDelegationRequest(
  store: JobStore,
  config: AppConfig,
  job: Job,
  workspace: WorkspaceConfig,
  context: PipelineContext,
  delegation: DelegationRequest,
  purpose: string,
  source: "tool" | "contract",
  reason: string
): Promise<EngineRunResult> {
  const summary = `Delegate ${delegation.agent} skipped: ${reason}`;
  context.delegations.push({ ...delegation, summary });
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: delegation.agent,
    type: "delegation.skipped",
    message: summary,
    payload: {
      agent: delegation.agent,
      task: delegation.task,
      reason,
      source,
      purpose
    }
  });
  return { summary };
}

function delegationSkipReason(config: AppConfig, delegation: DelegationRequest, localDelegateUsed: boolean): string | null {
  if (!config.workflow.delegateAgents.includes(delegation.agent)) {
    return `${delegation.agent} is not configured as an allowed delegate for this workflow.`;
  }
  const roleConfig = config.roles[delegation.agent];
  if (!roleConfig) return `${delegation.agent} has no role configuration.`;
  if (!isLocalRoleConfig(roleConfig)) return null;
  const blockReason = localDelegateTaskBlockReason(delegation.task);
  if (blockReason) return blockReason;
  if (localDelegateUsed) {
    return "local AI is configured as a single-slot worker, so only one local delegate may run in the same orchestrator pass. Bundle local discovery into one task and use hosted cheap workers for true parallelism.";
  }
  return null;
}

function isLocalDelegateRole(config: AppConfig, role: RoleId): boolean {
  const roleConfig = config.roles[role];
  return Boolean(roleConfig && isLocalRoleConfig(roleConfig));
}

function isLocalRoleConfig(role: RoleConfig): boolean {
  const haystack = `${role.id} ${role.provider} ${role.model} ${role.baseUrl ?? ""}`.toLowerCase();
  return role.provider === "local" || haystack.includes("local-ai") || haystack.includes("localhost") || haystack.includes("127.0.0.1");
}

function localDelegateTaskBlockReason(task: string): string | null {
  const normalized = task.toLowerCase();
  if (/\b(playwright|cypress|puppeteer)\b/.test(normalized)) {
    return "local delegates must not own browser/e2e verification. Let the runner, tester, or Pro orchestrator run Playwright/Cypress/Puppeteer after integration.";
  }
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|test|typecheck|check|lint|e2e)\b/.test(normalized)) {
    return "local delegates must not own build/test/typecheck/lint verification. They may inspect commands or logs; runner-observed verification happens after integration.";
  }
  if (/\b(?:pytest|cargo\s+test|go\s+test|gradle\s+test|mvn\s+test)\b/.test(normalized)) {
    return "local delegates must not own test-suite execution. They may inspect tests or logs; runner-observed verification happens after integration.";
  }
  if (/\b(?:run|execute|perform)\b[\s\S]{0,80}\b(?:full\s+)?(?:build|test suite|tests?|typecheck|lint|e2e|verification)\b/.test(normalized)) {
    return "local delegates must not own final or broad verification. Ask them for bounded discovery, summaries, or mechanical edits instead.";
  }
  if (/\b(?:final|full)\s+(?:verification|build|test|tests|e2e)\b/.test(normalized)) {
    return "local delegates must not own final or broad verification. Runner-observed verification is the source of truth.";
  }
  return null;
}

async function synthesizeReviewReport(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  review: { status: "clean" | "needs_fix" | "unknown"; summary: string }
): Promise<{ status: "clean" | "needs_fix" | "unknown"; summary: string }> {
  const roleConfig = config.roles[config.workflow.orchestrator];
  if (!roleConfig) return review;
  const result = await runConfiguredRole(
    store,
    engine,
    config,
    job,
    initialSteps,
    workspace,
    context,
    config.workflow.orchestrator,
    "review-synthesis",
    reviewSynthesisFocus(review)
  );
  const status = parseReviewStatus(result.summary);
  const finalStatus = status === "unknown" ? review.status : status;
  const summary = result.summary.trim() || review.summary;
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    role: config.workflow.orchestrator,
    type: "review.synthesis.completed",
    message: `Review synthesis completed (${finalStatus})`,
    payload: { status: finalStatus, summary, sourceStatus: review.status }
  });
  return { status: finalStatus, summary };
}

async function runDelegationRequest(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  delegation: DelegationRequest,
  purpose: string,
  source: "tool" | "contract",
  options: { forceWorktree?: boolean } = {}
): Promise<EngineRunResult> {
  const roleConfig = config.roles[delegation.agent];
  if (!roleConfig) throw new Error(`missing delegate role config for ${delegation.agent}`);
  const preparedWorkspace = await prepareSubagentWorkspace(store, config, job, workspace, delegation.agent, options);
  const delegateWorkspace = preparedWorkspace.workspace;
  let terminalStatus: "completed" | "failed" | "aborted" = "failed";

  await emitEvent(store, config, delegateWorkspace, {
    jobId: job.id,
    role: delegation.agent,
    type: "subagent.started",
    message: delegation.task,
    payload: {
      agent: delegation.agent,
      task: delegation.task,
      reason: delegation.reason ?? null,
      source,
      provider: roleConfig.provider,
      model: roleConfig.model,
      purpose,
      workspacePath: delegateWorkspace.path
    }
  });

  try {
    const result = await runConfiguredRole(store, engine, config, job, initialSteps, delegateWorkspace, context, delegation.agent, `delegate:${purpose}`, delegation.task, {
      nonTerminalFailure: roleConfig.kind === "worker"
    });
    const diff = await collectWorkspaceDiff(delegateWorkspace).catch(() => null);
    const summary = [
      result.summary,
      `Subagent workspace: ${delegateWorkspace.path}`,
      diff?.stat ? `Subagent diff stat:\n${diff.stat}` : ""
    ].filter(Boolean).join("\n\n");
    terminalStatus = "completed";
    context.metrics.delegateCount += 1;
    context.delegations.push({ ...delegation, summary });
    await emitEvent(store, config, delegateWorkspace, {
      jobId: job.id,
      role: delegation.agent,
      type: "subagent.completed",
      message: `${delegation.agent} completed`,
      payload: {
        agent: delegation.agent,
        task: delegation.task,
        source,
        summary,
        sessionFile: result.sessionFile ?? null,
        workspacePath: delegateWorkspace.path,
        diffStat: diff?.stat ?? null,
        diff: diff?.diff ?? null
      }
    });
    return { ...result, summary };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PipelineAbortedError) terminalStatus = "aborted";
    await emitEvent(store, config, delegateWorkspace, {
      jobId: job.id,
      role: delegation.agent,
      type: "subagent.failed",
      message,
      payload: {
        agent: delegation.agent,
        task: delegation.task,
        source
      }
    });
    if (terminalStatus !== "aborted" && roleConfig.kind === "worker") {
      const summary = `Delegate ${delegation.agent} failed but the orchestrator session continued.\nReason: ${message}`;
      context.delegations.push({ ...delegation, summary });
      return { summary };
    }
    throw error;
  } finally {
    await preparedWorkspace.cleanup(terminalStatus).catch(() => undefined);
  }
}

interface RunRoleOptions {
  delegateAgents?: DelegateAgentInfo[];
  runDelegation?: (request: DelegationRequest) => Promise<EngineRunResult>;
  nonTerminalFailure?: boolean;
  timeoutMs?: number;
}

function delegationOptions(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  purpose: string
): RunRoleOptions {
  if (!config.workflow.delegateAgents.length || config.workflow.maxDelegationsPerPass <= 0) return {};
  let used = 0;
  let localDelegateUsed = false;
  return {
    delegateAgents: delegateAgentInfo(config),
    runDelegation: async (request) => {
      if (used >= config.workflow.maxDelegationsPerPass) {
        return skipDelegationRequest(
          store,
          config,
          job,
          workspace,
          context,
          request,
          purpose,
          "tool",
          `maxDelegationsPerPass=${config.workflow.maxDelegationsPerPass} was already reached for this step.`
        );
      }
      used += 1;
      const skipReason = delegationSkipReason(config, request, localDelegateUsed);
      if (skipReason) {
        return skipDelegationRequest(store, config, job, workspace, context, request, purpose, "tool", skipReason);
      }
      if (isLocalDelegateRole(config, request.agent)) localDelegateUsed = true;
      return runDelegationRequest(store, engine, config, job, initialSteps, workspace, context, request, purpose, "tool");
    }
  };
}

async function runConfiguredRole(
  store: JobStore,
  engine: CodingEngine,
  config: AppConfig,
  job: Job,
  initialSteps: JobStep[],
  workspace: WorkspaceConfig,
  context: PipelineContext,
  role: RoleId,
  purpose: string,
  focus: string | null = null,
  options: RunRoleOptions = {}
): Promise<EngineRunResult> {
  await assertJobNotAborted(store, job.id);
  assertBudgetWithinHardCap(config, context.metrics);
  const baseRoleConfig = config.roles[role];
  if (!baseRoleConfig) throw new Error(`missing role config for ${role}`);
  const roleConfig = routeRoleConfig(config, role, baseRoleConfig, context, purpose, focus);
  const step = await nextStepForRole(store, job.id, initialSteps, role);

  const started = await store.transitionJobStatus(job.id, ["queued", "running"], "running", { currentStep: role, errorMessage: null });
  if (!started) {
    const current = await store.getJob(job.id);
    if (current?.job.status === "aborted") throw new PipelineAbortedError();
    throw new Error(`Cannot start ${role} while job is ${current?.job.status ?? "missing"}`);
  }
  await store.updateStepStatus(step.id, "running", {
    modelProvider: roleConfig.provider,
    modelName: roleConfig.model
  });
  const prompt = buildRolePrompt(role, roleConfig, context, config, purpose, focus);
  if (roleConfig.provider !== baseRoleConfig.provider || roleConfig.model !== baseRoleConfig.model) {
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      stepId: step.id,
      role,
      type: "model.routed",
      message: `${role} routed to ${roleConfig.provider}/${roleConfig.model}`,
      payload: {
        from: { provider: baseRoleConfig.provider, model: baseRoleConfig.model },
        to: { provider: roleConfig.provider, model: roleConfig.model },
        purpose
      }
    });
  }

  await emitEvent(store, config, workspace, {
    jobId: job.id,
    stepId: step.id,
    role,
    type: "step.start",
    message: `${role} started`,
    payload: { provider: roleConfig.provider, model: roleConfig.model, purpose }
  });

  try {
    const result = await runEngineForStep(engine, {
      job,
      step: { ...step, status: "running" },
      role,
      roleConfig,
      workspace,
      prompt,
      purpose,
      context,
      getQueuedUserMessages: () => drainQueuedUserMessages(store, job.id, context),
      delegateAgents: options.delegateAgents,
      runDelegation: options.runDelegation,
      mcpServers: resolveMcpServers(config, roleConfig),
      toolPolicy: engineToolPolicy(config)
    }, store, config, workspace, { timeoutMs: options.timeoutMs });
    context.outputs[role] = result.summary;
    context.history.push({ role, purpose, summary: result.summary });
    const previousBudgetStatus = context.metrics.budgetStatus;
    recordUsageMetric(context.metrics, roleConfig, result.usage);
    updateBudgetStatus(config, context.metrics);
    await store.updateStepStatus(step.id, "completed", {
      summary: result.summary,
      sessionFile: result.sessionFile ?? null
    });
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      stepId: step.id,
      role,
      type: "observability.usage",
      message: `${role} usage recorded`,
      payload: { usage: result.usage ?? null, metrics: context.metrics, budget: config.budget, purpose }
    });
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      stepId: step.id,
      role,
      type: "step.completed",
      message: `${role} completed`,
      payload: { usage: result.usage ?? null, sessionFile: result.sessionFile ?? null, purpose }
    });
    await emitBudgetStatusChange(store, config, workspace, job, step, role, previousBudgetStatus, context.metrics);
    assertBudgetWithinHardCap(config, context.metrics);
    return result;
  } catch (error) {
    if (error instanceof BudgetExceededError) {
      throw error;
    }
    if (error instanceof PipelineAbortedError) {
      await store.updateStepStatus(step.id, "aborted", { errorMessage: "Aborted by user" });
      await store.transitionJobStatus(job.id, "running", "aborted", { currentStep: null, errorMessage: "Aborted by user" });
      await emitEvent(store, config, workspace, {
        jobId: job.id,
        stepId: step.id,
        role,
        type: "step.aborted",
        message: `${role} aborted`,
        payload: { purpose }
      });
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    await store.updateStepStatus(step.id, "failed", { errorMessage: message });
    if (!options.nonTerminalFailure) {
      await store.transitionJobStatus(job.id, "running", "failed", { currentStep: role, errorMessage: message });
    }
    await emitEvent(store, config, workspace, {
      jobId: job.id,
      stepId: step.id,
      role,
      type: "step.failed",
      message,
      payload: { purpose }
    });
    throw error;
  }
}

async function assertJobNotAborted(store: JobStore, jobId: string): Promise<void> {
  const current = await store.getJob(jobId);
  if (current?.job.status === "aborted") throw new PipelineAbortedError();
}

async function transitionRunningJobToTerminal(
  store: JobStore,
  jobId: string,
  status: "completed" | "failed",
  options: { currentStep?: RoleId | null; errorMessage?: string | null }
): Promise<void> {
  if (await store.transitionJobStatus(jobId, "running", status, options)) return;
  const current = await store.getJob(jobId);
  if (current?.job.status === "aborted") throw new PipelineAbortedError();
  if (current?.job.status === status) return;
  throw new Error(`Cannot mark job ${status} while it is ${current?.job.status ?? "missing"}`);
}

export async function publicationGateOpen(store: JobStore, jobId: string): Promise<boolean> {
  const current = await store.getJob(jobId);
  if (current?.job.status !== "completed") return false;
  return store.transitionJobStatus(jobId, "completed", "completed");
}

function startAbortWatcher(store: JobStore, jobId: string, controller: AbortController): () => void {
  const timer = setInterval(() => {
    if (controller.signal.aborted) return;
    store.getJob(jobId)
      .then((current) => {
        if (current?.job.status === "aborted") controller.abort();
      })
      .catch(() => undefined);
  }, 500);
  return () => clearInterval(timer);
}

function createEngineStepGuard(input: EngineInput): (event: EngineEvent) => string | null {
  const profile = engineStepGuardProfile(input);
  if (!profile) return () => null;
  let messageDeltas = 0;
  let streamedChars = 0;
  let repeatedWindowHits = 0;
  let lastWindow = "";
  let outputTail = "";
  const startedAt = Date.now();

  return (event) => {
    if (profile.runtimeGuardMs && Date.now() - startedAt > profile.runtimeGuardMs) return `${profile.label} exceeded the ${Math.round(profile.runtimeGuardMs / 1000)}s runtime guard`;
    if (event.type !== "message.delta" && event.type !== "thinking.delta") return null;

    const text = event.message ?? "";
    if (event.type === "message.delta") messageDeltas += 1;
    streamedChars += text.length;
    if (profile.maxMessageDeltas && messageDeltas > profile.maxMessageDeltas) return `${profile.label} exceeded the message streaming guard`;
    if (profile.maxStreamedChars && streamedChars > profile.maxStreamedChars) return `${profile.label} exceeded the output size guard`;

    const window = text.trim().toLowerCase();
    if (window && window === lastWindow) repeatedWindowHits += 1;
    else repeatedWindowHits = 0;
    lastWindow = window;
    if (profile.repeatedWindowHits > 0 && repeatedWindowHits >= profile.repeatedWindowHits) return `${profile.label} exceeded the repeated-output guard`;

    outputTail = `${outputTail}${text}`.slice(-2000);
    if (profile.repeatedPhraseHits > 0) {
      const repeatedPhrase = repeatedOutputPhrase(outputTail, profile.repeatedPhraseHits);
      if (repeatedPhrase) return `${profile.label} exceeded the repeated-output guard around "${repeatedPhrase}"`;
    }
    return null;
  };
}

type EngineStepGuardProfile = {
  label: string;
  maxMessageDeltas: number | null;
  maxStreamedChars: number | null;
  repeatedWindowHits: number;
  repeatedPhraseHits: number;
  runtimeGuardMs: number | null;
};

export function engineStepGuardProfile(input: EngineInput): EngineStepGuardProfile | null {
  if (isReviewScoutWorker(input)) {
    return {
      label: "Review scout",
      maxMessageDeltas: 3000,
      maxStreamedChars: 16000,
      repeatedWindowHits: 20,
      repeatedPhraseHits: 5,
      runtimeGuardMs: reviewScoutRuntimeGuardMs(input)
    };
  }
  if (input.roleConfig.kind === "worker") {
    return {
      label: `${input.role} worker`,
      maxMessageDeltas: 8000,
      maxStreamedChars: 80000,
      repeatedWindowHits: 20,
      repeatedPhraseHits: 5,
      runtimeGuardMs: workerRuntimeGuardMs(input)
    };
  }
  if (input.purpose?.startsWith("candidate-build:")) {
    return {
      label: `${input.role} candidate`,
      maxMessageDeltas: 24000,
      maxStreamedChars: 300000,
      // Repetition detection was disabled here, so a looping candidate (MiMo is especially prone to
      // this) streamed all the way to the 300k/15m ceiling before being killed. Enable it with
      // thresholds lenient enough not to trip a legitimately verbose-but-progressing candidate:
      // 24 consecutive identical chunks or 8 repeats of a phrase in the tail is a runaway, not work.
      repeatedWindowHits: 24,
      repeatedPhraseHits: 8,
      runtimeGuardMs: candidateRuntimeGuardMs(input)
    };
  }
  return null;
}

function repeatedOutputPhrase(text: string, minimumHits: number): string | null {
  const words = text.toLowerCase()
    .replace(/[^a-z0-9_./-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length < 36) return null;
  const counts = new Map<string, number>();
  for (let index = 0; index <= words.length - 6; index += 1) {
    const shingleWords = words.slice(index, index + 6);
    if (new Set(shingleWords).size < 4) continue;
    const shingle = shingleWords.join(" ");
    const count = (counts.get(shingle) ?? 0) + 1;
    if (count >= minimumHits) return shingle;
    counts.set(shingle, count);
  }
  return null;
}

function isReviewScoutWorker(input: EngineInput): boolean {
  return input.roleConfig.kind === "worker" && Boolean(input.purpose?.includes("review-scout") || input.purpose?.includes("review-orchestration"));
}

function reviewScoutRuntimeGuardMs(input: EngineInput): number {
  if (input.roleConfig.provider === "local" || input.roleConfig.baseUrl) return 300_000;
  return 90_000;
}

function workerRuntimeGuardMs(input: EngineInput): number {
  if (input.roleConfig.provider === "local" || input.roleConfig.baseUrl) return 300_000;
  return 600_000;
}

function candidateRuntimeGuardMs(input: EngineInput): number {
  if (input.roleConfig.provider === "local" || input.roleConfig.baseUrl) return 600_000;
  // MiMo is loop-prone, so cap its runaway window tighter than other candidates. It is only one
  // tournament candidate, so a tight cap loses at most the MiMo entry while the DSv4 candidate still
  // completes - far cheaper than letting it burn the full 15 minutes.
  if (input.roleConfig.provider === "xiaomi" || /mimo/i.test(input.roleConfig.model)) return 480_000;
  return 900_000;
}

class PipelineAbortedError extends Error {
  constructor() {
    super("Pipeline aborted");
    this.name = "PipelineAbortedError";
  }
}

class BudgetExceededError extends Error {
  constructor(totalCostUsd: number, hardCapUsd: number) {
    super(`Job hard budget cap exceeded: $${totalCostUsd.toFixed(6)} > $${hardCapUsd.toFixed(6)}`);
    this.name = "BudgetExceededError";
  }
}

class ToolPolicyBlockedError extends Error {
  constructor(decision: ToolPolicyDecision) {
    super(`Tool policy blocked ${decision.category}${decision.command ? ` command: ${decision.command.slice(0, 240)}` : ""}`);
    this.name = "ToolPolicyBlockedError";
  }
}

function policyDecisionForEvent(config: AppConfig, event: EngineEvent, workspacePath: string | null = null): ToolPolicyDecision | null {
  const policy = evaluateEngineEventToolPolicy(event, { workspacePath });
  if (!policy) return policy;
  const mode = engineToolPolicy(config);
  if (mode === "off") return null;
  if (mode === "warn" && policy.action === "block" && canDowngradePipelineToolPolicy(policy)) {
    return {
      ...policy,
      action: "warn",
      reason: policy.reason.replace("blocked", "warned")
    };
  }
  return policy;
}

function canDowngradePipelineToolPolicy(decision: ToolPolicyDecision): boolean {
  return decision.action === "block"
    && decision.category !== "secret_touching"
    && decision.category !== "destructive"
    && decision.category !== "release";
}

function engineToolPolicy(config: AppConfig): AppConfig["toolPolicy"] {
  return config.benchmark.enabled ? config.benchmark.toolPolicy : config.toolPolicy;
}

function terminalDeniedPolicyForEvent(event: EngineEvent): ToolPolicyDecision | null {
  if (event.type !== "tool.policy.denied") return null;
  const payload = event.payload ?? {};
  if (payload.source === "pi_preflight") return null;
  const category = typeof payload.category === "string" ? payload.category : "";
  if (category !== "destructive" && category !== "release" && category !== "secret_touching") return null;
  return {
    action: "block",
    category,
    reason: typeof payload.reason === "string" ? payload.reason : "Tool policy blocked a terminal-risk command",
    toolName: typeof payload.toolName === "string" ? payload.toolName : null,
    command: typeof payload.command === "string" ? payload.command : null
  };
}

function isFatalToolPolicyBlock(decision: ToolPolicyDecision): boolean {
  // Destructive and secret-exposure blocks hard-abort the job: the sandboxed runner holds the
  // real control-plane DB + provider/GitHub secrets, so a deliberate attempt to dump the
  // environment or read credential files is treated as a hard stop, not something to continue past.
  // (False positives like `printenv SOME_FLAG` are handled upstream by narrowing detection, not by
  // weakening this stop.)
  return decision.category === "destructive" || decision.category === "secret_touching";
}

async function emitEvent(store: JobStore, config: AppConfig, workspace: WorkspaceConfig, input: NewEventInput): Promise<JobEvent> {
  const event = await store.appendEvent(input);
  await runHooksForEvent(store, config, workspace, event);
  return event;
}

async function emitPipelineMetrics(store: JobStore, config: AppConfig, workspace: WorkspaceConfig, job: Job, metrics: PipelineMetrics): Promise<JobEvent> {
  return emitEvent(store, config, workspace, {
    jobId: job.id,
    type: "pipeline.metrics",
    message: "Usage, cost, and budget totals",
    payload: { metrics, budget: config.budget }
  });
}

function emptyMetrics(): PipelineMetrics {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalCostUsd: 0,
    stepCount: 0,
    usageUnavailableCount: 0,
    delegateCount: 0,
    toolEventCount: 0,
    messageEventCount: 0,
    budgetStatus: "under_soft_cap",
    models: {}
  };
}

function forkPipelineContextForCandidateBuild(context: PipelineContext): PipelineContext {
  return {
    ...context,
    outputs: { ...context.outputs },
    history: [...context.history],
    delegations: [...context.delegations],
    metrics: emptyMetrics(),
    verification: context.verification ? { ...context.verification, commands: [...context.verification.commands] } : null
  };
}

function mergePipelineMetrics(target: PipelineMetrics, source: PipelineMetrics): void {
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.totalCostUsd += source.totalCostUsd;
  target.stepCount += source.stepCount;
  target.usageUnavailableCount += source.usageUnavailableCount;
  target.delegateCount += source.delegateCount;
  target.toolEventCount += source.toolEventCount;
  target.messageEventCount += source.messageEventCount;
  for (const [key, sourceModel] of Object.entries(source.models)) {
    target.models[key] ??= {
      provider: sourceModel.provider,
      model: sourceModel.model,
      inputTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
      stepCount: 0,
      usageUnavailableCount: 0
    };
    const targetModel = target.models[key];
    targetModel.inputTokens += sourceModel.inputTokens;
    targetModel.outputTokens += sourceModel.outputTokens;
    targetModel.totalCostUsd += sourceModel.totalCostUsd;
    targetModel.stepCount += sourceModel.stepCount;
    targetModel.usageUnavailableCount += sourceModel.usageUnavailableCount;
  }
}

function recordUsageMetric(metrics: PipelineMetrics, roleConfig: RoleConfig, usage: EngineRunResult["usage"]): void {
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  const totalCostUsd = usage?.totalCostUsd ?? 0;
  const measured = usageHasMeasuredValue(usage);
  metrics.stepCount += 1;
  if (!measured) metrics.usageUnavailableCount += 1;
  metrics.inputTokens += inputTokens;
  metrics.outputTokens += outputTokens;
  metrics.totalCostUsd += totalCostUsd;

  const key = `${roleConfig.provider}/${roleConfig.model}`;
  metrics.models[key] ??= {
    provider: roleConfig.provider,
    model: roleConfig.model,
    inputTokens: 0,
    outputTokens: 0,
    totalCostUsd: 0,
    stepCount: 0,
    usageUnavailableCount: 0
  };
  const model = metrics.models[key];
  model.inputTokens += inputTokens;
  model.outputTokens += outputTokens;
  model.totalCostUsd += totalCostUsd;
  model.stepCount += 1;
  if (!measured) model.usageUnavailableCount += 1;
}

function usageHasMeasuredValue(usage: EngineRunResult["usage"]): boolean {
  return Boolean(usage && (positiveNumber(usage.inputTokens) || positiveNumber(usage.outputTokens) || positiveNumber(usage.totalCostUsd)));
}

function positiveNumber(value: number | undefined): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function recordEngineEventMetric(metrics: PipelineMetrics, event: EngineEvent): void {
  if (event.type.startsWith("tool.") || event.type.includes("tool.")) metrics.toolEventCount += 1;
  if (event.type === "message" || event.type === "message.delta" || event.type === "thinking.delta") metrics.messageEventCount += 1;
}

function updateBudgetStatus(config: AppConfig, metrics: PipelineMetrics): void {
  metrics.budgetStatus = budgetStatusFor(config, metrics.totalCostUsd);
}

function budgetStatusFor(config: AppConfig, totalCostUsd: number): BudgetStatus {
  if (config.budget.jobHardCapUsd !== null && totalCostUsd > config.budget.jobHardCapUsd) return "over_hard_cap";
  if (config.budget.jobSoftCapUsd !== null && totalCostUsd > config.budget.jobSoftCapUsd) return "over_soft_cap";
  return "under_soft_cap";
}

async function emitBudgetStatusChange(
  store: JobStore,
  config: AppConfig,
  workspace: WorkspaceConfig,
  job: Job,
  step: JobStep,
  role: RoleId,
  previousStatus: BudgetStatus,
  metrics: PipelineMetrics
): Promise<void> {
  if (previousStatus === metrics.budgetStatus || metrics.budgetStatus === "under_soft_cap") return;
  const hard = metrics.budgetStatus === "over_hard_cap";
  await emitEvent(store, config, workspace, {
    jobId: job.id,
    stepId: step.id,
    role,
    type: hard ? "budget.hard_cap_exceeded" : "budget.soft_cap_exceeded",
    message: hard ? "Job hard budget cap exceeded" : "Job soft budget cap exceeded",
    payload: { budget: config.budget, metrics }
  });
}

function assertBudgetWithinHardCap(config: AppConfig, metrics: PipelineMetrics): void {
  const hardCap = config.budget.jobHardCapUsd;
  if (hardCap !== null && metrics.totalCostUsd > hardCap) {
    throw new BudgetExceededError(metrics.totalCostUsd, hardCap);
  }
}

function implementationScoutDelegations(config: AppConfig): DelegationRequest[] {
  const scout = config.workflow.scout;
  if (!scout?.enabled || scout.maxAgents <= 0) return [];
  return scout.agents
    .filter((agent) => config.workflow.delegateAgents.includes(agent))
    .map((agent) => config.roles[agent])
    .filter((role): role is RoleConfig => Boolean(role) && role.kind === "worker")
    .slice(0, scout.maxAgents)
    .map((role, index) => ({
      agent: role.id,
      task: implementationScoutTask(role, index),
      reason: "Forced pre-implementation evidence scout from a separate model family."
    }));
}

function implementationScoutTask(role: RoleConfig, index: number): string {
  const lens = implementationScoutLens(index);
  return [
    "Pre-implementation scout pass. Do not edit files, do not create patches, and do not write instructions as if you are the builder.",
    "Never read, print, grep, or dump .env files, secret files, credentials, tokens, private keys, kubeconfigs, or runtime environment values.",
    "Do not use hidden benchmark answers, future commits, or external web search. Work only from the issue text and this checkout.",
    "Inspect the issue and repository just enough to help the primary implementer avoid a wrong fix.",
    `Your assigned scout lens is: ${lens}.`,
    "Still report all categories below, but spend extra attention on that lens and avoid repeating obvious findings unless they are important evidence.",
    "Report concise evidence:",
    "- likely files/functions/classes to inspect",
    "- the smallest plausible repro or focused test idea, if inferable without hidden tests",
    "- edge cases or backwards-compatibility traps",
    "- paired API surfaces to check, such as read/write, parse/serialize, encode/decode, create/update/delete, sync/async, or round-trip behavior",
    "- any tempting but likely-wrong fix",
    "- exact local commands that look relevant, but do not run broad test suites or final verification",
    index === 0 && /deepseek/i.test(`${role.id} ${role.provider} ${role.model}`) ? "Emphasize backend/control-flow/database/test-file reasoning where applicable." : "",
    "End with a short `SCOUT_SUMMARY:` paragraph for the primary implementer."
  ].filter(Boolean).join("\n");
}

function implementationScoutLens(index: number): string {
  const lenses = [
    "root cause, control flow, likely files, and likely symbols",
    "focused repro/test design, edge cases, paired APIs, and compatibility traps",
    "wrong fixes to avoid, hidden-test risks, data/schema/security implications, and regression surfaces"
  ];
  return lenses[index % lenses.length];
}

function reviewScoutDelegations(config: AppConfig): DelegationRequest[] {
  if (config.workflow.maxDelegationsPerPass <= 0) return [];
  const max = Math.min(3, config.workflow.maxDelegationsPerPass);
  return config.workflow.delegateAgents
    .map((agent) => config.roles[agent])
    .filter((role): role is RoleConfig => Boolean(role) && role.kind === "worker" && isCheapReviewScoutRole(role))
    .sort((left, right) => reviewScoutRank(left) - reviewScoutRank(right))
    .slice(0, max)
    .map((role, index) => ({
      agent: role.id,
      task: reviewScoutTask(role, index),
      reason: "Cheap review-only scout to reduce Pro reviewer discovery work."
    }));
}

function isCheapReviewScoutRole(role: RoleConfig): boolean {
  const haystack = `${role.id} ${role.provider} ${role.model} ${role.description ?? ""}`.toLowerCase();
  return role.provider === "local" || /\b(flash|mini|small|cheap|local)\b/.test(haystack);
}

function reviewScoutRank(role: RoleConfig): number {
  const haystack = `${role.id} ${role.provider} ${role.model}`.toLowerCase();
  if (role.provider === "local" || haystack.includes("local")) return 0;
  if (haystack.includes("deepseek") && haystack.includes("flash")) return 1;
  if ((haystack.includes("mimo") || haystack.includes("xiaomi")) && /\b(flash|cheap|small)\b/.test(haystack)) return 2;
  return 3;
}

function reviewScoutTask(role: RoleConfig, index: number): string {
  const common = [
    "Review-only scout pass. Do not edit files, do not run destructive commands, and do not write instructions to a builder.",
    "Never read, print, grep, or dump .env files, secret files, credentials, tokens, private keys, kubeconfigs, or runtime environment values.",
    "It is okay to list safe filenames and inspect checked-in examples/templates, but do not open secret-looking files.",
    "Do not run build, typecheck, lint, test suites, Playwright/e2e, or final verification. You may discover and report the commands instead.",
    "Keep the report concise and evidence-based so Pro reviewers can use it as orientation."
  ];
  if (role.provider === "local" || index === 0) {
    return [
      ...common,
      "Inspect the repository and summarize: repo purpose, main directories/modules, test/lint/typecheck commands, safe deployment/config example files, generated/ignored paths, and obvious risk areas.",
      "Use local code/docs/commands first. If MCP web_research is available and a current package/security/version fact materially matters, do one targeted lookup and cite the tool evidence.",
      "Mark anything you did not verify as unverified."
    ].join("\n");
  }
  return [
    ...common,
    "Inspect dependency, CI, safe config example, deployment, and test files for review-relevant risks. If MCP web_research is available and a current package/security/version fact materially matters, use one or two targeted calls and cite the tool evidence.",
    "Do not make broad currentness claims without an actual command, package lookup, web search, or cited tool output."
  ].join("\n");
}

function resolveMcpServers(config: AppConfig, roleConfig: RoleConfig): McpServerConfig[] {
  const serverIds = roleConfig.mcpServers ?? [];
  return serverIds.map((id) => config.mcp.servers[id]).filter(Boolean);
}

function delegateAgentInfo(config: AppConfig): DelegateAgentInfo[] {
  return config.workflow.delegateAgents
    .map((agentId) => config.roles[agentId])
    .filter(Boolean)
    .map((role) => ({
      id: role.id,
      description: role.description,
      provider: role.provider,
      model: role.model
    }));
}

async function nextStepForRole(store: JobStore, jobId: string, initialSteps: JobStep[], role: RoleId): Promise<JobStep> {
  const pending = initialSteps.find((step) => step.role === role && step.status === "pending");
  if (pending) {
    pending.status = "running";
    return pending;
  }
  return store.createStep(jobId, role);
}

export function buildRolePrompt(role: RoleId, roleConfig: RoleConfig, context: PipelineContext, config: AppConfig, purpose: string, focus: string | null = null): string {
  const prior = context.history
    .filter((item) => item.role !== "user")
    .map((item) => `## ${item.role} (${item.purpose})\n${item.summary}`)
    .join("\n\n");
  const availableDelegates = config.workflow.delegateAgents
    .map((agent) => config.roles[agent])
    .filter(Boolean)
    .map((agent) => `- ${agent.id}: ${agent.description ?? agent.kind ?? "worker"} (${agent.provider}/${agent.model})`)
    .join("\n");
  const memory = [projectMemoryBlock(context), repoMemoryBlock(context.repoMemory)].filter(Boolean).join("\n\n");

  if (purpose === "chat") {
    return [
      "You are AI Dev Team, a coding agent that talks with the user like Claude Code or the Codex CLI: answer directly, stay concise, and do the thinking yourself instead of narrating it.",
      `User message:\n${context.originalPrompt}`,
      focus ? `Session context:\n${focus}` : "",
      memory,
      prior ? `Earlier in this conversation:\n${prior}` : "",
      "Treat the Session context as authoritative for repository scope. In a selected workspace, stay there and never choose, create, or switch repositories. Only a root-scoped session may infer one or more repositories from the mounted root.",
      "Decide what the user actually wants and respond in plain language. Use your read-only tools sparingly - only to answer a question accurately or to identify which repo(s) a build touches. Do NOT investigate or design an implementation you are about to hand off; the build team explores the code itself, so re-investigating here just burns time and money before the real work starts. Do not edit files, run mutating commands, or open pull requests in this turn.",
      "Then choose exactly one intent and put it on the FINAL line, nothing after it:",
      "- `AI_DEV_TEAM_INTENT: chat` - you fully answered a question or had a conversation; no code changes are needed.",
      "- `AI_DEV_TEAM_INTENT: build` - a CLEAR, BOUNDED code change where the *what* is well-specified ('add a healthcheck route', 'fix the failing test X', 'rename Y to Z', 'add field Z to the response') and only the *how* needs working out. Escalate IMMEDIATELY: do not read the code to work out the fix - that is the build team's job. Give a one-line acknowledgement of what you'll build, then this line; the build team takes over. A ROOT-SCOPED escalation stays in the mounted root and requires manual publication. A SELECTED-WORKSPACE escalation stays in the user's authoritative selection.",
      "- `AI_DEV_TEAM_INTENT: plan` - the work is OPEN-ENDED, DIAGNOSTIC, or STRUCTURALLY SIGNIFICANT: a bug to root-cause ('why does X happen', 'weird bug, it does Y, investigate'), a vague 'improve / clean up / rethink X', or anything where the right approach is unknown or could be a large or architectural change. Plan investigates and proposes an approach for the user to approve BEFORE any code is written or PR opened - so a wrong autonomous build doesn't burn a long run and ship an unwanted PR. Also use `plan` when the user explicitly asks for a design/approach only.",
      "- `AI_DEV_TEAM_INTENT: review` - the user wants you to review existing code or a diff.",
      "- `AI_DEV_TEAM_INTENT: clarify` - you genuinely need a missing detail (not which repo) before you can act. Ask a single focused question, then this line.",
      "Route by how well-specified the work is, not just whether code is involved: a clear, bounded change → `build`; an open-ended, diagnostic, or architecturally-significant one → `plan` (propose first). When torn on a fuzzy or high-impact ask, prefer `plan` - proposing is cheap; a wrong autonomous build that opens an unwanted PR on a real repo is not. The build team still resolves minor ambiguity within a bounded task as it works. Reserve `clarify` for a missing detail you cannot infer (never which repo). Never claim you changed code in this turn."
    ].filter(Boolean).join("\n\n");
  }

  if (purpose.startsWith("planning-gate")) {
    return [
      `Task:\n${context.originalPrompt}`,
      memory,
      focus ? `Plan artifact:\n${focus}` : "",
      gateInstructions("plan")
    ].filter(Boolean).join("\n\n");
  }

  if (purpose.startsWith("final-review-gate")) {
    return [
      `Task:\n${truncateText(context.originalPrompt, 3000)}`,
      focus ? `Final review artifact:\n${focus}` : "",
      gateInstructions("final review")
    ].filter(Boolean).join("\n\n");
  }

  if (purpose === "review-synthesis" && (role === config.workflow.orchestrator || roleConfig.kind === "orchestrator")) {
    return [
      `Task:\n${context.originalPrompt}`,
      `Current pass: ${purpose}`,
      focus ? `Focus:\n${focus}` : "",
      memory,
      prior ? `Prior output:\n${prior}` : "",
      "Synthesize the independent review outputs into one human-facing report. Do not edit files, do not address a builder, and do not invent verification that did not happen.",
      "Keep it concise and actionable: summary, strongest findings, reviewer disagreements or uncertainty, recommended next actions, and residual risk.",
      "If a dependency/version/security/currentness claim was not backed by an actual command, package registry lookup, web search, or cited tool output in the transcript, label it as needing external verification instead of stating it as fact.",
      "End with exactly one status line: AI_DEV_TEAM_REVIEW_STATUS: clean or AI_DEV_TEAM_REVIEW_STATUS: needs_fix"
    ].filter(Boolean).join("\n\n");
  }

  if (purpose === "implementation-scout-synthesis") {
    return [
      `Task:\n${context.originalPrompt}`,
      `Current pass: ${purpose}`,
      focus ? `Scout packet:\n${focus}` : "",
      memory,
      "Condense the independent pre-implementation scout outputs into one evidence packet for the primary implementer.",
      "Do not edit files, do not run commands, and do not give generic project-management advice.",
      "Preserve provenance for important claims by naming the scout agent. If scouts disagree or only one scout noticed a risk, say that explicitly.",
      "Do not collapse plausible competing fixes into one winner unless the scout evidence proves the others wrong. Carry broader edge-case fixes forward as candidates to validate.",
      "When a narrow fix and a broader fix both fit the issue, include the hidden-test risk for each and propose the targeted check that would distinguish them.",
      "Prioritize: likely files/functions, smallest repro or focused test, edge cases, wrong fixes to avoid, and implementation candidates with confidence/provenance.",
      "Do not invent details absent from the scout outputs or retrieved context.",
      "Emit `SCOUT_SYNTHESIS_JSON:` followed by a fenced JSON object with these array fields when evidence exists: consensus, disagreements, likely_files, focused_tests, edge_cases, wrong_fixes_to_avoid, implementation_candidates, open_questions.",
      "Each item should include a `sources` array naming scout agents when possible. Use empty arrays for categories with no evidence; do not invent filler.",
      "Then emit `SCOUT_SYNTHESIS:` followed by a compact human-readable handoff."
    ].filter(Boolean).join("\n\n");
  }

  if (purpose.startsWith("patch-tournament-preflight")) {
    return [
      `Task:\n${compactPreflightTask(context.originalPrompt)}`,
      `Current pass: ${purpose}`,
      focus ? `Focus:\n${focus}` : "",
      "Return only the requested decision lines. Do not include an implementation plan or patch."
    ].filter(Boolean).join("\n\n");
  }

  if (role === config.workflow.planner || roleConfig.kind === "planner") {
    return [
      `Task:\n${context.originalPrompt}`,
      `Current pass: ${purpose}`,
      focus ? `Focus:\n${focus}` : "",
      memory,
      prior ? `Prior output:\n${prior}` : "",
      "Create or revise the implementation plan. Prefer concrete files, commands, acceptance criteria, risk notes, and questions only when truly needed.",
      frontierEscalationInstructions()
    ].filter(Boolean).join("\n\n");
  }

  if (role === config.workflow.orchestrator || roleConfig.kind === "orchestrator") {
    return [
      `Task:\n${context.originalPrompt}`,
      `Current pass: ${purpose}`,
      focus ? `Focus:\n${focus}` : "",
      memory,
      prior ? `Prior output:\n${prior}` : "",
      queuedUserInput(context),
      availableDelegates ? `Available delegate agents:\n${availableDelegates}` : "No delegate agents are configured.",
      "Cost ladder: use configured cheap workers for bounded search, summaries, mechanical edits, package/web evidence, log inspection, and simple isolated changes; reserve Pro model work for integration, architecture, ambiguous fixes, and final judgment.",
      "Delegation default: on non-trivial work, delegate 1-3 narrow tasks early when configured workers can gather evidence, inspect files, check commands, summarize logs, or do mechanical work. If a local worker is explicitly configured, keep its task bundled and single-slot; use hosted cheap workers for parallelism. Skip delegation only when the task is tiny, already fully covered by retrieved context/prior output, or delegation would add more noise than value; mention that briefly if you skip.",
      orchestratorInstructions(config)
    ].filter(Boolean).join("\n\n");
  }

  if (role === config.workflow.reviewer || roleConfig.kind === "reviewer") {
    return [
      `Task:\n${context.originalPrompt}`,
      memory,
      focus ? `Focus:\n${focus}` : "",
      prior ? `Prior output:\n${prior}` : "",
      queuedUserInput(context),
      availableDelegates ? `Available delegate agents:\n${availableDelegates}` : "No delegate agents are configured.",
      reviewerInstructions(config)
    ].filter(Boolean).join("\n\n");
  }

  if (role === config.workflow.tester || roleConfig.kind === "tester") {
    return [
      `Task:\n${context.originalPrompt}`,
      memory,
      prior ? `Prior output:\n${prior}` : "",
      queuedUserInput(context),
      "Run the most relevant verification for the final repository state. Summarize exact commands and results."
    ].filter(Boolean).join("\n\n");
  }

  return [
    `Task:\n${context.originalPrompt}`,
    `Assigned subtask:\n${focus ?? "Use the current plan and orchestrator notes to make useful progress."}`,
    memory,
    prior ? `Prior output:\n${prior}` : "",
    queuedUserInput(context),
    "Complete only this assigned subtask. Make focused edits if needed, run targeted checks when practical, and return a concise handoff for the orchestrator."
  ].filter(Boolean).join("\n\n");
}

async function drainQueuedUserMessages(store: JobStore, jobId: string, context: PipelineContext): Promise<QueuedUserMessage[]> {
  const messages = await store.listQueuedUserMessages(jobId, context.lastUserMessageId);
  if (!messages.length) return [];
  context.lastUserMessageId = messages[messages.length - 1].id;
  context.history.push(...messages.map((message) => ({
    role: "user",
    purpose: "steer",
    summary: message.message
  })));
  return messages;
}

function queuedUserInput(context: PipelineContext): string {
  const messages = context.history.filter((item) => item.role === "user" && item.purpose === "steer");
  if (!messages.length) return "";
  return `User messages sent while the run was active:\n${messages.map((message) => `- ${message.summary}`).join("\n")}`;
}

function projectMemoryBlock(context: PipelineContext): string {
  if (!context.projectMemory.trim()) return "";
  return `Project instructions and memory:\n${context.projectMemory}`;
}

function compactPreflightTask(prompt: string): string {
  if (prompt.length <= 8000) return prompt;
  return [
    prompt.slice(0, 5000).trimEnd(),
    "\n\n[...middle omitted for preflight cost...]\n\n",
    prompt.slice(-2500).trimStart()
  ].join("");
}

function compressedPlanningArtifact(context: PipelineContext): string {
  return [
    `Original task:\n${context.originalPrompt}`,
    context.projectMemory.trim() ? `Project memory excerpt:\n${context.projectMemory.slice(0, 4000)}` : "",
    "Planning transcript:",
    ...context.history
      .filter((item) => item.purpose.startsWith("planning"))
      .slice(-6)
      .map((item) => `## ${item.role} (${item.purpose})\n${item.summary.slice(0, 6000)}`)
  ].filter(Boolean).join("\n\n").slice(0, 24000);
}

function compressedFinalReviewArtifact(context: PipelineContext, reviewSummary: string): string {
  return [
    `Original task:\n${truncateText(context.originalPrompt, 3000)}`,
    "Implementation and review transcript:",
    ...context.history
      .filter((item) => item.purpose.includes("implementation") || item.purpose.includes("review") || item.purpose.includes("verification") || item.purpose.includes("tandem-build"))
      .slice(-6)
      .map((item) => `## ${item.role} (${item.purpose})\n${truncateText(item.summary, 2500)}`),
    `Combined review summary:\n${truncateText(reviewSummary, 5000)}`
  ].filter(Boolean).join("\n\n").slice(0, 18000);
}

function implementationScoutSynthesisFocus(records: { agent: RoleId; task: string; summary: string; reason?: string }[]): string {
  return [
    "Independent scout outputs. Preserve useful evidence and disagreements, but remove repetition.",
    ...records.map((record, index) => [
      `## Scout ${index + 1}: ${record.agent}`,
      record.reason ? `Reason: ${record.reason}` : "",
      `Assigned task:\n${truncateText(record.task, 2000)}`,
      `Scout output:\n${truncateText(record.summary, 8000)}`
    ].filter(Boolean).join("\n\n"))
  ].join("\n\n").slice(0, 36000);
}

export function parseScoutSynthesisArtifact(summary: string): ScoutSynthesisArtifact | null {
  const jsonText = scoutSynthesisJsonText(summary);
  if (!jsonText) return null;
  try {
    const parsed = JSON.parse(jsonText) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function scoutSynthesisJsonText(summary: string): string | null {
  const marker = /SCOUT_SYNTHESIS_JSON:\s*/i.exec(summary);
  if (!marker) return null;
  const afterMarker = summary.slice(marker.index + marker[0].length);
  const fenced = afterMarker.match(/^\s*```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();

  const start = afterMarker.indexOf("{");
  if (start < 0) return null;
  const legacyMarker = afterMarker.search(/\n\s*SCOUT_SYNTHESIS:/i);
  const candidate = legacyMarker >= 0 ? afterMarker.slice(start, legacyMarker) : afterMarker.slice(start);
  const end = candidate.lastIndexOf("}");
  return end >= 0 ? candidate.slice(0, end + 1).trim() : null;
}

function normalizeScoutSynthesisText(summary: string): string {
  return summary.includes("SCOUT_SYNTHESIS:") ? summary : `SCOUT_SYNTHESIS:\n${summary}`;
}

export function renderScoutSynthesisArtifactForBuilder(artifact: ScoutSynthesisArtifact, fallbackText = ""): string {
  const sections = [
    renderScoutItems(artifact, "likely_files", "Likely Files", (item) => {
      const path = textField(item, "path") || "(unknown path)";
      const symbol = textField(item, "symbol");
      return compactLine([
        symbol ? `${path}#${symbol}` : path,
        textField(item, "reason"),
        sourceSuffix(item)
      ]);
    }),
    renderScoutItems(artifact, "focused_tests", "Focused Tests", (item) => compactLine([
      textField(item, "command") || textField(item, "purpose") || "(test idea)",
      textField(item, "purpose"),
      textField(item, "expected_failure_signal") ? `failure signal: ${textField(item, "expected_failure_signal")}` : "",
      sourceSuffix(item)
    ])),
    renderScoutItems(artifact, "implementation_candidates", "Implementation Candidates", (item) => compactLine([
      textField(item, "approach") || "(candidate)",
      textField(item, "confidence") ? `confidence: ${textField(item, "confidence")}` : "",
      textField(item, "hidden_test_risk") ? `risk: ${textField(item, "hidden_test_risk")}` : "",
      textField(item, "distinguishing_check") ? `check: ${textField(item, "distinguishing_check")}` : "",
      sourceSuffix(item)
    ])),
    renderScoutItems(artifact, "disagreements", "Disagreements", (item) => compactLine([
      textField(item, "topic") || "(disagreement)",
      positionsText(item),
      textField(item, "how_to_resolve") ? `resolve by: ${textField(item, "how_to_resolve")}` : "",
      sourceSuffix(item)
    ])),
    renderScoutItems(artifact, "edge_cases", "Edge Cases", (item) => compactLine([
      textField(item, "case") || "(edge case)",
      textField(item, "risk") ? `risk: ${textField(item, "risk")}` : "",
      sourceSuffix(item)
    ])),
    renderScoutItems(artifact, "wrong_fixes_to_avoid", "Wrong Fixes To Avoid", (item) => compactLine([
      textField(item, "fix") || "(wrong fix)",
      textField(item, "why_wrong"),
      sourceSuffix(item)
    ])),
    renderScoutItems(artifact, "consensus", "Consensus", (item) => compactLine([
      textField(item, "claim") || "(claim)",
      textField(item, "confidence") ? `confidence: ${textField(item, "confidence")}` : "",
      sourceSuffix(item)
    ])),
    renderScoutItems(artifact, "open_questions", "Open Questions", (item) => compactLine([
      textField(item, "question") || "(question)",
      textField(item, "why_it_matters"),
      sourceSuffix(item)
    ]))
  ].filter(Boolean);

  if (!sections.length) return normalizeScoutSynthesisText(legacyScoutSynthesisText(fallbackText) || "no structured scout findings produced.");
  return ["SCOUT_SYNTHESIS:", "Structured scout evidence for the builder.", ...sections].join("\n\n");
}

function renderScoutItems(artifact: ScoutSynthesisArtifact, key: string, title: string, render: (item: Record<string, unknown>) => string): string {
  const items = recordArray(artifact[key]).slice(0, 6);
  if (!items.length) return "";
  return [`${title}:`, ...items.map((item) => `- ${render(item)}`)].join("\n");
}

function recordArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function textField(item: Record<string, unknown>, key: string): string {
  const value = item[key];
  return typeof value === "string" ? value.trim() : "";
}

function sourceSuffix(item: Record<string, unknown>): string {
  const sources = Array.isArray(item.sources) ? item.sources.filter((source): source is string => typeof source === "string" && source.trim().length > 0) : [];
  return sources.length ? `sources: ${sources.join(", ")}` : "";
}

function positionsText(item: Record<string, unknown>): string {
  const positions = recordArray(item.positions)
    .slice(0, 4)
    .map((position) => compactLine([textField(position, "source"), textField(position, "claim")]));
  return positions.length ? `positions: ${positions.join(" | ")}` : "";
}

function compactLine(parts: string[]): string {
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join("; ")
    .replace(/\s+/g, " ")
    .slice(0, 700);
}

function legacyScoutSynthesisText(summary: string): string {
  const match = summary.match(/SCOUT_SYNTHESIS:\s*([\s\S]*)/i);
  return match?.[1]?.trim() ?? "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function truncateText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n[truncated ${trimmed.length - maxChars} chars]`;
}

function reviewFocus(job: Job, partner: boolean): string {
  const reviewOnly = job.mode === "review"
    ? [
        "This is a review-only repository audit. No implementation happened in this job, and no builder is waiting for instructions.",
        "Write findings for the human requester and the final synthesis step, not as directions to a builder.",
        "Do not say you reviewed a diff unless a diff is actually present. Review the current repository state, docs, configuration, tests, and dependency files.",
        "Use prior orchestrator and delegate notes as orientation only; verify important claims yourself.",
        "If MCP web_research tools are available and the repo has external dependencies, do at least one targeted package/security/currentness check on the most relevant dependency or platform fact, unless it is clearly irrelevant; cite the tool evidence.",
        "If you need web/package-registry/current-version evidence and did not actually run or receive a tool result for it, mark the claim as `needs external verification` rather than asserting it as fact."
      ].join(" ")
    : "Review the final repository state after implementation.";
  if (!partner) return reviewOnly;
  return [
    reviewOnly,
    "Run an independent second-opinion review. Do not assume the primary reviewer is correct, but also avoid repeating speculative claims without evidence."
  ].join("\n\n");
}

function advisoryReviewDecisionFocus(
  primary: { role: RoleId; status: "clean" | "needs_fix" | "unknown"; summary: string },
  partner: { role: RoleId; status: "clean" | "needs_fix" | "unknown"; summary: string }
): string {
  return [
    "A second model family produced advisory review feedback after the primary reviewer marked the workspace clean.",
    "You are the final implementation owner. The advisory review is useful evidence, not a veto.",
    "Inspect the current workspace and the advisory feedback. Apply only fixes you judge correct and necessary; ignore advice that is wrong, speculative, duplicate, or not relevant to the task.",
    "If you make changes, keep them minimal and run targeted verification when practical.",
    "Summarize each advisory finding as accepted, partially accepted, or ignored with a short reason.",
    "End with exactly one decision line:",
    "AI_DEV_TEAM_ADVISORY_REVIEW_DECISION: accepted",
    "or",
    "AI_DEV_TEAM_ADVISORY_REVIEW_DECISION: partially_accepted",
    "or",
    "AI_DEV_TEAM_ADVISORY_REVIEW_DECISION: ignored",
    `Primary review (${primary.role}, ${primary.status}):\n${primary.summary}`,
    `Advisory review (${partner.role}, ${partner.status}):\n${partner.summary}`
  ].join("\n\n");
}

function patchTournamentCandidateFocus(role: RoleId, reviewFeedback: string | null): string {
  return [
    "Work as an independent patch tournament candidate in this isolated worktree.",
    "Do not copy the primary orchestrator's approach. Solve the task from the repo state and task text using your own judgment.",
    "Prefer a minimal, benchmark-scoring patch over broad cleanup. Avoid unrelated refactors.",
    "For API/format/parser/serializer tasks, inspect paired behavior and likely hidden-test surfaces such as read/write, parse/serialize, encode/decode, round-trip, default/explicit options, and adjacent class-level offsets. Do not stop at the exact visible traceback if the same option affects the inverse path.",
    "Run targeted checks when practical, but do not spend time on broad final verification unless the task clearly requires it.",
    "At the end, summarize the intended fix, files changed, verification attempted, and known risks.",
    reviewFeedback ? `Review feedback to address in this candidate:\n${reviewFeedback}` : "",
    `Candidate role: ${role}`
  ].filter(Boolean).join("\n\n");
}

function patchTournamentJudgeFocus(
  primary: EngineRunResult,
  primaryDiff: { stat: string; diff: string } | null,
  candidates: PatchTournamentCandidate[],
  reviewFeedback: string | null,
  validation: PatchTournamentValidationReport,
  protectedMode = false
): string {
  const decisionRules = protectedMode
    ? [
      "Protected portfolio mode is active: the primary patch is the banked baseline.",
      "Default to primary under uncertainty. A no-patch, empty-patch, failed-apply, missing validation, or merely plausible challenger must not replace the primary.",
      "Choose candidate:<role> only when the challenger has concrete discriminating evidence, such as runner-observed validation passing where primary fails, a clearly narrower/direct patch for the stated failure while primary misses it, or an obvious primary syntax/runtime defect absent from the challenger.",
      "Do not choose hybrid or reject in protected mode. If you cannot identify a clearly better candidate patch, choose primary."
    ]
    : [
      "Decision rules:",
      "- Choose primary if the current workspace patch is best or candidates are weaker/noisier.",
      "- Choose candidate:<role> if one independent candidate patch is clearly better. Do not edit files for this decision; the runner will replace the current patch with that candidate diff.",
      "- Choose hybrid only if you can improve the current workspace by editing it now using concrete parts of multiple candidates.",
      "- Choose reject only if all patches are harmful; this is rare and should not be used for ordinary uncertainty.",
      "If you choose hybrid, make the necessary edits in the current workspace before returning."
    ];
  const decisionLines = protectedMode
    ? [
      "End with exactly one decision line:",
      "AI_DEV_TEAM_TOURNAMENT_DECISION: primary",
      "or",
      "AI_DEV_TEAM_TOURNAMENT_DECISION: candidate:<role>"
    ]
    : [
      "End with exactly one decision line:",
      "AI_DEV_TEAM_TOURNAMENT_DECISION: primary",
      "or",
      "AI_DEV_TEAM_TOURNAMENT_DECISION: candidate:<role>",
      "or",
      "AI_DEV_TEAM_TOURNAMENT_DECISION: hybrid",
      "or",
      "AI_DEV_TEAM_TOURNAMENT_DECISION: reject"
    ];
  return [
    "You are judging a patch tournament for the current task.",
    "The main workspace currently contains the primary candidate patch. Candidate patches were built independently in isolated worktrees.",
    "Choose the candidate most likely to pass the benchmark/task with the least unrelated risk.",
    "Runner-observed validation, when present, is concrete evidence. Prefer patches that pass relevant targeted validation when others fail it.",
    "Treat missing tooling/dependency failures as environment evidence, not proof that a patch is wrong. Do not ignore an actual targeted test or syntax failure when another patch passes the same command.",
    "Treat model-reported tests as claims, not proof. If the runner did not observe a command/result, do not use it as a green signal.",
    "For API/format/parser/serializer changes, explicitly check whether each patch covers paired and round-trip behavior, not only the visible prompt example.",
    ...decisionRules,
    ...decisionLines,
    reviewFeedback ? `Review feedback for this build pass:\n${reviewFeedback}` : "",
    formatPatchTournamentValidationReport(validation),
    "## Primary candidate",
    primary.summary.slice(0, 6000),
    primaryDiff?.stat ? `Primary diff stat:\n${primaryDiff.stat.slice(0, 4000)}` : "Primary diff stat: (empty)",
    primaryDiff?.diff ? `Primary diff:\n${primaryDiff.diff.slice(0, 20000)}` : "Primary diff: (empty)",
    ...candidates.map((candidate) => [
      `## Candidate ${candidate.role}`,
      candidate.summary.slice(0, 6000),
      candidate.diffStat ? `Candidate diff stat:\n${candidate.diffStat.slice(0, 4000)}` : "Candidate diff stat: (empty)",
      candidate.diff ? `Candidate diff:\n${candidate.diff.slice(0, 20000)}` : "Candidate diff: (empty)"
    ].join("\n\n"))
  ].filter(Boolean).join("\n\n").slice(0, 80000);
}

function formatPatchTournamentValidationReport(report: PatchTournamentValidationReport): string {
  if (!report.commands.length) {
    return "## Runner-observed validation\nNo cheap targeted validation commands were detected from the primary/candidate diffs.";
  }
  return [
    "## Runner-observed validation",
    "Commands were derived from touched Python source/test files and capped for low latency.",
    "### Primary",
    formatPatchTournamentValidationResults(report.primary),
    ...report.candidates.flatMap((candidate) => [
      `### Candidate ${candidate.role}`,
      formatPatchTournamentValidationResults(candidate.results)
    ])
  ].join("\n\n").slice(0, 20000);
}

function formatPatchTournamentValidationResults(results: PatchTournamentValidationResult[]): string {
  if (!results.length) return "(no commands)";
  return results.map((result) => [
    `- ${result.status.toUpperCase()} ${result.label} (${result.durationMs}ms)`,
    `  Command: ${result.command}`,
    result.skipReason ? `  Skipped: ${result.skipReason}` : "",
    result.stdout ? `  stdout:\n${indentForPrompt(result.stdout.slice(-3000), "  ")}` : "",
    result.stderr ? `  stderr:\n${indentForPrompt(result.stderr.slice(-3000), "  ")}` : ""
  ].filter(Boolean).join("\n")).join("\n");
}

function indentForPrompt(value: string, prefix: string): string {
  return value.split("\n").map((line) => `${prefix}${line}`).join("\n");
}

function patchTournamentJudgeRetryFocus(originalFocus: string, previousSummary: string, protectedMode = false): string {
  return [
    originalFocus,
    "Your previous tournament judge response did not include a parseable `AI_DEV_TEAM_TOURNAMENT_DECISION:` line.",
    protectedMode
      ? "Retry once. Do not do broad new investigation. Choose primary unless a candidate is clearly better from the evidence already shown."
      : "Retry once. Do not do broad new investigation. Choose primary, candidate:<role>, hybrid, or reject using the evidence already shown.",
    "Return the required decision line exactly.",
    `Previous unparseable response:\n${previousSummary.slice(0, 4000)}`
  ].join("\n\n").slice(0, 85000);
}

function planOrchestrationFocus(config: AppConfig): string {
  const delegates = config.workflow.delegateAgents.join(", ") || "(none)";
  return [
    "This is a plan-only session. You are the Pro orchestrator and own the planning outcome.",
    "Do not edit repository files. Produce a human-facing plan that can be used later for implementation.",
    `Use delegates for bounded discovery when it lowers cost without lowering quality. Available delegate ids: ${delegates}.`,
    "Use configured cheap workers for repo inventory, command discovery, and parallel framework/package/config checks. Keep final architectural judgment yourself.",
    "For non-trivial planning, delegate bounded inventory or evidence checks when useful, and keep the plan synthesis in this Pro role.",
    "Return: objective, assumptions, proposed approach, likely files/modules, tests, risks, open questions, and approval-sensitive actions."
  ].join("\n");
}

function testOrchestrationFocus(): string {
  return [
    "This is a test-only session. You are the Pro orchestrator and own the test outcome.",
    "Do not edit repository files unless the task explicitly asks for test fixes.",
    "Inspect the task, repo context, and prior notes. Decide what the tester should verify, which commands matter, and what evidence would be enough.",
    "Keep this brief and operational."
  ].join("\n");
}

function testSynthesisFocus(): string {
  return [
    "Synthesize the test-only session for the human requester.",
    "Report exact commands/results from the tester, failures, missing prerequisites, and next actions.",
    "Do not invent tests or claim success without evidence in prior output."
  ].join("\n");
}

function planningArtifactDraftFocus(artifact: PlanningArtifactDefinition, frozen: FrozenPlanningArtifact[]): string {
  return [
    "You are the Pro orchestrator and own this planning artifact.",
    "Do not edit repository files. Draft only the requested artifact.",
    "This artifact will be reviewed and then frozen; later artifacts must treat frozen artifacts as constraints.",
    frozenPlanningArtifactsBlock(frozen),
    `Artifact: ${artifact.title}`,
    artifact.instruction,
    "Be concrete, concise, and implementation-useful. Include unknowns explicitly instead of guessing."
  ].filter(Boolean).join("\n\n");
}

function planningArtifactReviewFocus(artifact: PlanningArtifactDefinition, draft: string, frozen: FrozenPlanningArtifact[]): string {
  return [
    "You are the planning reflection reviewer. Review this artifact before it can be frozen.",
    "Do not edit repository files. Find only substantive defects that would cause wrong implementation, rework, missing tests, unsafe behavior, or user approval problems.",
    "Ignore wording/style unless it changes implementation meaning.",
    frozenPlanningArtifactsBlock(frozen),
    `Artifact under review: ${artifact.title}`,
    draft,
    "Return blocking findings first. If the artifact is good enough to freeze, say so.",
    "End with exactly one status line:",
    "AI_DEV_TEAM_GATE_STATUS: approved",
    "or",
    "AI_DEV_TEAM_GATE_STATUS: needs_revision"
  ].filter(Boolean).join("\n\n");
}

function planningArtifactRevisionFocus(artifact: PlanningArtifactDefinition, draft: string, review: string, frozen: FrozenPlanningArtifact[]): string {
  return [
    "Revise this planning artifact as the Pro orchestrator.",
    "Do not edit repository files. Address the reviewer's substantive findings and preserve compatibility with already frozen artifacts.",
    frozenPlanningArtifactsBlock(frozen),
    `Artifact: ${artifact.title}`,
    `Previous draft:\n${draft}`,
    `Review feedback:\n${review}`,
    "Return the complete revised artifact, ready for another review pass."
  ].filter(Boolean).join("\n\n");
}

function frozenPlanningArtifactsBlock(frozen: FrozenPlanningArtifact[]): string {
  if (!frozen.length) return "";
  return [
    "Frozen prior planning artifacts:",
    ...frozen.map((artifact) => `## ${artifact.title}\n${artifact.body.slice(0, 5000)}`)
  ].join("\n\n");
}

function reviewOrchestrationFocus(config: AppConfig): string {
  const delegates = config.workflow.delegateAgents.join(", ") || "(none)";
  return [
    "This is a review-only repository audit. You are the Pro orchestrator and own the whole review session.",
    "Do not edit files. Build a useful review artifact for the human requester and for the independent Pro reviewers.",
    `Delegate bounded subtasks when they fit configured cheap workers. Available delegate ids: ${delegates}.`,
    "Use configured workers for repo inventory, file/test discovery, safe config filename scans, summarizing large files, and targeted package/web evidence. Use hosted cheap workers for focused package, config, frontend, API, and secondary evidence checks, especially when parallelism helps. Keep delegate tasks narrow.",
    "For non-trivial repo audits, the normal pattern is to delegate at least one bounded discovery/evidence task before Pro review. Skip only when the context pack/prior output already gives enough evidence or the request is tiny; say so briefly in your notes.",
    "Do not ask cheap delegates to make broad architectural judgments, final risk calls, or unsupported currentness claims.",
    "If web/package/security currentness evidence matters, delegate that exact evidence-gathering task to an available cheap worker. Do not ask local workers, if configured, to run broad tests/builds/Playwright or certify final correctness. Use Pro MCP calls yourself only when cheap evidence is missing, contradictory, or too important to trust without confirmation.",
    "Return concise orchestrator notes: repo areas inspected, delegate results used, evidence still missing, likely risk areas, and recommended focus for the independent reviewers.",
    "Do not include AI_DEV_TEAM_REVIEW_STATUS. The reviewer roles will provide the status."
  ].join("\n");
}

function reviewSynthesisFocus(review: { status: "clean" | "needs_fix" | "unknown"; summary: string }): string {
  return [
    `Combined reviewer status: ${review.status}`,
    "Independent reviewer outputs:",
    review.summary.slice(0, 24000),
    "Write the final report for Slack and the web UI. The first 8-12 lines must be useful even if Slack truncates the rest.",
    "Start with Result and Key findings, not metadata, repo praise, reviewer names, worktree ids, or methodology.",
    "For needs_fix, the first lines must include the top findings as bullets with severity and evidence. Do not put a markdown table before the bullets.",
    "Avoid bold markdown because Slack and the web UI render markdown differently.",
    "Use this structure: Result, Key findings, Evidence checked, Recommended next actions, Residual risk.",
    "If the report is long, keep a short top summary first and put detail after it.",
    "End with exactly one status line: AI_DEV_TEAM_REVIEW_STATUS: clean or AI_DEV_TEAM_REVIEW_STATUS: needs_fix"
  ].join("\n\n");
}

function reviewCompletionReport(
  job: Job,
  review: { status: "clean" | "needs_fix" | "unknown"; summary: string },
  context: PipelineContext
): { summary: string; fullReport: string; slackSummary: string } {
  const fullReport = normalizeReviewReport(review.summary);
  const summary = conciseReviewSummary(fullReport, review.status);
  const slackSummary = [
    `Result: ${review.status}`,
    `Mode: ${job.mode}`,
    `Cost: $${context.metrics.totalCostUsd.toFixed(4)}; tokens ${context.metrics.inputTokens} in / ${context.metrics.outputTokens} out; delegates ${context.metrics.delegateCount}.`,
    "",
    summary
  ].join("\n").slice(0, 3800);
  return { summary, fullReport, slackSummary };
}

function normalizeReviewReport(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .replace(/AI_DEV_TEAM_REVIEW_STATUS:\s*(clean|needs[_ -]?fix)/ig, (match) => match.toUpperCase())
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .trim();
}

function conciseReviewSummary(report: string, status: string): string {
  const findings = markdownFindingLines(report, 10);
  if (findings.length) {
    return [
      `Review completed with status: ${status}.`,
      "Key findings:",
      ...findings.map((finding) => `- ${finding}`)
    ].join("\n").slice(0, 3000);
  }

  const cleaned = report
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() && !/^AI_DEV_TEAM_REVIEW_STATUS:/i.test(line.trim()));
  const findingStart = cleaned.findIndex((line) => /^(result|summary|key findings|findings|top findings|recommended next actions|residual risk)\b/i.test(line.replace(/^#+\s*/, "")));
  const useful = (findingStart > 0 ? cleaned.slice(findingStart) : cleaned)
    .filter((line) => !/^[-*]\s*(repository|worktree|reviewed|reviewers)\b/i.test(line))
    .slice(0, 18)
    .join("\n")
    .trim();
  const fallback = `Review completed with status: ${status}. Open the web UI for the full report.`;
  return (useful || fallback).slice(0, 3000);
}

function markdownFindingLines(report: string, maxLines: number): string[] {
  const output: string[] = [];
  for (const rawLine of report.split("\n")) {
    const cells = markdownTableCells(rawLine);
    if (cells.length < 3) continue;
    if (cells[0] === "#" || cells.some(isMarkdownTableSeparator)) continue;

    let finding = "";
    let severity = "";
    let evidence = "";
    if (cells.length >= 4 && /^\d+$/.test(cells[0]) && cells[1].toLowerCase() !== "finding") {
      finding = cells[1];
      severity = cells[2];
      evidence = cells[3];
    } else if (cells[0].toLowerCase() !== "finding") {
      finding = cells[0];
      severity = cells[1];
      evidence = cells[2];
    }
    if (!finding || ["finding", "issue", "risk"].includes(finding.toLowerCase())) continue;

    const severityLabel = /^(critical|high|medium|low|info|warning)\b/i.test(severity) ? severity.toUpperCase() : "";
    const prefix = severityLabel ? `${severityLabel}: ${finding}` : finding;
    output.push(`${prefix}${evidence && !["evidence", "notes", "assessment"].includes(evidence.toLowerCase()) ? ` - ${evidence}` : ""}`.slice(0, 300));
    if (output.length >= maxLines) return output;
  }
  return output;
}

function markdownTableCells(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return [];
  return trimmed.slice(1, -1).split("|").map(cleanMarkdownCell);
}

function cleanMarkdownCell(value: string): string {
  return value
    .trim()
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/^#+\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isMarkdownTableSeparator(value: string): boolean {
  return /^:?-{2,}:?$/.test(value.replace(/\s/g, ""));
}

function orchestratorInstructions(config: AppConfig): string {
  const exampleAgent = config.workflow.delegateAgents[0] ?? "worker-id";
  return [
    "You are the orchestrator. You own the session outcome and integration of any delegate work.",
    "For build sessions, default to YOLO execution inside the mounted workspace: inspect, edit, run commands, and fix issues without asking for tool approval.",
    "For review or plan-only sessions, do not edit files unless the task explicitly asks for edits. Produce a human-facing artifact rather than instructions to a builder.",
    "You may create local branches and commits when appropriate, but do not run git push, gh auth, gh pr, gh api, GitHub/Gitea API publishing calls, credential helpers, or token/env inspection. The runner may publish verified changes only for an explicitly selected, registered GitHub workspace. Root-scoped changes require manual review and publication.",
    externalActionInstructions(config),
    "If the delegate tool is available, use it to spawn worker agents and wait for their summaries before integrating their results.",
    "Use delegation as the normal economical first move for bounded discovery, repo inventory, log inspection, package/web evidence, mechanical edits, and simple isolated changes. Use configured cheap workers before spending Pro attention on broad searching.",
    "Keep final design choices, risky edits, integration, and judgment in this Pro role. Do not ask cheap workers to own architecture or final correctness.",
    "If prior output contains `SCOUT_SYNTHESIS`, treat it as evidence to validate, not a command to blindly follow. When it names competing fix candidates or hidden-test risks, either run the distinguishing check or implement focused coverage for the broader plausible risk; do not discard an edge case just because a narrower patch fixes the visible repro.",
    "For API/format/parser/serializer fixes, check paired surfaces before declaring done: read/write, parse/serialize, encode/decode, round-trip, default and explicit options, and adjacent class-level offsets or metadata propagation. Hidden tests often exercise the inverse path even when the prompt shows only one direction.",
    "Do not ask local workers, if configured, to run or certify builds, typechecks, test suites, Playwright/e2e, or final verification. They may inspect commands/logs and make bounded edits; runner-observed verification is the source of truth.",
    "If the delegate tool is not available, include an exact delegation block in your final answer:",
    "AI_DEV_TEAM_DELEGATIONS:",
    "```json",
    "[",
    `  { "agent": "${exampleAgent}", "task": "Concrete task for the worker", "reason": "Why this agent is a fit" }`,
    "]",
    "```",
    `Only use these delegate agent ids: ${config.workflow.delegateAgents.join(", ") || "(none)"}.`,
    "Skip delegation only when the task is tiny, already fully covered by retrieved context/prior output, or delegation would be slower/noisier than doing the bounded check yourself. Do not skip just because you are capable of doing it in Pro context. After delegates return, integrate their work and continue.",
    patchTournamentRequestInstructions(config),
    frontierEscalationInstructions()
  ].filter(Boolean).join("\n");
}

function patchTournamentRequestInstructions(config: AppConfig): string {
  const candidateRoles = patchTournamentCandidateRoles(config);
  if (config.workflow.build?.mode !== "model_triggered" || !candidateRoles.length) return "";
  const execution = candidateExecutionMode(config);
  if (execution === "adaptive") {
    return [
      "You have optional independent candidate patch solvers available, but they are not launched before your first implementation pass.",
      "Use the candidate request line only when you are genuinely stuck, the patch depends on a meaningful guess, there are competing plausible root causes, or independent model-family diversity is likely to catch hidden-test risk.",
      "Do not request candidates for typos, docs-only changes, mechanical edits, small deterministic fixes, or when targeted local checks give high confidence.",
      "Candidate solvers run in exactly two cases: you request them with the line below, or runner-observed deterministic verification fails later and the runner launches them automatically during the repair pass. A patch that passes verification is kept as-is.",
      `Available candidate roles, in cost-preferred order: ${candidateRoles.join(", ")}.`,
      "If needed, include exactly this line in your final implementation summary:",
      "AI_DEV_TEAM_PATCH_TOURNAMENT_REQUESTED: yes - <short reason>",
      "Optionally add `AI_DEV_TEAM_PATCH_TOURNAMENT_CANDIDATES: 1` or `AI_DEV_TEAM_PATCH_TOURNAMENT_CANDIDATES: 2`; default to 1 for localized ambiguity and 2 for broader risk.",
      "Otherwise omit those lines entirely."
    ].join("\n");
  }
  return [
    "During an implementation pass only, you may autonomously request independent candidate patches when the task is hard enough to justify the extra cost.",
    "Request candidates for ambiguous root causes, competing plausible fixes, hidden-test risk, weak or missing tests, security/auth/billing/data/concurrency risk, broad refactors, or when your patch relies on a meaningful guess.",
    "Do not request candidates for typos, docs-only changes, mechanical edits, small deterministic fixes, or when targeted local checks give high confidence.",
    `Available candidate roles, in cost-preferred order: ${candidateRoles.join(", ")}.`,
    "If needed, include exactly this line in your final implementation summary:",
    "AI_DEV_TEAM_PATCH_TOURNAMENT_REQUESTED: yes - <short reason>",
    "Optionally add `AI_DEV_TEAM_PATCH_TOURNAMENT_CANDIDATES: 1` or `AI_DEV_TEAM_PATCH_TOURNAMENT_CANDIDATES: 2`; default to 1 for localized ambiguity and 2 for broader risk.",
    "Otherwise omit those lines entirely."
  ].join("\n");
}

function frontierEscalationInstructions(): string {
  return [
    "Expensive frontier models such as GPT and Opus are last-resort escalation gates, not part of the normal flow.",
    "Do not request frontier escalation just to get a second opinion. Prefer configured cheap workers, targeted tests, and user clarification first.",
    "Only if you are genuinely stuck or the change is high-risk and ambiguous in a way cheap agents cannot resolve, include exactly one line:",
    "FRONTIER_ESCALATION_REQUESTED: <one sentence reason>",
    "Otherwise omit that line entirely."
  ].join("\n");
}

function externalActionInstructions(config: AppConfig): string {
  const gated = config.externalActions.requireApproval.join(", ") || "(none)";
  const autonomous = config.externalActions.allowAutonomous.join(", ") || "(none)";
  return [
    `Autonomous external actions allowed by policy: ${autonomous}.`,
    `External actions requiring explicit approval before execution: ${gated}.`,
    "Publishing is runner-owned: commit locally and let the platform publish after the quality gate. Do not use git push, gh, provider API calls, credential helpers, or token/env inspection to publish.",
    "Ask for user input when product intent, credentials, or a gated external action is unclear. Never merge, deploy, spend money, or expose public surfaces unless the run has an explicit approval for that action."
  ].join("\n");
}

function reviewerInstructions(config: AppConfig): string {
  const delegates = config.workflow.delegateAgents.join(", ") || "(none)";
  return [
    "Review the current repository state and recent agent notes. Use a code-review stance: prioritize bugs, regressions, missing tests, security, and maintainability.",
    config.workflow.tester ? "The final deterministic verification step should appear in the prior output. Treat missing, failed, or weak test evidence as a review finding." : "",
    "Do not edit files. If issues remain, describe concrete fixes for the orchestrator.",
    "If prior output contains `SCOUT_SYNTHESIS`, check whether the current diff covers its named hidden-test risks, edge cases, and scout disagreements. Mark `needs_fix` when a plausible broader risk was identified but neither tested nor handled.",
    "If prior output contains `SCOUT_SYNTHESIS`, include exactly one line before the final review status: AI_DEV_TEAM_SCOUT_COVERAGE: covered, partial, or not_applicable.",
    "For API/format/parser/serializer changes, review paired behavior and round-trip paths as hidden-test surfaces. A patch that fixes write/output but leaves read/parse offsets, metadata propagation, or inverse behavior inconsistent should be `needs_fix` even if the prompt's visible repro passes.",
    `If the delegate tool is available, use these delegate ids only: ${delegates}.`,
    "Use cheap delegates for bounded evidence gathering when it improves cost or coverage: file/test inventory, config checks, summarizing long logs/files, package/web evidence, and targeted second checks. Keep the final review verdict and risk judgment yourself.",
    "Do not ask local workers, if configured, to run or certify builds, typechecks, test suites, Playwright/e2e, or final verification. Treat runner-observed deterministic verification as the only green signal.",
    "Prefer cheap delegate evidence already present in prior output. If no cited evidence exists and a current external package/security/version fact materially affects the review, use a cheap delegate or MCP web_research when available, otherwise label the claim as needing external verification.",
    frontierEscalationInstructions(),
    "End your response with exactly one status line:",
    "AI_DEV_TEAM_REVIEW_STATUS: clean",
    "or",
    "AI_DEV_TEAM_REVIEW_STATUS: needs_fix"
  ].filter(Boolean).join("\n");
}

function frontierGateDecision(config: AppConfig, context: PipelineContext, subject: "plan" | "final_review", extraSummary = ""): { shouldRun: boolean; reason: string } {
  const mode = config.workflow.frontierGate ?? "off";
  if (mode === "off") return { shouldRun: false, reason: "frontier_gate_off" };
  if (mode === "required") return { shouldRun: true, reason: "required_profile" };
  const request = frontierEscalationRequest(context, subject, extraSummary);
  return request
    ? { shouldRun: true, reason: request }
    : { shouldRun: false, reason: "no_frontier_escalation_request" };
}

function frontierEscalationRequest(context: PipelineContext, subject: "plan" | "final_review", extraSummary: string): string | null {
  const relevant = context.history
    .filter((item) => subject === "plan" ? item.purpose.startsWith("planning") : item.purpose.includes("review"))
    .slice(-8)
    .map((item) => item.summary);
  if (extraSummary) relevant.push(extraSummary);
  for (const summary of relevant.reverse()) {
    const match = summary.match(/FRONTIER_ESCALATION_REQUESTED:\s*(.+)/i);
    const reason = match?.[1]?.trim();
    if (reason && !/^(no|none|not needed|false)\b/i.test(reason)) return reason.slice(0, 500);
  }
  return null;
}

function gateInstructions(subject: "plan" | "final review"): string {
  return [
    `You are a small-token frontier ${subject} gate.`,
    "Do not redo all implementation work. Inspect the compressed artifact for missing assumptions, unsafe shortcuts, untested risky paths, security issues, and unclear acceptance criteria.",
    "Return concise feedback. If the artifact is good enough to proceed, approve it. If it needs another loop, explain the minimum required revision.",
    "End your response with exactly one status line:",
    "AI_DEV_TEAM_GATE_STATUS: approved",
    "or",
    "AI_DEV_TEAM_GATE_STATUS: needs_revision"
  ].join("\n");
}

function combineReviewResults(reviews: Array<{ role: RoleId; status: "clean" | "needs_fix" | "unknown"; summary: string }>): { status: "clean" | "needs_fix" | "unknown"; summary: string } {
  const status = reviews.some((review) => review.status === "needs_fix")
    ? "needs_fix"
    : reviews.some((review) => review.status === "unknown")
      ? "unknown"
      : "clean";
  return {
    status,
    summary: reviews.map((review) => `## ${review.role} (${review.status})\n${review.summary}`).join("\n\n")
  };
}

function combineAdvisoryReviewResults(
  primary: { role: RoleId; status: "clean" | "needs_fix" | "unknown"; summary: string },
  partner: { role: RoleId; status: "clean" | "needs_fix" | "unknown"; summary: string },
  advisory?: { decision: "accepted" | "partially_accepted" | "ignored" | "unknown"; summary: string }
): { status: "clean" | "needs_fix" | "unknown"; summary: string } {
  let status = primary.status;
  if (primary.status === "clean" && partner.status === "needs_fix" && advisory) {
    status = advisory.decision === "ignored" ? "clean" : "needs_fix";
  }
  const parts = [
    `## ${primary.role} (${primary.status}, primary)\n${primary.summary}`,
    `## ${partner.role} (${partner.status}, advisory)\n${partner.summary}`,
    advisory ? `## advisory integration (${advisory.decision})\n${advisory.summary}` : ""
  ].filter(Boolean);
  return { status, summary: parts.join("\n\n") };
}

function reviewOutputProblem(summary: string, role: RoleId): string | null {
  const trimmed = summary.trim();
  if (!trimmed) return "empty_output";
  if (new RegExp(`^${escapeRegExp(role)}\\s+completed\\.?$`, "i").test(trimmed)) return "generic_completion_only";
  if (parseReviewStatus(trimmed) === "unknown") return "missing_review_status";
  return null;
}

export function parseReviewStatus(summary: string): "clean" | "needs_fix" | "unknown" {
  const match = summary.match(/AI_DEV_TEAM_REVIEW_STATUS:\s*(clean|needs[_ -]?fix)/i);
  if (!match) return "unknown";
  return match[1].toLowerCase() === "clean" ? "clean" : "needs_fix";
}

export function parseScoutCoverage(summary: string): ScoutCoverage {
  const match = summary.match(/AI_DEV_TEAM_SCOUT_COVERAGE:\s*(covered|partial|not[_ -]?applicable)/i);
  const value = match?.[1]?.toLowerCase().replace(/[-\s]+/g, "_");
  if (value === "covered" || value === "partial" || value === "not_applicable") return value;
  return "unknown";
}

export function parseAdvisoryReviewDecision(summary: string): "accepted" | "partially_accepted" | "ignored" | "unknown" {
  const match = summary.match(/AI_DEV_TEAM_ADVISORY_REVIEW_DECISION:\s*(accepted|accept|partially[_ -]?accepted|partial|ignored|ignore|rejected|reject)/i);
  const value = match?.[1]?.toLowerCase().replace(/[-\s]+/g, "_");
  if (!value) return "unknown";
  if (value === "accepted" || value === "accept") return "accepted";
  if (value === "partially_accepted" || value === "partial") return "partially_accepted";
  if (value === "ignored" || value === "ignore" || value === "rejected" || value === "reject") return "ignored";
  return "unknown";
}

export type PatchTournamentDecision =
  | { kind: "primary" }
  | { kind: "candidate"; role: RoleId }
  | { kind: "hybrid" }
  | { kind: "reject" }
  | { kind: "unknown" };

export function parsePatchTournamentDecision(summary: string, candidateRoles: RoleId[]): PatchTournamentDecision {
  const match = summary.match(/AI_DEV_TEAM_TOURNAMENT_DECISION:\s*(primary|hybrid|reject|rejected|candidate\s*:\s*([a-zA-Z0-9_.:@/-]+))/i);
  if (!match) return { kind: "unknown" };
  const value = match[1].toLowerCase().replace(/\s+/g, "");
  if (value === "primary") return { kind: "primary" };
  if (value === "hybrid") return { kind: "hybrid" };
  if (value === "reject" || value === "rejected") return { kind: "reject" };
  const role = match[2]?.trim();
  if (role && candidateRoles.includes(role)) return { kind: "candidate", role };
  return { kind: "unknown" };
}

export interface PatchTournamentRequest {
  requested: boolean;
  reason: string | null;
  candidateLimit: number | null;
}

export function parsePatchTournamentRequest(summary: string): PatchTournamentRequest {
  const match = summary.match(/AI_DEV_TEAM_PATCH_TOURNAMENT_REQUESTED:\s*([^\n]+)/i);
  const candidateLimit = parsePatchTournamentCandidateLimit(summary);
  if (!match) return { requested: false, reason: null, candidateLimit };
  const value = match[1].trim();
  if (!value || /^(no|none|not needed|false|0)\b/i.test(value)) {
    return { requested: false, reason: null, candidateLimit };
  }
  const reason = value
    .replace(/^(yes|true|needed|request(?:ed)?|1)\b\s*[-:,.]?\s*/i, "")
    .trim();
  return { requested: true, reason: reason || value, candidateLimit };
}

function parsePatchTournamentCandidateLimit(summary: string): number | null {
  const match = summary.match(/AI_DEV_TEAM_PATCH_TOURNAMENT_CANDIDATES:\s*(\d+)/i);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(parsed, 4);
}

function formatPatchTournamentDecision(decision: PatchTournamentDecision): string {
  return decision.kind === "candidate" ? `candidate:${decision.role}` : decision.kind;
}

export function parseGateStatus(summary: string): "approved" | "needs_revision" | "unknown" {
  const match = summary.match(/AI_DEV_TEAM_GATE_STATUS:\s*(approved|needs[_ -]?revision|needs[_ -]?fix|clean)/i);
  if (!match) return "unknown";
  const value = match[1].toLowerCase();
  return value === "approved" || value === "clean" ? "approved" : "needs_revision";
}

export function parseDelegationRequests(summary: string, allowedAgents: RoleId[], maxDelegations: number): DelegationRequest[] {
  const marker = summary.search(/AI_DEV_TEAM_DELEGATIONS:/i);
  if (marker === -1) return [];
  const afterMarker = summary.slice(marker);
  const fenced = afterMarker.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (!fenced) return [];
  try {
    const parsed = JSON.parse(fenced[1]) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => normalizeDelegation(item))
      .filter((item): item is DelegationRequest => Boolean(item))
      .filter((item) => allowedAgents.includes(item.agent))
      .slice(0, maxDelegations);
  } catch {
    return [];
  }
}

function normalizeDelegation(value: unknown): DelegationRequest | null {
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
