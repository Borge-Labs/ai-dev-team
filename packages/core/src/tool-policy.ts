import type { EngineEvent } from "./types.js";

export type ToolPolicyAction = "allow" | "warn" | "block";

export type ToolPolicyCategory =
  | "read_only"
  | "workspace_write"
  | "dependency_change"
  | "network"
  | "secret_touching"
  | "destructive"
  | "release"
  | "unknown";

export interface ToolPolicyDecision {
  action: ToolPolicyAction;
  category: ToolPolicyCategory;
  reason: string;
  toolName: string | null;
  command: string | null;
}

export interface ToolPolicyInput {
  eventType?: string;
  message?: string;
  toolName?: string | null;
  command?: string | null;
  payload?: Record<string, unknown>;
  workspacePath?: string | null;
}

export function evaluateEngineEventToolPolicy(event: EngineEvent, options: { workspacePath?: string | null } = {}): ToolPolicyDecision | null {
  if (event.type !== "tool.start" && event.type !== "mcp.tool.started") return null;
  const payload = event.payload ?? {};
  return evaluateToolPolicyInput({
    eventType: event.type,
    message: event.message,
    toolName: firstString(payload, ["toolName", "name", "tool"]) ?? null,
    command: commandFromPayload(payload),
    payload,
    workspacePath: options.workspacePath
  });
}

export function evaluateToolPolicyInput(input: ToolPolicyInput): ToolPolicyDecision | null {
  const payload = input.payload ?? {};
  const toolName = input.toolName ?? firstString(payload, ["toolName", "name", "tool"]) ?? null;
  const command = input.command ?? commandFromPayload(payload);
  const delegatePolicy = evaluateDelegateToolPolicy(toolName, payload);
  if (delegatePolicy) return delegatePolicy;
  if (isWorkspaceWriteTool(toolName) && !command) {
    return {
      action: "allow",
      category: "workspace_write",
      reason: "Tool policy allowed a workspace write tool call",
      toolName,
      command
    };
  }
  const haystack = command
    ? [toolName, command].filter(Boolean).join("\n").toLowerCase()
    : [input.message, toolName, compactJson(payload)].filter(Boolean).join("\n").toLowerCase();
  const workspacePath = input.workspacePath ?? firstString(payload, ["workspacePath", "cwd"]) ?? null;
  const generatedCleanup = isGeneratedWorkspaceCleanupCommand(command, workspacePath);

  // Like the secret-COMMAND detector below, the destructive/release detectors only make sense for an
  // actual shell command. Without one, `haystack` is the tool-call JSON (a grep PATTERN, a read PATH),
  // and these keyword regexes mis-fire - e.g. a `grep "setInterval|shutdown|cleanup"` looking for
  // shutdown handlers trips `shutdown`, hard-failing the job. A read/grep of a real secret FILE is
  // still caught by isSecretToolAccess (which inspects the file target, not a command string).
  if (Boolean(command) && isExternalDestructiveCommand(haystack)) {
    return {
      action: "block",
      category: "destructive",
      reason: "Tool policy blocked a destructive command (database/host)",
      toolName,
      command
    };
  }
  if (Boolean(command) && isFilesystemDestructiveCommand(haystack) && !generatedCleanup) {
    const sandboxed = isSandboxedToolPolicy();
    return {
      action: sandboxed ? "warn" : "block",
      category: "destructive",
      reason: sandboxed
        ? "Sandboxed runner: destructive filesystem command allowed (warn-only)"
        : "Tool policy blocked a destructive command",
      toolName,
      command
    };
  }
  if (Boolean(command) && isReleaseCommand(haystack)) {
    return {
      action: "block",
      category: "release",
      reason: "Tool policy blocked a release/deploy/publish command",
      toolName,
      command
    };
  }
  if (
    isSecretToolAccess(toolName, payload)
    // Only run the secret-COMMAND detectors when there is an actual command. Otherwise the JSON of
    // a benign tool call lands in `haystack` and trips them - e.g. a `grep` whose search pattern is
    // "password|secret|env" over source code (the `|env` even looks like a bare `env` dump). That
    // false positive hard-failed real builds. A grep/read of an actual secret FILE is still caught
    // above by isSecretToolAccess (which inspects the file target, not the search pattern).
    || (Boolean(command) && !isSafeSecretFilenameInventoryCommand(command) && !isSafeRuntimeToolInventoryCommand(command) && isSecretTouchingCommand(haystack))
  ) {
    return {
      action: "block",
      category: "secret_touching",
      reason: "Tool policy blocked a command that may expose secrets",
      toolName,
      command
    };
  }
  if (isDependencyCommand(haystack)) {
    return {
      action: "warn",
      category: "dependency_change",
      reason: "Tool policy observed a dependency-changing command",
      toolName,
      command
    };
  }
  if (generatedCleanup) {
    return {
      action: "warn",
      category: "workspace_write",
      reason: "Tool policy observed generated workspace cleanup",
      toolName,
      command
    };
  }
  if (isNetworkCommand(haystack) || input.eventType === "mcp.tool.started") {
    return {
      action: "warn",
      category: "network",
      reason: "Tool policy observed a network or external tool command",
      toolName,
      command
    };
  }
  if (isWorkspaceWriteCommand(haystack)) {
    return {
      action: "allow",
      category: "workspace_write",
      reason: "Tool policy allowed a workspace write command",
      toolName,
      command
    };
  }
  if (isReadOnlyCommand(haystack)) {
    return {
      action: "allow",
      category: "read_only",
      reason: "Tool policy allowed a read-only command",
      toolName,
      command
    };
  }
  return {
    action: "allow",
    category: "unknown",
    reason: "Tool policy allowed an unclassified tool command",
    toolName,
    command
  };
}

function evaluateDelegateToolPolicy(toolName: string | null, payload: Record<string, unknown>): ToolPolicyDecision | null {
  if (toolName?.toLowerCase() !== "delegate") return null;
  const commands = delegateCommandStrings(payload);
  let warning: ToolPolicyDecision | null = null;
  let category: ToolPolicyCategory = commands.length ? "read_only" : "unknown";
  const command = commands.join("\n").slice(0, 2000) || null;

  for (const candidate of commands) {
    const haystack = candidate.toLowerCase();
    const generatedCleanup = isGeneratedWorkspaceCleanupCommand(candidate);
    if (isExternalDestructiveCommand(haystack)) {
      return {
        action: "block",
        category: "destructive",
        reason: "Tool policy blocked a destructive delegated command (database/host)",
        toolName,
        command: candidate
      };
    }
    if (isFilesystemDestructiveCommand(haystack) && !generatedCleanup && !isSandboxedToolPolicy()) {
      return {
        action: "block",
        category: "destructive",
        reason: "Tool policy blocked a destructive delegated command",
        toolName,
        command: candidate
      };
    }
    if (isReleaseCommand(haystack)) {
      return {
        action: "block",
        category: "release",
        reason: "Tool policy blocked a release/deploy/publish delegated command",
        toolName,
        command: candidate
      };
    }
    if (!isSafeSecretFilenameInventoryCommand(candidate) && !isSafeRuntimeToolInventoryCommand(candidate) && isSecretTouchingCommand(haystack)) {
      return {
        action: "block",
        category: "secret_touching",
        reason: "Tool policy blocked a delegated command that may expose secrets",
        toolName,
        command: candidate
      };
    }
    if (isDependencyCommand(haystack)) {
      warning = warning ?? {
        action: "warn",
        category: "dependency_change",
        reason: "Tool policy observed a dependency-changing delegated command",
        toolName,
        command: candidate
      };
    } else if (generatedCleanup) {
      warning = warning ?? {
        action: "warn",
        category: "workspace_write",
        reason: "Tool policy observed generated delegated workspace cleanup",
        toolName,
        command: candidate
      };
    } else if (isNetworkCommand(haystack)) {
      warning = warning ?? {
        action: "warn",
        category: "network",
        reason: "Tool policy observed a network delegated command",
        toolName,
        command: candidate
      };
    } else if (isWorkspaceWriteCommand(haystack)) {
      category = category === "read_only" ? "workspace_write" : category;
    }
  }

  if (warning) return warning;
  return {
    action: "allow",
    category,
    reason: commands.length
      ? "Tool policy allowed read-only or workspace-scoped delegated commands"
      : "Tool policy allowed an unclassified delegate request",
    toolName,
    command
  };
}

function delegateCommandStrings(payload: Record<string, unknown>): string[] {
  const tasks = delegateTaskStrings(payload);
  const commands: string[] = [];
  for (const task of tasks) {
    for (const command of commandLikeSnippets(task)) {
      commands.push(command);
    }
  }
  return commands;
}

function delegateTaskStrings(value: unknown, depth = 0): string[] {
  if (depth > 6 || value === null || value === undefined) return [];
  if (typeof value === "string") return [];
  if (Array.isArray(value)) return value.flatMap((item) => delegateTaskStrings(item, depth + 1));
  if (typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const task = firstString(record, ["command", "cmd", "script", "task", "instruction"]);
  const current = task ? [task] : [];
  return [
    ...current,
    ...["input", "args", "arguments", "parameters", "tasks"].flatMap((key) => delegateTaskStrings(record[key], depth + 1))
  ];
}

function commandLikeSnippets(text: string): string[] {
  const snippets = new Set<string>();
  const direct = text.trim();
  if (looksLikeCommand(direct)) snippets.add(direct);

  const markerPattern = /\b(?:run|then|do|command)\s*:\s*([^.\n]+)/gi;
  for (const match of text.matchAll(markerPattern)) {
    const snippet = stripCommandTrailingInstruction(match[1]?.trim() ?? "");
    if (looksLikeCommand(snippet)) snippets.add(snippet);
  }

  for (const line of text.split(/\r?\n/)) {
    const clean = stripCommandTrailingInstruction(line.replace(/^[-*]\s*/, "").trim());
    if (looksLikeCommand(clean)) snippets.add(clean);
  }

  return [...snippets];
}

function stripCommandTrailingInstruction(value: string): string {
  return value
    .replace(/\s+(?:and|then)\s+(?:report|count|list|check|also|summari[sz]e)\b.*$/i, "")
    .replace(/\s+These are\b.*$/i, "")
    .trim();
}

export function commandFromPayload(payload: Record<string, unknown>): string | null {
  const direct = firstString(payload, ["command", "cmd", "script"]);
  if (direct) return direct;
  return findCommandString(payload, 0);
}

function firstString(payload: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function isWorkspaceWriteTool(toolName: string | null): boolean {
  const normalized = toolName?.toLowerCase();
  return normalized === "write" || normalized === "edit";
}

function findCommandString(value: unknown, depth: number): string | null {
  if (depth > 5 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return looksLikeCommand(trimmed) ? trimmed : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findCommandString(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  for (const key of ["command", "cmd", "script"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const key of ["input", "args", "arguments", "parameters"]) {
    const found = findCommandString(record[key], depth + 1);
    if (found) return found;
  }
  return null;
}

function looksLikeCommand(value: string): boolean {
  return /^(bash|sh|zsh|fish|git|npm|pnpm|yarn|bun|node|python|python3|pip|uv|cargo|go|make|cmake|pytest|rg|grep|find|sed|awk|cat|ls|curl|wget|ssh|kubectl|helm|terraform|gh|rm|mv|cp|env|printenv)\b/i.test(value)
    || /[;&|]\s*(git|npm|pnpm|yarn|bun|python|pip|curl|wget|kubectl|helm|terraform|gh|rm)\b/i.test(value);
}

function compactJson(value: unknown): string {
  try {
    return JSON.stringify(value).slice(0, 4000);
  } catch {
    return "";
  }
}

// Filesystem-destructive: blast radius is the (disposable, regenerable) workspace. Allowed as warn-only
// in a sandboxed runner pod.
function isFilesystemDestructiveCommand(value: string): boolean {
  return /\brm\s+(-[a-z]*[rf][a-z]*|-.*\s-[a-z]*[rf][a-z]*)\b/.test(value)
    || /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*[fd][a-z]*)\b/.test(value);
}
// External-destructive: escapes the sandbox - hits the control-plane DB via $DATABASE_URL, or the
// host/volumes. ALWAYS blocked, even in sandboxed mode.
function isExternalDestructiveCommand(value: string): boolean {
  return /\b(drop\s+database|drop\s+schema|truncate\s+table|delete\s+from)\b/.test(value)
    || /\b(mkfs|dd\s+if=)\b/.test(value)
    // shutdown/reboot/halt/poweroff are also plain English ("graceful shutdown", a grep pattern
    // "…|shutdown|…"); only flag them in COMMAND position (line start / after ; & newline / after
    // sudo) so prose and search patterns mentioning them aren't treated as a host-shutdown command.
    || /(?:^|[\n;&]\s*|\bsudo\s+)(shutdown|reboot|halt|poweroff)\b/i.test(value);
}
function isDestructiveCommand(value: string): boolean {
  return isFilesystemDestructiveCommand(value) || isExternalDestructiveCommand(value);
}
// A sandboxed runner pod (disposable per-job workspace) gets YOLO on the filesystem; the DB / host /
// secret guards stay on. Default is fully guarded so the multi-tenant product stays safe.
function isSandboxedToolPolicy(): boolean {
  return (process.env.AI_DEV_TEAM_TOOL_POLICY ?? "").trim().toLowerCase() === "sandboxed";
}

function isGeneratedWorkspaceCleanupCommand(command: string | null, workspacePath: string | null = null): boolean {
  if (!command) return false;
  const value = command.toLowerCase();
  if (/\b(drop\s+database|drop\s+schema|truncate\s+table|delete\s+from)\b/.test(value)) return false;
  if (/\b(mkfs|dd\s+if=|shutdown|reboot)\b/.test(value)) return false;
  // `rm -rf` of regenerable build artifacts (node_modules, lockfiles, dist, caches - see
  // isAllowedGeneratedCleanupTarget) is safe in ANY workspace layout, so it must not depend on the
  // legacy worktrees/<uuid> path (the chat-first workspaceRoot model uses /workspaces/github/<repo>/...).
  // git reset --hard / git clean still require an isolated worktree context.
  const inWorktreeContext = isGeneratedCleanupWorktreeContext(value, workspacePath);

  const destructiveSegments = value
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .filter((segment) => isDestructiveCommand(segment));
  if (!destructiveSegments.length) return false;
  return destructiveSegments.every((segment) => {
    if (/\brm\s+/.test(segment) && /\s-[a-z]*[rf][a-z]*(?:\s|$)/.test(segment)) return isGeneratedCleanupRmSegment(segment);
    if (/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*[fd][a-z]*)\b/.test(segment)) return inWorktreeContext && isGeneratedCleanupGitSegment(segment);
    return false;
  });
}

function isGeneratedCleanupWorktreeContext(command: string, workspacePath: string | null): boolean {
  return isGeneratedCleanupWorktreeCd(command) || Boolean(workspacePath && isGeneratedCleanupWorktreePath(workspacePath.toLowerCase()));
}

function isGeneratedCleanupWorktreeCd(value: string): boolean {
  return /\bcd\s+\/workspaces\/github\/[a-z0-9_.-]+\/worktrees\/[0-9a-f-]{8,}(?:\s|$)/.test(value)
    || /\bcd\s+\/workspaces\/worktrees\/[0-9a-f-]{8,}\/subagents\/[a-z0-9_.-]+(?:\s|$)/.test(value);
}

function isGeneratedCleanupWorktreePath(value: string): boolean {
  return /^\/workspaces\/github\/[a-z0-9_.-]+\/worktrees\/[0-9a-f-]{8,}(?:\/|$)/.test(value)
    || /^\/workspaces\/worktrees\/[0-9a-f-]{8,}\/subagents\/[a-z0-9_.-]+(?:\/|$)/.test(value);
}

function isGeneratedCleanupGitSegment(segment: string): boolean {
  const clean = stripShellRedirects(segment).replace(/\s+/g, " ").trim();
  return /\bgit\s+reset\s+--hard(?:\s+(?:--\s+)?[a-z0-9][a-z0-9_./-]*)?$/.test(clean)
    || /\bgit\s+clean\s+-[a-z]*[fd][a-z]*(?:\s+(?:--\s+)?\.)?$/.test(clean);
}

function stripShellRedirects(value: string): string {
  return value.replace(/\s+\d?>&\d(?:\s|$).*$/g, "").replace(/\s+\d?>\S*(?:\s|$).*$/g, "");
}

function isGeneratedCleanupRmSegment(segment: string): boolean {
  const rmStart = segment.search(/\brm\s+/);
  if (rmStart < 0) return false;
  const args = segment.slice(rmStart).replace(/^\brm\s+/, "").trim();
  const targets = args
    .split(/\s+/)
    .filter(Boolean)
    .filter((arg) => !arg.startsWith("-"))
    .map(normalizeCleanupTarget);
  return targets.length > 0 && targets.every(isAllowedGeneratedCleanupTarget);
}

function normalizeCleanupTarget(value: string): string {
  return value
    .replace(/^['"]|['"]$/g, "")
    .replace(/\/+$/g, "")
    .replace(/^(\.\/)+/, "");
}

function isAllowedGeneratedCleanupTarget(target: string): boolean {
  if (target.startsWith("node_modules/")) {
    return !/[*?\\~$`]/.test(target) && !target.includes("..");
  }
  if (/[/*?\\~$`]/.test(target) || target.includes("..")) return false;

  const allowedTargets = new Set([
    ".astro",
    ".cache",
    ".next",
    ".nuxt",
    ".pytest_cache",
    ".ruff_cache",
    ".svelte-kit",
    ".turbo",
    ".vite",
    "build",
    "coverage",
    "dist",
    "node_modules",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb"
  ]);
  if (!allowedTargets.has(target)) return false;
  return true;
}

function isReleaseCommand(value: string): boolean {
  return /\b(terraform\s+apply|kubectl\s+(apply|delete|rollout|scale)|helm\s+(upgrade|install|delete|uninstall))\b/.test(value)
    || /\b(npm|pnpm|yarn)\s+publish\b/.test(value)
    || /\bgh\s+(api|pr\s+(create|edit|merge|close|reopen|ready|review))\b/.test(value)
    || /\bgit\s+push\b/.test(value);
}

// `env`/`printenv` that dumps the whole environment (which includes secrets), or reads a
// secret-named variable. A targeted read of a single non-secret variable - e.g.
// `printenv AI_DEV_TEAM_TOOL_POLICY` or `printenv PATH` - is NOT secret-touching.
function isEnvDumpOrSecretRead(value: string): boolean {
  const match = value.match(/(?:^|[\s;&|])(?:printenv|env)\b([^\n;&|]*)/i);
  if (!match) return false;
  // Drop shell redirections (e.g. `2>/dev/null`) so `printenv FOO 2>/dev/null` is still a
  // targeted read, not treated as a multi-token dump.
  const rest = match[1].replace(/\d*[<>]&?\d*\s*\S*/g, " ").trim();
  if (!rest) return true; // bare `env` / `printenv` (or piped) dumps the whole environment
  const words = rest.split(/\s+/).filter(Boolean);
  if (words.length === 1 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[0])) {
    return /(TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|AUTH)/i.test(words[0]);
  }
  // `env`/`printenv` followed by multiple PLAIN words is prose, not the command - e.g. a delegated
  // task "make sure the env var parsing handles…" or "Env values win over YAML when set". Real
  // env-command usage carries a VAR=VALUE assignment or a -flag (a bare/piped/redirected dump already
  // returned true above). Without those, treat it as prose, not an environment dump.
  return words.some((word) => word.includes("=") || word.startsWith("-"));
}

function isSecretTouchingCommand(value: string): boolean {
  return isEnvDumpOrSecretRead(value)
    || /\$[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY)[A-Z0-9_]*/i.test(value)
    || /\bgit\s+credential\s+(fill|approve|reject)\b/i.test(value)
    || /["']git["']\s*,\s*["']credential["']\s*,\s*["'](fill|approve|reject)["']/i.test(value)
    || /\bgh\s+auth\b/i.test(value)
    || /\bcredential\.helper\b/i.test(value)
    || /\bfields\s*\[\s*["']password["']\s*\]/i.test(value)
    || /\btoken\s*=\s*fields\s*\[\s*["']password["']\s*\]/i.test(value)
    || /\bauthorization\b[^\n]*(token|bearer|\$[A-Z0-9_]*|password|credential)/i.test(value)
    || /\b(cat|sed|less|more|awk)\b[^\n]*(\.env(?:\.[\w.-]+)?|id_rsa|id_ed25519|credentials?(?:\.[\w.-]+)?|secrets?(?:\.[\w.-]+)?|private[_-]?key(?:\.[\w.-]+)?)/i.test(value)
    || /\b(grep|rg)\b[^\n]*(?:\s|^)(\.env(?:\.[\w.-]+)?|id_rsa|id_ed25519|credentials?(?:\.[\w.-]+)?|secrets?(?:\.[\w.-]+)?|private[_-]?key(?:\.[\w.-]+)?)(?:\s|$)/i.test(value);
}

function isSafeSecretFilenameInventoryCommand(command: string | null): boolean {
  if (!command) return false;
  const value = command.toLowerCase();
  if (/(?:^|[\s;&|])(printenv|env)(?:\s|$)/.test(value)) return false;
  if (/\$[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY)[A-Z0-9_]*/i.test(command)) return false;
  if (/\bgit\s+credential\s+(fill|approve|reject)\b/i.test(command)) return false;
  if (/["']git["']\s*,\s*["']credential["']\s*,\s*["'](fill|approve|reject)["']/i.test(command)) return false;
  if (/\bgh\s+auth\s+token\b/i.test(command)) return false;
  if (/\bcredential\.helper\b/i.test(command)) return false;
  if (/\bfields\s*\[\s*["']password["']\s*\]/i.test(command)) return false;
  if (/\bauthorization\b[^\n]*(token|bearer|\$[A-Z0-9_]*|password|credential)/i.test(command)) return false;
  if (/\b(cat|sed|less|more|awk)\b/.test(value)) return false;
  if (/\b(xargs|tee)\b/.test(value) || /\bfind\b[^\n]*\s-exec\b/.test(value)) return false;
  if (!/(\.env|\.pem|\.key|id_rsa|id_ed25519|credentials?|secrets?|private[_-]?key|service.*account.*json)/i.test(value)) {
    return false;
  }
  return /\bgit\s+ls-files\b/.test(value)
    || /\bfind\b[^\n]*(?:\s-name\s|\s-iname\s|\s-path\s|\s-regex\s)/.test(value)
    || /\bls\b[^\n]*(\.env|\.pem|\.key|id_rsa|id_ed25519|credentials?|secrets?|private[_-]?key|service.*account.*json)/i.test(value);
}

function isSafeRuntimeToolInventoryCommand(command: string | null): boolean {
  if (!command) return false;
  if (/\$[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY)[A-Z0-9_]*/i.test(command)) return false;
  if (/\b(cat|sed|less|more|awk)\b[^\n]*(\.env(?:\.[\w.-]+)?|id_rsa|id_ed25519|credentials?(?:\.[\w.-]+)?|secrets?(?:\.[\w.-]+)?|private[_-]?key(?:\.[\w.-]+)?)/i.test(command)) return false;

  const segments = command.toLowerCase().split(/\s*(?:&&|;)\s*/).filter(Boolean);
  const envSegments = segments.filter((segment) => /(?:^|[\s|])(printenv|env)(?:\s|$)/.test(segment));
  if (!envSegments.length) return false;
  return envSegments.every((segment) =>
    /^(?:printenv|env)\s*\|\s*grep\b(?=[^\n]*\bplaywright\b)(?![^\n]*(token|secret|password|api[_-]?key|private[_-]?key|credential))/i.test(segment.trim())
  );
}

function isSecretToolAccess(toolName: string | null, payload: Record<string, unknown>): boolean {
  const normalizedTool = toolName?.toLowerCase();
  if (normalizedTool !== "read" && normalizedTool !== "grep") return false;
  return hasSecretTarget(payload);
}

function hasSecretTarget(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return isSecretTarget(value);
  if (Array.isArray(value)) return value.some(hasSecretTarget);
  if (typeof value !== "object") return false;
  return Object.values(value as Record<string, unknown>).some(hasSecretTarget);
}

function isSecretTarget(value: string): boolean {
  // .env.example / .env.sample / .env.template / .env.dist / .env.defaults are documentation templates
  // that list variable NAMES only (no values) and are meant to be read. Don't treat them as secret
  // files - real value-bearing env files (.env, .env.local, .env.production, ...) still match below.
  if (/(^|[/"'\s])\.env\.(example|sample|template|dist|defaults?)(?=$|[/"'\s])/i.test(value)) return false;
  // Source files named ABOUT secrets (secrets.test.ts, credentials.ts, auth-token.js, private-key.go)
  // are CODE, not secret-value files - reading them reveals source the agent is meant to work with,
  // not credentials. Real secret material lives in data/key files (.env, .pem, id_rsa, credentials.json).
  if (/\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|cs|kt|swift|c|cc|cpp|h|hpp|sh)$/i.test(value.trim())) return false;
  return /(^|[/"'\s])(\.env(?:\.[\w.-]+)?|id_rsa|id_ed25519|credentials?(?:\.[\w.-]+)?|secrets?(?:\.[\w.-]+)?|private[_-]?key(?:\.[\w.-]+)?)(?=$|[/"'\s])/i.test(value)
    || /\b(aws_secret_access_key|github_token|bot_token|openai_api_key|anthropic_api_key)\b/i.test(value);
}

function isDependencyCommand(value: string): boolean {
  return /\b(npm|pnpm|yarn|bun)\s+(install|add|remove|update)\b/.test(value)
    || /\b(pip|uv)\s+(install|add|remove)\b/.test(value)
    || /\bcargo\s+(add|install|update)\b/.test(value);
}

function isNetworkCommand(value: string): boolean {
  return /\b(curl|wget|ssh|scp|rsync|nc|ncat|telnet)\b/.test(value);
}

function isWorkspaceWriteCommand(value: string): boolean {
  return /\b(apply_patch|mv|cp|touch|mkdir|git\s+add|git\s+commit|npm\s+run|pnpm\s+run|yarn\s+run|bun\s+run)\b/.test(value);
}

function isReadOnlyCommand(value: string): boolean {
  return /\b(ls|cat|sed|awk|grep|rg|find|git\s+(status|diff|log|show|blame|grep)|pwd|wc|head|tail)\b/.test(value);
}
