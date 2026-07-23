import { spawn } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve, sep } from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A viewport preset used for screenshots. */
export interface VisualViewport {
  id: string;
  label: string;
  width: number;
  height: number;
}

/** Configuration for the visual verification stage. */
export interface VisualVerificationConfig {
  enabled: boolean;
  /** Advisory by default; "required" makes capture failure block publishing. */
  mode: "advisory" | "required";
  /** Routes to capture; defaults to ["/"]. */
  routes: string[];
  /** Viewport presets. */
  viewports: VisualViewport[];
  /** Ready-check path: GET this URL until 2xx/3xx or timeout. Defaults to "/". */
  readyPath: string;
  /** Max ms to wait for server ready. Default 30_000. */
  readyTimeoutMs: number;
  /** Max ms per page capture. Default 30_000. */
  captureTimeoutMs: number;
  /** Explicit server command override. When set, auto-detection is skipped. */
  serverCommand?: { label: string; command: string; args: string[] };
  /** Base URL the dev server is expected on. Default "http://127.0.0.1". */
  baseUrl: string;
  /** Optional fixed port; otherwise an ephemeral free port is chosen. */
  port?: number;
  /** Artifacts root directory; defaults to `<workspace>/.ai-dev-team/visual`. */
  artifactsRoot?: string;
}

/** A planned single screenshot capture (route + viewport combination). */
export interface VisualCapture {
  route: string;
  viewport: VisualViewport;
}

/** A single screenshot artifact produced by the visual stage. */
export interface VisualArtifact {
  artifactId: string;
  route: string;
  viewport: VisualViewport;
  /** Path to the saved PNG file. */
  path: string;
  /** File size in bytes, or 0 if not yet written. */
  bytes: number;
  /** ISO-8601 capture timestamp. */
  capturedAt: string;
  /** Error message if capture failed for this artifact (non-fatal to batch). */
  error?: string;
  /** Browser console errors + uncaught page exceptions observed while loading this route. */
  consoleErrors?: string[];
}

/** Overall result of a visual verification stage. */
export interface VisualStageResult {
  status: "passed" | "skipped" | "failed";
  artifacts: VisualArtifact[];
  summary: string;
  /** Error message when status is "failed". */
  error?: string;
}

/** Shape returned by detectDevServerScript. */
export interface DevServerScript {
  scriptName: string;
  manager: "npm" | "pnpm" | "yarn" | "bun";
  command: { label: string; command: string; args: string[] };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true).catch(() => false);
}

async function detectPackageManager(workspacePath: string): Promise<"npm" | "pnpm" | "yarn" | "bun"> {
  if (await exists(join(workspacePath, "pnpm-lock.yaml"))) return "pnpm";
  if (await exists(join(workspacePath, "yarn.lock"))) return "yarn";
  if (await exists(join(workspacePath, "bun.lockb")) || await exists(join(workspacePath, "bun.lock"))) return "bun";
  return "npm";
}

function scriptArgs(manager: "npm" | "pnpm" | "yarn" | "bun", script: string): string[] {
  if (manager === "pnpm") return ["run", script];
  if (manager === "yarn") return [script];
  if (manager === "bun") return ["run", script];
  return ["run", script];
}

/**
 * Convert a route path into a filesystem-safe slug.
 * e.g. "/" → "root", "/login" → "login", "/deep/nested" → "deep-nested"
 */
function slug(route: string): string {
  let s = route.trim();
  // Collapse leading/trailing slashes
  if (s === "/" || s === "") return "root";
  s = s.replace(/^\/+/, "").replace(/\/+$/, "");
  // Replace path separators and non-alphanumeric chars
  s = s.replace(/[^a-zA-Z0-9_-]/g, "-");
  s = s.replace(/-+/g, "-").replace(/^-|-$/g, "");
  return s || "root";
}

// ---------------------------------------------------------------------------
// Public functions
// ---------------------------------------------------------------------------

/**
 * Detect a runnable dev server from the workspace's package.json.
 *
 * Looks for scripts in order: dev > start > preview > serve.
 * If config.serverCommand is set, it is honored directly (auto-detection skipped).
 *
 * Returns null when no web server script is detectable (no package.json, or
 * none of the expected scripts exist).
 */
export async function detectDevServerScript(
  workspacePath: string,
  config?: Pick<VisualVerificationConfig, "serverCommand">
): Promise<DevServerScript | null> {
  // Honor explicit override
  if (config?.serverCommand) {
    const manager = await detectPackageManager(workspacePath);
    return {
      scriptName: "configured",
      manager,
      command: config.serverCommand
    };
  }

  const packageJsonPath = join(workspacePath, "package.json");
  if (!await exists(packageJsonPath)) return null;

  const pkg = JSON.parse(await readFile(packageJsonPath, "utf8")) as { scripts?: Record<string, unknown> };
  const scripts = pkg.scripts ?? {};

  // Script preference order
  const preferredScripts = ["dev", "start", "preview", "serve"];
  for (const scriptName of preferredScripts) {
    if (typeof scripts[scriptName] === "string") {
      const manager = await detectPackageManager(workspacePath);
      return {
        scriptName,
        manager,
        command: { label: scriptName, command: manager, args: scriptArgs(manager, scriptName) }
      };
    }
  }

  return null;
}

/**
 * Plan the set of screenshot captures as the cartesian product of routes × viewports.
 * Capped at ≤ 8 captures total to bound storage and runtime.
 */
export function planVisualCaptures(config: Pick<VisualVerificationConfig, "routes" | "viewports">): VisualCapture[] {
  const { routes, viewports } = config;
  const captures: VisualCapture[] = [];
  for (const route of routes) {
    for (const viewport of viewports) {
      captures.push({ route, viewport });
      if (captures.length >= 8) break;
    }
    if (captures.length >= 8) break;
  }
  return captures;
}

/**
 * Build a stable artifact ID from the job id, route, and viewport.
 * Format: `${jobId}--${slug(route)}--${viewport.id}`
 */
export function artifactId(jobId: string, route: string, viewport: Pick<VisualViewport, "id">): string {
  return `${jobId}--${slug(route)}--${viewport.id}`;
}

/**
 * Resolve the filesystem path for an artifact PNG file.
 * Returns `<artifactsRoot>/<jobId>/<artifactId>.png`.
 *
 * Validates the result stays under `<artifactsRoot>/<jobId>/` to prevent
 * `..` traversal via crafted route/viewport slugs or job id.
 *
 * @throws if path traversal is detected.
 */
export function artifactPath(artifactsRoot: string, jobId: string, artId: string): string {
  // Resolve the artifacts root to an absolute path first
  const rootAbs = resolve(artifactsRoot);
  // Reject jobId that would escape the root
  const jobDir = resolve(rootAbs, jobId);
  if (!jobDir.startsWith(rootAbs + sep) && jobDir !== rootAbs) {
    throw new Error(
      `Path traversal detected: resolved job directory "${jobDir}" is outside root "${rootAbs}"`
    );
  }
  // Reject artId that would escape the job directory
  const file = resolve(jobDir, `${artId}.png`);
  const expectedPrefix = jobDir + sep;
  if (!file.startsWith(expectedPrefix)) {
    throw new Error(
      `Path traversal detected: resolved artifact path "${file}" is outside expected directory "${expectedPrefix}"`
    );
  }
  return file;
}

/**
 * Resolve the effective VisualVerificationConfig by merging workspace-level
 * overrides over workflow-level defaults.
 *
 * The workspace override wins for any key it provides; missing keys fall back
 * to the workflow config. If neither provides a value, the returned config
 * has `enabled: false`.
 */
export function resolveVisualConfig(
  workflow?: Partial<VisualVerificationConfig> | null,
  workspace?: Partial<VisualVerificationConfig> | null
): VisualVerificationConfig {
  const defaults: VisualVerificationConfig = {
    enabled: false,
    mode: "advisory",
    routes: ["/"],
    viewports: [
      { id: "mobile", label: "Mobile", width: 390, height: 844 },
      { id: "desktop", label: "Desktop", width: 1280, height: 800 }
    ],
    readyPath: "/",
    readyTimeoutMs: 30_000,
    captureTimeoutMs: 30_000,
    baseUrl: "http://127.0.0.1"
  };

  const base: VisualVerificationConfig = workflow ? { ...defaults, ...workflow } : { ...defaults };

  if (!workspace) return base;

  // Merge workspace overrides - for each key, workspace wins if provided
  const merged: VisualVerificationConfig = { ...base };

  if (workspace.enabled !== undefined) merged.enabled = workspace.enabled;
  if (workspace.mode !== undefined) merged.mode = workspace.mode;
  if (workspace.routes !== undefined) merged.routes = [...workspace.routes];
  if (workspace.viewports !== undefined) merged.viewports = workspace.viewports.map((v) => ({ ...v }));
  if (workspace.readyPath !== undefined) merged.readyPath = workspace.readyPath;
  if (workspace.readyTimeoutMs !== undefined) merged.readyTimeoutMs = workspace.readyTimeoutMs;
  if (workspace.captureTimeoutMs !== undefined) merged.captureTimeoutMs = workspace.captureTimeoutMs;
  if (workspace.serverCommand !== undefined) merged.serverCommand = workspace.serverCommand ? { ...workspace.serverCommand } : undefined;
  if (workspace.baseUrl !== undefined) merged.baseUrl = workspace.baseUrl;
  if (workspace.port !== undefined) merged.port = workspace.port;
  if (workspace.artifactsRoot !== undefined) merged.artifactsRoot = workspace.artifactsRoot;

  return merged;
}

/**
 * Resolve the artifacts root directory path from the config and workspace.
 *
 * Resolution order:
 * 1. config.artifactsRoot (explicit config)
 * 2. `<workspace.path>/.ai-dev-team/visual` (default, within workspace)
 */
export function resolveVisualArtifactsRoot(config: Partial<Pick<VisualVerificationConfig, "artifactsRoot">>, workspace: { path: string }): string {
  if (config.artifactsRoot) {
    return resolve(config.artifactsRoot);
  }
  return resolve(join(workspace.path, ".ai-dev-team", "visual"));
}

// ---------------------------------------------------------------------------
// Browser-touching functions (Chromium via preinstalled Playwright)
// ---------------------------------------------------------------------------

/** Pick a free TCP port by binding to port 0 then releasing. */
async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

/** Result of startDevServer. */
export interface DevServerHandle {
  baseUrl: string;
  /** Return collected stderr for diagnostics. */
  stderr(): string;
  stop(): Promise<void>;
}

/**
 * Start the dev server in the workspace.
 * Binds to 127.0.0.1 on either config.port or an ephemeral free port.
 */
export async function startDevServer(
  workspacePath: string,
  command: { label: string; command: string; args: string[] },
  config: Pick<VisualVerificationConfig, "baseUrl" | "port">
): Promise<DevServerHandle> {
  const port = config.port ?? await freePort();
  const env = { ...process.env, PORT: String(port), HOST: "127.0.0.1", CI: "1" };
  const child = spawn(command.command, command.args, {
    cwd: workspacePath,
    env,
    stdio: "pipe"
  });

  // Collect stderr for diagnostics; discard stdout
  const stderrChunks: Buffer[] = [];
  child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  child.on("error", () => undefined); // silence EPIPE after kill

  const baseUrl = config.baseUrl.replace(/:\d+$/, "") + `:${port}`;

  // Collect stderr for diagnostics returned via stop()
  const getStderr = () => Buffer.concat(stderrChunks).toString("utf8").trim();

  return {
    baseUrl,
    /** Return collected stderr for diagnostics. */
    stderr: getStderr,
    stop: async () => {
      if (child.exitCode !== null || !child.pid) return;
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* already dead */ }
      // Fallback: direct kill
      try { child.kill("SIGTERM"); } catch { /* already dead */ }
      // Give it 2s to shut down gracefully
      await new Promise<void>((resolveStop) => {
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
          resolveStop();
        }, 2000);
        child.on("exit", () => { clearTimeout(timer); resolveStop(); });
      });
    }
  };
}

/**
 * Poll the ready endpoint until 2xx/3xx or timeout.
 * Throws if the server does not become ready within timeoutMs.
 */
export async function waitForReady(baseUrl: string, readyPath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const url = baseUrl.replace(/\/+$/, "") + (readyPath.startsWith("/") ? readyPath : `/${readyPath}`);
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok || (response.status >= 300 && response.status < 400)) return; // 2xx or 3xx
    } catch (error) {
      lastError = error;
    }
    if (Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Dev server not ready after ${timeoutMs}ms at ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

/**
 * Capture screenshots at each route/viewport combination using Playwright/Chromium.
 * Writes PNG files to the artifacts directory.
 * Per-capture errors are recorded on the artifact (not fatal to the batch).
 */
export async function captureScreenshots(
  baseUrl: string,
  captures: VisualCapture[],
  artifactsRoot: string,
  jobId: string,
  options: { captureTimeoutMs: number }
): Promise<VisualArtifact[]> {
  const configuredBrowserTools = process.env.AI_DEV_TEAM_PLAYWRIGHT_PREINSTALLED;
  if (configuredBrowserTools !== undefined && !["1", "true", "yes"].includes(configuredBrowserTools.trim().toLowerCase())) {
    throw new Error(
      "Visual verification requires the opt-in browser runner image. " +
      "Set AI_DEV_TEAM_RUNNER_TARGET=browser and rebuild the runner; the default runtime intentionally has no Chromium or browser OS libraries."
    );
  }
  // Dynamic import - Playwright is a dependency but not available in all contexts
  let chromium: typeof import("playwright").chromium;
  try {
    const mod = await import("playwright");
    chromium = mod.chromium;
    await access(chromium.executablePath());
  } catch (importError) {
    throw new Error(
      `Playwright/Chromium is not available (${importError instanceof Error ? importError.message : String(importError)}). ` +
      "Set AI_DEV_TEAM_RUNNER_TARGET=browser and rebuild the runner."
    );
  }
  const browser = await chromium.launch({ headless: true });
  const results: VisualArtifact[] = [];

  try {
    for (const capture of captures) {
      const artId = artifactId(jobId, capture.route, capture.viewport);
      const filePath = artifactPath(artifactsRoot, jobId, artId);
      const capturedAt = new Date().toISOString();
      let page = null;
      const consoleErrors: string[] = [];
      try {
        page = await browser.newPage();
        // A page can render to a screenshot and still be broken: capture console errors
        // and uncaught exceptions so "looks fine but throws" does not pass silently.
        page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(`console.error: ${msg.text()}`); });
        page.on("pageerror", (err) => { consoleErrors.push(`pageerror: ${err instanceof Error ? err.message : String(err)}`); });
        await page.setViewportSize({ width: capture.viewport.width, height: capture.viewport.height });
        await page.goto(baseUrl + capture.route, {
          waitUntil: "networkidle",
          timeout: options.captureTimeoutMs
        });
        // Chromium occasionally returns a transient "Unable to capture screenshot" protocol error
        // under load; retry a couple of times before treating the capture as failed.
        let buffer: Buffer | null = null;
        let screenshotError: unknown;
        for (let attempt = 0; attempt < 3 && !buffer; attempt += 1) {
          try {
            buffer = await page.screenshot({ type: "png", fullPage: false });
          } catch (error) {
            screenshotError = error;
            await new Promise((r) => setTimeout(r, 200));
          }
        }
        if (!buffer) throw screenshotError instanceof Error ? screenshotError : new Error(String(screenshotError));
        await mkdir(resolve(filePath, ".."), { recursive: true });
        await writeFile(filePath, buffer);
        results.push({
          artifactId: artId,
          route: capture.route,
          viewport: capture.viewport,
          path: filePath,
          bytes: buffer.length,
          capturedAt,
          ...(consoleErrors.length ? { consoleErrors } : {})
        });
      } catch (error) {
        results.push({
          artifactId: artId,
          route: capture.route,
          viewport: capture.viewport,
          path: filePath,
          bytes: 0,
          capturedAt,
          error: error instanceof Error ? error.message : String(error),
          ...(consoleErrors.length ? { consoleErrors } : {})
        });
      } finally {
        if (page) await page.close().catch(() => undefined);
      }
    }
  } finally {
    await browser.close().catch(() => undefined);
  }

  return results;
}
