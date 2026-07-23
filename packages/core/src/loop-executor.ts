import { execFile } from "node:child_process";
import { relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { LoopExecutorKind } from "./types.js";

const execFileAsync = promisify(execFile);

export interface ExecutedCommand {
  command: string;
  args: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface LoopRunArtifact {
  kind: string;
  path?: string;
  content?: string;
  metadata?: Record<string, unknown>;
}

export interface ExecutorPolicy {
  allowNetwork?: boolean;
  allowFullAccess?: boolean;
  allowExternalCommand?: boolean;
  sandboxMode?: "read-only" | "workspace-write" | "full-access";
  redactSecrets?: boolean;
}

export interface ExecutorInput {
  runId: string;
  repoPath: string;
  branchName: string;
  prompt: string;
  spec?: Record<string, unknown> | null;
  issue?: Record<string, unknown> | null;
  policy: ExecutorPolicy;
  env: Record<string, string>;
  timeoutMs: number;
}

export interface ExecutorResult {
  status: "succeeded" | "failed" | "blocked" | "needs_human";
  summary: string;
  changedFiles: string[];
  commandsRun: ExecutedCommand[];
  artifacts: LoopRunArtifact[];
  cost?: { totalUsd?: number; inputTokens?: number; outputTokens?: number };
  externalThreadId?: string;
  error?: string;
}

export interface ExecutorAdapter {
  kind: LoopExecutorKind;
  run(input: ExecutorInput): Promise<ExecutorResult>;
}

export class MockExecutorAdapter implements ExecutorAdapter {
  readonly kind = "mock" as const;

  async run(input: ExecutorInput): Promise<ExecutorResult> {
    return {
      status: "succeeded",
      summary: `Mock executor accepted ${input.runId} for ${input.branchName}.`,
      changedFiles: [],
      commandsRun: [],
      artifacts: [{ kind: "summary", content: redactSecrets(input.prompt.slice(0, 400)) }]
    };
  }
}

export class InternalExecutorAdapter implements ExecutorAdapter {
  readonly kind = "internal" as const;

  async run(_input: ExecutorInput): Promise<ExecutorResult> {
    return {
      status: "needs_human",
      summary: "Internal executor is handled by the normal AI Dev Team job pipeline for this ticket-driven run.",
      changedFiles: [],
      commandsRun: [],
      artifacts: []
    };
  }
}

export class ExternalCommandExecutorAdapter implements ExecutorAdapter {
  readonly kind = "external-command" as const;

  constructor(private readonly command: string, private readonly args: string[] = []) {}

  async run(input: ExecutorInput): Promise<ExecutorResult> {
    if (!input.policy.allowExternalCommand) {
      return {
        status: "blocked",
        summary: "External command executor is disabled by policy.",
        changedFiles: [],
        commandsRun: [],
        artifacts: [],
        error: "external_command_disabled"
      };
    }
    const repoPath = resolve(input.repoPath);
    const relativePath = relative(repoPath, repoPath);
    if (relativePath.startsWith("..")) {
      return {
        status: "blocked",
        summary: "External command executor must run inside the job workspace.",
        changedFiles: [],
        commandsRun: [],
        artifacts: [],
        error: "outside_workspace"
      };
    }
    const started = Date.now();
    try {
      const result = await execFileAsync(this.command, this.args, {
        cwd: repoPath,
        env: { ...process.env, ...input.env },
        timeout: input.timeoutMs,
        maxBuffer: 1024 * 1024
      });
      const command = {
        command: this.command,
        args: this.args,
        exitCode: 0,
        stdout: redactSecrets(String(result.stdout ?? "")),
        stderr: redactSecrets(String(result.stderr ?? "")),
        durationMs: Date.now() - started
      };
      return {
        status: "succeeded",
        summary: "External command completed successfully.",
        changedFiles: [],
        commandsRun: [command],
        artifacts: [{ kind: "stdout", content: command.stdout }]
      };
    } catch (error) {
      const err = error as { stdout?: unknown; stderr?: unknown; code?: unknown; message?: string };
      const command = {
        command: this.command,
        args: this.args,
        exitCode: typeof err.code === "number" ? err.code : null,
        stdout: redactSecrets(String(err.stdout ?? "")),
        stderr: redactSecrets(String(err.stderr ?? "")),
        durationMs: Date.now() - started
      };
      return {
        status: "failed",
        summary: "External command failed.",
        changedFiles: [],
        commandsRun: [command],
        artifacts: [{ kind: "stderr", content: command.stderr }],
        error: redactSecrets(err.message ?? "external command failed")
      };
    }
  }
}

export function executorAdapterForKind(
  kind: LoopExecutorKind,
  options: { externalCommand?: { command?: string; args?: string[] } } = {}
): ExecutorAdapter {
  if (kind === "mock") return new MockExecutorAdapter();
  if (kind === "internal") return new InternalExecutorAdapter();
  if (kind === "external-command") {
    if (!options.externalCommand?.command) throw new Error("external-command executor requires a command");
    return new ExternalCommandExecutorAdapter(options.externalCommand.command, options.externalCommand.args ?? []);
  }
  return {
    kind,
    async run(): Promise<ExecutorResult> {
      return {
        status: "needs_human",
        summary: `${kind} executor boundary is defined but not integrated in this build.`,
        changedFiles: [],
        commandsRun: [],
        artifacts: []
      };
    }
  };
}

export function redactSecrets(value: string): string {
  return value
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
      "[REDACTED]"
    )
    .replace(/\b[A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD)=([^\s]+)/gi, (match) => {
      const [name] = match.split("=", 1);
      return `${name}=[REDACTED]`;
    })
    .replace(/Bearer\s+[-._~+/A-Za-z0-9]+=*/gi, "Bearer [REDACTED]");
}
