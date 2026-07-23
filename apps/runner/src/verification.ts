import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { WorkspaceVerificationContainer } from "@borge-labs/ai-dev-team-core";
import { k8sVerifyConfigFromEnv, runK8sVerification, type K8sVerifyConfig } from "./k8s-verify.js";

const execFileAsync = promisify(execFile);

// Verification runs the repo's own test/build commands (e.g. `pnpm test`). Those tests must not see
// production credentials: a task's tests can otherwise reach the control-plane DB / live API (the
// DATABASE_URL / AI_DEV_TEAM_PUBLIC_URL handles are already deleted from process.env at runner startup,
// but model/Git secrets remain for the engine and publishing). Strip every credential-shaped var so
// the test process gets a clean env - a test that genuinely needs a secret should fail, not run
// against prod.
const SENSITIVE_ENV_NAME = /(SECRET|PASSWORD|TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|DATABASE_URL)/i;
export function verificationEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || SENSITIVE_ENV_NAME.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export interface VerificationCommand {
  label: string;
  command: string;
  args: string[];
  timeoutMs: number;
}

interface PackageJson {
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
}

export interface VerificationResult {
  command: VerificationCommand;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export class VerificationCommandError extends Error {
  /** Set when the process never executed (e.g. ENOENT/EACCES); exit codes are numeric, spawn codes are strings. */
  readonly spawnErrorCode: string | null;

  constructor(
    readonly command: VerificationCommand,
    readonly stdout: string,
    readonly stderr: string,
    readonly durationMs: number,
    cause: unknown
  ) {
    const spawnCode = (cause as { code?: unknown } | null)?.code;
    const spawnErrorCode = typeof spawnCode === "string" ? spawnCode : null;
    const output = [stdout, stderr].filter(Boolean).join("\n") || (spawnErrorCode ? String((cause as Error).message ?? spawnErrorCode) : "");
    super(`Deterministic verification failed: ${formatCommand(command)}\n${tail(output)}`);
    this.name = "VerificationCommandError";
    this.cause = cause;
    this.spawnErrorCode = spawnErrorCode;
    if (spawnErrorCode && !stdout && !stderr) {
      this.stderr = String((cause as Error).message ?? spawnErrorCode);
    }
  }
}

export interface PlannedVerificationOptions {
  /** Operator-declared commands from workspace config. When present they are authoritative. */
  configured?: VerificationCommand[];
  /** Current workspace diff, used to derive cheap targeted checks for non-Node projects. */
  workspaceDiff?: string | null;
  /** Container the commands will run in; its testStyle steers diff-derived command shape. */
  container?: WorkspaceVerificationContainer;
}

export async function plannedVerificationCommands(
  workspacePath: string,
  options: PlannedVerificationOptions = {}
): Promise<VerificationCommand[]> {
  if (options.configured?.length) return [...options.configured];
  const nodeCommands = await nodeVerificationCommands(workspacePath);
  if (nodeCommands.length) return nodeCommands;
  if (options.workspaceDiff?.trim()) {
    const testStyle = options.container?.testStyle ?? await diffDerivedTestStyle(workspacePath);
    return diffDerivedVerificationCommands([options.workspaceDiff], testStyle);
  }
  return [];
}

async function diffDerivedTestStyle(workspacePath: string): Promise<"pytest" | "django"> {
  if (await exists(join(workspacePath, "tests", "runtests.py")) && await exists(join(workspacePath, "django", "__init__.py"))) {
    return "django";
  }
  return "pytest";
}

async function nodeVerificationCommands(workspacePath: string): Promise<VerificationCommand[]> {
  const packageJsonPath = join(workspacePath, "package.json");
  if (!await exists(packageJsonPath)) return [];
  const pkg = JSON.parse(await readFile(packageJsonPath, "utf8")) as PackageJson;
  const scripts = pkg.scripts ?? {};
  const manager = await detectPackageManager(workspacePath);
  const commands: VerificationCommand[] = [];
  const usesPlaywright = await hasPlaywrightSignal(workspacePath, pkg);

  if (typeof scripts.build === "string") {
    commands.push(scriptCommand(manager, "build", 12 * 60_000));
  }
  if (typeof scripts.typecheck === "string") {
    commands.push(scriptCommand(manager, "typecheck", 8 * 60_000));
  }
  // Lint + unit tests are run with CI=1 (set in runVerificationCommand), so bare `vitest`/`jest`
  // scripts execute once instead of watching. Deriving these means a repo's own test suite is a
  // runner-observed gate, not something the model merely claims passed.
  if (typeof scripts.lint === "string") {
    commands.push(scriptCommand(manager, "lint", 8 * 60_000));
  }
  if (typeof scripts.test === "string") {
    commands.push(scriptCommand(manager, "test", 15 * 60_000));
  }
  const e2e = await e2eCommand(workspacePath, manager, scripts);
  if (e2e) {
    if (usesPlaywright && !await playwrightRuntimeAvailable()) {
      throw new Error(
        "Playwright E2E requires the opt-in browser runner image. " +
        "Set AI_DEV_TEAM_RUNNER_TARGET=browser and rebuild the runner; the default runtime does not install browsers or their OS libraries."
      );
    }
    commands.push(e2e);
  }
  if (!commands.length) return [];
  return [await installCommand(workspacePath, manager), ...commands];
}

/**
 * Cheap targeted checks derived from diffs, for projects without detectable build/test
 * scripts: syntax-compile every touched Python file and run pytest on touched test files.
 * Capped so a verification pass stays low-latency even on large repositories.
 */
export function diffDerivedVerificationCommands(
  diffs: Array<string | null | undefined>,
  testStyle: "pytest" | "django" = "pytest"
): VerificationCommand[] {
  const touchedFiles = touchedFilesFromDiffs(diffs);
  const pythonFiles = touchedFiles.filter((file) => file.endsWith(".py")).slice(0, 8);
  const pythonTestFiles = pythonFiles.filter(isPythonTestFile).slice(0, 2);
  const commands: VerificationCommand[] = [];
  if (pythonFiles.length) {
    commands.push(pythonModuleValidationCommand("py_compile", pythonFiles, "py_compile", 60_000));
  }
  if (testStyle === "django") {
    const labels = pythonTestFiles.map(djangoTestLabel).filter((label): label is string => Boolean(label));
    if (labels.length) {
      commands.push({
        label: `runtests:${labels.join(",")}`,
        command: "python",
        args: ["tests/runtests.py", "--parallel", "1", ...labels],
        timeoutMs: 600_000
      });
    }
  } else {
    for (const file of pythonTestFiles) {
      commands.push(pythonModuleValidationCommand(`pytest:${file}`, ["pytest", file], "pytest", 180_000));
    }
  }
  return commands.slice(0, 3);
}

/** tests/migrations/test_operations.py -> migrations.test_operations (django runtests.py labels). */
function djangoTestLabel(file: string): string | null {
  const match = file.match(/^tests\/(.+)\.py$/);
  if (!match) return null;
  return match[1].split("/").join(".");
}

function pythonModuleValidationCommand(label: string, moduleAndArgs: string[], moduleName: string, timeoutMs: number): VerificationCommand {
  return {
    label,
    command: "sh",
    args: [
      "-lc",
      `if command -v python >/dev/null 2>&1; then exec python -m ${moduleName} "$@"; else exec python3 -m ${moduleName} "$@"; fi`,
      label,
      ...moduleAndArgs.slice(moduleAndArgs[0] === moduleName ? 1 : 0)
    ],
    timeoutMs
  };
}

function touchedFilesFromDiffs(diffs: Array<string | null | undefined>): string[] {
  const files = new Set<string>();
  for (const diff of diffs) {
    if (!diff) continue;
    for (const line of diff.split("\n")) {
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (!match) continue;
      const file = normalizeTouchedFile(match[2]);
      if (file) files.add(file);
    }
  }
  return [...files].sort();
}

function normalizeTouchedFile(file: string | undefined): string | null {
  const normalized = (file ?? "").trim();
  if (!normalized || normalized.startsWith("/") || normalized.includes("\0")) return null;
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) return null;
  return normalized;
}

function isPythonTestFile(file: string): boolean {
  const name = file.split("/").pop() ?? file;
  return file.startsWith("tests/")
    || file.includes("/tests/")
    || /^test_.+\.py$/.test(name)
    || /_test\.py$/.test(name);
}

export async function runVerificationCommand(
  workspacePath: string,
  command: VerificationCommand,
  container?: WorkspaceVerificationContainer
): Promise<VerificationResult> {
  const startedAt = Date.now();
  // Isolated path: run inside a transient, secret-free sibling k8s Job (deps installed there via the
  // container's `setup`) instead of in-process. Enabled by AI_DEV_TEAM_K8S_VERIFY=1. See k8s-verify.ts.
  const k8sConfig = k8sVerifyConfigFromEnv();
  if (k8sConfig && container) {
    return runVerificationViaK8s(workspacePath, command, container, k8sConfig, startedAt);
  }
  let argv: { command: string; args: string[] };
  if (container) {
    let containerId: string;
    try {
      containerId = await ensureVerificationContainer(workspacePath, container);
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; message?: string };
      // A container that cannot start or set up is an infrastructure problem, never
      // evidence about the patch; the string code routes it to environment handling.
      throw new VerificationCommandError(
        command,
        String(failure.stdout ?? ""),
        String(failure.stderr ?? failure.message ?? "verification container setup failed"),
        Date.now() - startedAt,
        Object.assign(new Error(`verification container setup failed: ${String(failure.message ?? "")}`), { code: "CONTAINER_SETUP" })
      );
    }
    argv = containerVerificationArgv(containerId, command, container);
  } else {
    argv = { command: command.command, args: command.args };
  }
  try {
    const result = await execFileAsync(argv.command, argv.args, {
      cwd: workspacePath,
      env: {
        ...verificationEnv(),
        CI: "1",
        NPM_CONFIG_PRODUCTION: "false",
        npm_config_production: "false"
      },
      maxBuffer: 1024 * 1024 * 20,
      timeout: command.timeoutMs
    });
    return {
      command,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: Date.now() - startedAt
    };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    throw new VerificationCommandError(
      command,
      String(failure.stdout ?? ""),
      String(failure.stderr ?? ""),
      Date.now() - startedAt,
      error
    );
  }
}

// Single-quote a shell argument so the workspace's verification command can be reassembled into one
// command line for `bash -lc` inside the verify Job.
function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

async function runVerificationViaK8s(
  workspacePath: string,
  command: VerificationCommand,
  container: WorkspaceVerificationContainer,
  config: K8sVerifyConfig,
  startedAt: number
): Promise<VerificationResult> {
  const cmdline = [command.command, ...command.args].map(shellQuote).join(" ");
  const result = await runK8sVerification(config, workspacePath, container.setup ?? null, cmdline, command.timeoutMs);
  // Infra problem (job create / mount / setup) is never evidence about the patch - route to the same
  // "environment skipped" handling as a failed local container by giving the error a string code.
  if (result.infraError) {
    throw new VerificationCommandError(
      command,
      result.stdout,
      result.infraError,
      result.durationMs,
      Object.assign(new Error(`verify job infrastructure error: ${result.infraError}`), { code: "K8S_VERIFY_INFRA" })
    );
  }
  if (!result.success) {
    // The test ran and failed: a real signal that gates the patch (numeric-style failure, no string code).
    throw new VerificationCommandError(command, result.stdout, result.stderr, result.durationMs, new Error("verify job: tests failed"));
  }
  return { command, stdout: result.stdout, stderr: result.stderr, durationMs: Date.now() - startedAt };
}

const CONTAINER_WORKDIR = "/testbed";
const DEFAULT_CONTAINER_ENV_PATH = "/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** podman exec argv for a verification command; exported for tests. */
export function containerVerificationArgv(
  containerId: string,
  command: VerificationCommand,
  container: WorkspaceVerificationContainer
): { command: string; args: string[] } {
  return {
    command: "podman",
    args: [
      "exec",
      "--workdir", CONTAINER_WORKDIR,
      "-e", `PATH=${container.envPath ?? DEFAULT_CONTAINER_ENV_PATH}`,
      "-e", "CI=1",
      containerId,
      command.command,
      ...command.args
    ]
  };
}

const verificationContainers = new Map<string, Promise<string>>();

function verificationContainerName(workspacePath: string): string {
  return `ai-dev-team-verify-${createHash("sha256").update(resolve(workspacePath)).digest("hex").slice(0, 12)}`;
}

/**
 * Starts (once per workspace) a long-lived container with the workspace bind-mounted at
 * /testbed and runs the one-time setup script. Lazy: the first verification command pays
 * for setup; later commands reuse the running container. The bind mount is live, so the
 * agent's host-side edits are immediately visible to in-container test runs.
 */
export async function ensureVerificationContainer(
  workspacePath: string,
  container: WorkspaceVerificationContainer
): Promise<string> {
  const key = resolve(workspacePath);
  const existing = verificationContainers.get(key);
  if (existing) return existing;
  const pending = startVerificationContainer(key, container);
  verificationContainers.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    verificationContainers.delete(key);
    throw error;
  }
}

async function startVerificationContainer(workspacePath: string, container: WorkspaceVerificationContainer): Promise<string> {
  const name = verificationContainerName(workspacePath);
  await execFileAsync("podman", ["rm", "-f", name]).catch(() => undefined);
  await execFileAsync(
    "podman",
    ["run", "-d", "--name", name, "-v", `${workspacePath}:${CONTAINER_WORKDIR}`, "--workdir", CONTAINER_WORKDIR, container.image, "sleep", "infinity"],
    { timeout: 180_000, maxBuffer: 1024 * 1024 * 4 }
  );
  if (container.setup) {
    await execFileAsync(
      "podman",
      ["exec", name, "bash", "-lc", container.setup],
      { timeout: 1_800_000, maxBuffer: 1024 * 1024 * 20 }
    );
  }
  return name;
}

/** Removes the verification container for a workspace; safe to call when none exists. */
export async function removeVerificationContainer(workspacePath: string): Promise<void> {
  const key = resolve(workspacePath);
  verificationContainers.delete(key);
  await execFileAsync("podman", ["rm", "-f", verificationContainerName(key)]).catch(() => undefined);
}

export function formatCommand(command: VerificationCommand): string {
  return [command.command, ...command.args].join(" ");
}

export function verificationOutputPayload(result: VerificationResult): Record<string, unknown> {
  return {
    label: result.command.label,
    command: formatCommand(result.command),
    durationMs: result.durationMs,
    stdout: tail(result.stdout),
    stderr: tail(result.stderr)
  };
}

export function verificationFailurePayload(error: VerificationCommandError): Record<string, unknown> {
  return {
    label: error.command.label,
    command: formatCommand(error.command),
    durationMs: error.durationMs,
    stdout: tail(error.stdout),
    stderr: tail(error.stderr)
  };
}

const ENVIRONMENT_FAILURE_RE = /(ModuleNotFoundError|ImportError: |No module named |error while loading conftest|INTERNALERROR|no tests ran|No tests?(?: files?)? found|Cannot find any files matching|Cannot find (module|package)|ERR_MODULE_NOT_FOUND|failed to load config)/i;

/**
 * A test command that cannot even import, collect, or load its config provides no evidence
 * about the patch: failing it would send the repair loop chasing environment problems the
 * agent did not cause. Only test-style commands (pytest/vitest reproduction runners) are
 * classified this way; syntax/build commands stay authoritative because they do not depend
 * on installed packages. Spawn-level failures (missing binary) never executed at all, so
 * they are environmental for every label.
 */
export function isEnvironmentVerificationFailure(error: VerificationCommandError): boolean {
  if (error.spawnErrorCode) return true;
  const label = error.command.label;
  if (!label.startsWith("pytest") && !label.startsWith("runtests") && label !== "repro") return false;
  return ENVIRONMENT_FAILURE_RE.test(`${error.stdout}\n${error.stderr}`.slice(-20_000));
}

const TEST_FAILURE_EVIDENCE_RE = /(fail|assert|not ok)/i;

/**
 * A reproduction test only counts as "fails on unpatched code" when the runner output shows a
 * test actually ran and failed. Exit code 1 alone is not enough: runners also exit non-zero
 * for "no tests found", usage errors, and config problems, and validating those would let a
 * never-executed test gate the pipeline.
 */
export function hasTestFailureEvidence(error: VerificationCommandError): boolean {
  return TEST_FAILURE_EVIDENCE_RE.test(`${error.stdout}\n${error.stderr}`.slice(-20_000));
}

/**
 * Repair-loop feedback for the model. Output is tail-truncated because build/test failures
 * report the decisive assertion or error at the end; an unbounded summary buries it and can
 * blow the model context on noisy suites.
 */
export function verificationFailureSummary(error: VerificationCommandError, iteration: number): string {
  const stdout = tail(error.stdout, 5000);
  const stderr = tail(error.stderr, 5000);
  return [
    `Deterministic verification failed on iteration ${iteration}.`,
    `Command: ${formatCommand(error.command)}`,
    stdout ? `stdout (tail):\n${stdout}` : "",
    stderr ? `stderr (tail):\n${stderr}` : "",
    "Fix the repository so deterministic verification passes before asking for review again."
  ].filter(Boolean).join("\n\n");
}

async function detectPackageManager(workspacePath: string): Promise<"npm" | "pnpm" | "yarn" | "bun"> {
  if (await exists(join(workspacePath, "pnpm-lock.yaml"))) return "pnpm";
  if (await exists(join(workspacePath, "yarn.lock"))) return "yarn";
  if (await exists(join(workspacePath, "bun.lockb")) || await exists(join(workspacePath, "bun.lock"))) return "bun";
  return "npm";
}

async function installCommand(workspacePath: string, manager: "npm" | "pnpm" | "yarn" | "bun"): Promise<VerificationCommand> {
  if (manager === "pnpm") return { label: "install", command: "pnpm", args: ["install", "--frozen-lockfile"], timeoutMs: 12 * 60_000 };
  if (manager === "yarn") return { label: "install", command: "yarn", args: ["install", "--frozen-lockfile"], timeoutMs: 12 * 60_000 };
  if (manager === "bun") return { label: "install", command: "bun", args: ["install", "--frozen-lockfile"], timeoutMs: 12 * 60_000 };
  if (!await hasNpmLockfile(workspacePath)) {
    return { label: "install", command: "npm", args: ["install", "--legacy-peer-deps", "--include=dev", "--no-audit", "--no-fund"], timeoutMs: 12 * 60_000 };
  }
  return { label: "install", command: "npm", args: ["ci", "--legacy-peer-deps", "--include=dev", "--no-audit", "--no-fund"], timeoutMs: 12 * 60_000 };
}

function scriptCommand(manager: "npm" | "pnpm" | "yarn" | "bun", script: string, timeoutMs: number): VerificationCommand {
  if (manager === "pnpm") return { label: script, command: "pnpm", args: ["run", script], timeoutMs };
  if (manager === "yarn") return { label: script, command: "yarn", args: [script], timeoutMs };
  if (manager === "bun") return { label: script, command: "bun", args: ["run", script], timeoutMs };
  return { label: script, command: "npm", args: ["run", script], timeoutMs };
}

async function e2eCommand(
  workspacePath: string,
  manager: "npm" | "pnpm" | "yarn" | "bun",
  scripts: Record<string, unknown>
): Promise<VerificationCommand | null> {
  for (const script of ["test:e2e:ci", "test:e2e", "e2e"]) {
    if (typeof scripts[script] === "string") return scriptCommand(manager, script, 20 * 60_000);
  }
  if (!await hasPlaywrightConfig(workspacePath)) return null;
  return playwrightExecCommand(manager);
}

async function playwrightRuntimeAvailable(): Promise<boolean> {
  const configured = process.env.AI_DEV_TEAM_PLAYWRIGHT_PREINSTALLED;
  if (configured !== undefined) {
    return ["1", "true", "yes"].includes(configured.trim().toLowerCase());
  }
  try {
    const { chromium } = await import("playwright");
    await access(chromium.executablePath());
    return true;
  } catch {
    return false;
  }
}

function playwrightExecCommand(manager: "npm" | "pnpm" | "yarn" | "bun"): VerificationCommand {
  if (manager === "pnpm") return { label: "e2e", command: "pnpm", args: ["exec", "playwright", "test"], timeoutMs: 20 * 60_000 };
  if (manager === "yarn") return { label: "e2e", command: "yarn", args: ["playwright", "test"], timeoutMs: 20 * 60_000 };
  if (manager === "bun") return { label: "e2e", command: "bunx", args: ["playwright", "test"], timeoutMs: 20 * 60_000 };
  return { label: "e2e", command: "npx", args: ["--no-install", "playwright", "test"], timeoutMs: 20 * 60_000 };
}

async function hasPlaywrightSignal(workspacePath: string, pkg: PackageJson): Promise<boolean> {
  return hasDependency(pkg, "@playwright/test") || hasDependency(pkg, "playwright") || await hasPlaywrightConfig(workspacePath);
}

function hasDependency(pkg: PackageJson, name: string): boolean {
  return Boolean(pkg.dependencies?.[name] ?? pkg.devDependencies?.[name] ?? pkg.optionalDependencies?.[name]);
}

async function hasPlaywrightConfig(workspacePath: string): Promise<boolean> {
  const configNames = [
    "playwright.config.ts",
    "playwright.config.js",
    "playwright.config.mjs",
    "playwright.config.cjs"
  ];
  for (const name of configNames) {
    if (await exists(join(workspacePath, name))) return true;
  }
  return exists(join(workspacePath, "tests", "e2e"));
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true).catch(() => false);
}

async function hasNpmLockfile(workspacePath: string): Promise<boolean> {
  return await exists(join(workspacePath, "package-lock.json")) || await exists(join(workspacePath, "npm-shrinkwrap.json"));
}

function tail(value: string, maxChars = 12000): string {
  return value.length <= maxChars ? value : value.slice(-maxChars);
}
