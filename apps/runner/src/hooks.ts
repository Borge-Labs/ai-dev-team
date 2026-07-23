import { spawn } from "node:child_process";
import type { AppConfig, JobEvent, JobStore, WorkspaceConfig } from "@borge-labs/ai-dev-team-core";

export async function runHooksForEvent(store: JobStore, config: AppConfig, workspace: WorkspaceConfig, event: JobEvent): Promise<void> {
  const hooks = [...(config.hooks[event.type] ?? []), ...(config.hooks["*"] ?? [])];
  if (!hooks.length) return;

  for (const hook of hooks) {
    const started = await store.appendEvent({
      jobId: event.jobId,
      stepId: event.stepId,
      role: event.role,
      type: "hook.started",
      message: hook.command,
      payload: { eventType: event.type, failureMode: hook.failureMode }
    });
    const result = await runHookCommand(hook.command, workspace.path, hook.timeoutSeconds, {
      AI_DEV_TEAM_EVENT: event.type,
      AI_DEV_TEAM_JOB_ID: event.jobId,
      AI_DEV_TEAM_STEP_ID: event.stepId ?? "",
      AI_DEV_TEAM_ROLE: event.role ?? "",
      AI_DEV_TEAM_WORKSPACE: workspace.path,
      AI_DEV_TEAM_PAYLOAD_JSON: JSON.stringify(event.payload ?? {})
    });
    await store.appendEvent({
      jobId: event.jobId,
      stepId: event.stepId,
      role: event.role,
      type: result.ok ? "hook.completed" : "hook.failed",
      message: result.ok ? `Hook completed: ${hook.command}` : `Hook failed: ${hook.command}`,
      payload: {
        hookEventId: started.id,
        eventType: event.type,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        stdout: result.stdout.slice(-4000),
        stderr: result.stderr.slice(-4000)
      }
    });
    if (!result.ok && hook.failureMode === "fail") {
      throw new Error(`hook failed for ${event.type}: ${hook.command}`);
    }
  }
}

function runHookCommand(command: string, cwd: string, timeoutSeconds: number, env: Record<string, string>): Promise<{ ok: boolean; exitCode: number | null; timedOut: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutSeconds * 1000);
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: null, timedOut, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, exitCode: code, timedOut, stdout, stderr });
    });
  });
}
