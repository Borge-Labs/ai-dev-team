import { existsSync, mkdtempSync, mkdirSync, writeFileSync, createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import express from "express";
import { describe, expect, it } from "vitest";
import { InMemoryJobStore, type AppConfig } from "@borge-labs/ai-dev-team-core";
import {
  isAuthenticatedCookieHeader,
  sessionCookieValue,
} from "./auth.js";

/**
 * Minimal Express app that mounts the same /api/jobs/:id/visual and
 * /api/jobs/:id/visual/:artifactId routes as the production server.
 * Uses a mock store, config, and workspace resolver.
 */
function createTestApp(
  store: InMemoryJobStore,
  config: AppConfig,
  workspaceResolver: (job: { workspaceId: string }) => Promise<{ path: string; visualVerification?: { artifactsRoot?: string } }>
) {
  const app = express();

  // Mount requireAuth middleware (same pattern as production)
  app.use("/api", (req, res, next) => {
    const cookieHeader = req.headers.cookie ?? "";
    const settings = { adminPassword: "pw", sessionSecret: "secret" };
    if (isAuthenticatedCookieHeader(cookieHeader, settings)) {
      return next();
    }
    res.status(401).json({ error: "unauthorized" });
  });

  // GET /api/jobs/:id/visual - lists artifact metadata
  app.get("/api/jobs/:id/visual", async (req, res) => {
    try {
      const job = await store.getJob(req.params.id);
      if (!job) { res.status(404).json({ error: "job_not_found" }); return; }
      const events = await store.listEvents(req.params.id);
      const artifacts = events
        .filter((event) => event.type === "visual.captured")
        .map((event) => ({
          artifactId: event.payload?.artifactId as string | undefined,
          route: event.payload?.route as string | undefined,
          viewport: event.payload?.viewport as { id: string; label: string; width: number; height: number } | undefined,
          contentType: event.payload?.contentType as string | undefined,
          bytes: event.payload?.bytes as number | undefined,
          capturedAt: event.payload?.capturedAt as string | undefined,
        }))
        .filter((a) => a.artifactId);
      res.json({ artifacts });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // GET /api/jobs/:id/visual/:artifactId - streams PNG
  app.get("/api/jobs/:id/visual/:artifactId", async (req, res) => {
    try {
      const job = await store.getJob(req.params.id);
      if (!job) { res.status(404).json({ error: "job_not_found" }); return; }
      const artifactId = req.params.artifactId;
      if (!/^[a-zA-Z0-9._-]+$/.test(artifactId)) {
        res.status(400).json({ error: "invalid_artifact_id" });
        return;
      }
      const workspace = await workspaceResolver(job.job);
      const workflowRoot = config.workflow.visualVerification?.artifactsRoot;
      const workspaceRoot = workspace.visualVerification?.artifactsRoot;
      const artifactsRoot = resolve(workspaceRoot ?? workflowRoot ?? join(workspace.path, ".ai-dev-team", "visual"));
      const file = resolve(artifactsRoot, req.params.id, `${artifactId}.png`);
      const rootResolved = resolve(artifactsRoot);
      const jobDir = resolve(rootResolved, req.params.id);
      if (!jobDir.startsWith(rootResolved + sep) && jobDir !== rootResolved) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      if (!file.startsWith(jobDir + sep)) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      try { await access(file); } catch { res.status(404).json({ error: "not_found" }); return; }
      res.type("image/png").set("Cache-Control", "private, max-age=60");
      createReadStream(file).pipe(res);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // Catch-all 404 for /api
  app.use("/api", (_req, res) => res.status(404).json({ error: "not_found" }));

  return app;
}

/** Helper to make HTTP requests to a minimal Express app on an ephemeral port. */
function request(
  app: express.Express,
  method: string,
  path: string,
  opts?: { cookie?: string }
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string; rawBody: Buffer }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") { server.close(); reject(new Error("no address")); return; }
      const port = addr.port;
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: opts?.cookie ? { cookie: opts.cookie } : {},
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const rawBody = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 500,
            headers: res.headers,
            body: rawBody.toString("utf-8"),
            rawBody,
          });
          server.close();
        });
      });
      req.on("error", (err) => { server.close(); reject(err); });
      req.end();
    });
  });
}

/** Session settings matching the default used in the route middleware above. */
const authSettings = { adminPassword: "pw", sessionSecret: "secret" };
const validCookie = `ai_dev_team_session=${sessionCookieValue(authSettings)}`;

/** Build a minimal AppConfig for route testing. */
function routeTestConfig(overrides: { workspacePath?: string; workspaceId?: string; artifactsRoot?: string } = {}): AppConfig {
  const wsPath = overrides.workspacePath ?? mkdtempSync(join(tmpdir(), "visual-route-test-"));
  const wsId = overrides.workspaceId ?? "demo";
  return {
    configPath: "memory",
    workspaceRoot: { id: "root", label: "Root", path: "/tmp/root", isolation: { mode: "shared", cleanup: "never", subagents: "shared" } },
    budget: { jobSoftCapUsd: null, jobHardCapUsd: null },
    toolPolicy: "strict",
    workflowProfiles: { enabled: false, defaultProfile: "default", profiles: { default: { id: "default", priority: 0, match: { promptIncludes: [] }, tandemPlanning: true, tandemReview: true, tandemBuild: "off", frontierGate: "off", humanApprovalRequired: false, maxReviewIterations: 3, hardCapUsd: null, finalSmokeTest: false, riskLabels: [] } } },
    benchmark: {
      enabled: false, disableProductSurfaces: false, toolPolicy: "strict", persistentCrossTaskMemory: false,
      maxWallTimeMinutes: null, outputDirectory: ".ai-dev-team/bench", totalBudgetUsd: null,
      maxContextTokensPerStep: null, maxOutputTokensPerStep: null, sampleSize: null, profiles: [], frontierGates: false,
      budgets: { smallJobHardCapUsd: null, standardJobHardCapUsd: null, hardJobHardCapUsd: null, frontierGateCapUsd: null, maxRepairLoops: 3, maxTandemBuildTriggerRate: null, stopProfileIfAvgCostExceedsUsd: null, wallTimeRepairGraceMinutes: 0, retryNonCompleted: 0 },
      disabledForMicroEval: { tandemBuild: false, frontierGates: false, broadWebAccess: false, longHorizonRetries: false },
      artifacts: { costLogging: false, eventLogging: false, patchExport: false, contextPackExport: false, officialEvalOutput: false },
    },
    workspaceIsolation: { mode: "shared", cleanup: "never", subagents: "shared" },
    hooks: {},
    memory: { enabled: false, instructionFiles: ["AGENTS.md"], maxBytes: 65536, failurePatterns: [] },
    mcp: { servers: {} },
    slashCommands: [],
    routing: { rules: [] },
    github: { enabled: false, commandPrefix: "/", apiBaseUrl: "https://api.github.com", publishPullRequests: false, requireApprovalForWebhooks: false, branchPrefix: "ai-dev-team/" },
    loopEngineering: loopEngineeringConfigForTest(),
    externalActions: { requireApproval: [], allowAutonomous: [] },
    workspaces: [{ id: wsId, label: "Demo", path: wsPath }],
    pipeline: ["planner"],
    workflow: {
      planner: "planner",
      orchestrator: "planner",
      reviewer: "planner",
      delegateAgents: [],
      maxDelegationsPerPass: 1,
      maxReviewIterations: 1,
      ...(overrides.artifactsRoot ? {
        visualVerification: {
          enabled: false,
          mode: "advisory" as const,
          routes: ["/"],
          viewports: [{ id: "desktop", label: "Desktop", width: 1440, height: 900 }],
          readyPath: "/",
          readyTimeoutMs: 30_000,
          captureTimeoutMs: 30_000,
          baseUrl: "http://127.0.0.1",
          artifactsRoot: overrides.artifactsRoot
        }
      } : {})
    },
    roles: { planner: { id: "planner", kind: "planner", provider: "local", model: "local-ai", systemPromptPath: "planner.md", systemPrompt: "planner" } },
  };
}

function loopEngineeringConfigForTest(): AppConfig["loopEngineering"] {
  return {
    enabled: false,
    github: { allowedRepos: [] },
    statuses: { claimed: "Claimed by Agent" },
    defaults: { specLevel: "mini", executor: "internal", agentProfile: "default", humanGate: "before-pr", costCapUsd: null },
    executors: {
      internal: { enabled: true },
      mock: { enabled: true },
      externalCommand: { enabled: false, args: [] },
      codexSdk: { enabled: false },
      claudeAgentSdk: { enabled: false }
    },
    repoInstructionSteward: { enabled: true, defaultMode: "import", createPullRequests: false },
    context: { provider: "builtin", mfs: { enabled: false } }
  };
}

describe("visual artifact routes", () => {
  it("returns 401 when unauthenticated", async () => {
    const config = routeTestConfig();
    const store = new InMemoryJobStore();
    const workspaceResolver = async (job: { workspaceId: string }) =>
      config.workspaces.find((w) => w.id === job.workspaceId) ?? { id: job.workspaceId, label: "?", path: "/tmp/unknown" };
    const app = createTestApp(store, config, workspaceResolver);

    const r1 = await request(app, "GET", "/api/jobs/any/visual");
    expect(r1.status).toBe(401);

    const r2 = await request(app, "GET", "/api/jobs/any/visual/somefile");
    expect(r2.status).toBe(401);
  });

  it("returns 404 for unknown job on list route", async () => {
    const config = routeTestConfig();
    const store = new InMemoryJobStore();
    const workspaceResolver = async (job: { workspaceId: string }) =>
      config.workspaces.find((w) => w.id === job.workspaceId) ?? { id: job.workspaceId, label: "?", path: "/tmp/unknown" };
    const app = createTestApp(store, config, workspaceResolver);

    const r = await request(app, "GET", "/api/jobs/nonexistent/visual", { cookie: validCookie });
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body).error).toBe("job_not_found");
  });

  it("returns 400 for invalid artifactId containing path traversal", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "visual-route-test-"));
    const config = routeTestConfig({ workspacePath: tmpDir });
    const store = new InMemoryJobStore();
    const workspaceResolver = async (job: { workspaceId: string }) =>
      config.workspaces.find((w) => w.id === job.workspaceId) ?? { id: job.workspaceId, label: "?", path: tmpDir };
    const app = createTestApp(store, config, workspaceResolver);

    // Create a job and use its actual ID
    const created = await store.createJob({ workspaceId: "demo", title: "Test", prompt: "Test" }, config.workspaces[0], config.pipeline);
    const jobId = created.job.id;

    // Create artifact directory so the route can resolve
    const artifactDir = join(tmpDir, ".ai-dev-team", "visual", jobId);
    mkdirSync(artifactDir, { recursive: true });

    // artifactId with invalid characters (angle brackets not in regex) - should be 400
    const r = await request(app, "GET", `/api/jobs/${jobId}/visual/bad<script>`, { cookie: validCookie });
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body).error).toBe("invalid_artifact_id");
  });

  it("serves a PNG with correct content type", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "visual-route-png-"));

    // Write a tiny valid 1x1 pixel PNG (the smallest valid PNG: 67 bytes)
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
      "base64"
    );
    const artifactId = "test-job-png--root--mobile";

    const config = routeTestConfig({ workspacePath: tmpDir });
    const store = new InMemoryJobStore();
    const workspaceResolver = async (job: { workspaceId: string }) =>
      config.workspaces.find((w) => w.id === job.workspaceId) ?? { id: job.workspaceId, label: "?", path: tmpDir };
    const app = createTestApp(store, config, workspaceResolver);

    // Create a job and use its actual ID
    const created = await store.createJob({ workspaceId: "demo", title: "Test", prompt: "Test" }, config.workspaces[0], config.pipeline);
    const jobId = created.job.id;

    // Write the PNG under the artifacts path the route resolver expects
    const artifactDir = join(tmpDir, ".ai-dev-team", "visual", jobId);
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, `${artifactId}.png`), pngBytes);

    const r = await request(app, "GET", `/api/jobs/${jobId}/visual/${artifactId}`, { cookie: validCookie });
    expect(r.status).toBe(200);

    // Check content type
    const contentType = Array.isArray(r.headers["content-type"])
      ? r.headers["content-type"][0]
      : r.headers["content-type"];
    expect(contentType).toContain("image/png");

    // Check body matches
    expect(r.rawBody.length).toBe(pngBytes.length);
    expect(r.rawBody.equals(pngBytes)).toBe(true);
  });

  it("serves a capture from a durable shared root when the configured workspace differs from the prepared worktree", async () => {
    const configuredWorkspace = mkdtempSync(join(tmpdir(), "visual-configured-workspace-"));
    const sharedArtifactsRoot = mkdtempSync(join(tmpdir(), "visual-shared-artifacts-"));
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
      "base64"
    );
    const artifactId = "prepared-worktree--root--desktop";
    const config = routeTestConfig({ workspacePath: configuredWorkspace, artifactsRoot: sharedArtifactsRoot });
    const store = new InMemoryJobStore();
    const workspaceResolver = async (job: { workspaceId: string }) =>
      config.workspaces.find((workspace) => workspace.id === job.workspaceId) ?? { id: job.workspaceId, label: "?", path: configuredWorkspace };
    const app = createTestApp(store, config, workspaceResolver);
    const created = await store.createJob({ workspaceId: "demo", title: "Test", prompt: "Test" }, config.workspaces[0], config.pipeline);
    const artifactDir = join(sharedArtifactsRoot, created.job.id);
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, `${artifactId}.png`), pngBytes);

    const response = await request(app, "GET", `/api/jobs/${created.job.id}/visual/${artifactId}`, { cookie: validCookie });

    expect(response.status).toBe(200);
    expect(response.rawBody.equals(pngBytes)).toBe(true);
    expect(existsSync(join(configuredWorkspace, ".ai-dev-team", "visual", created.job.id, `${artifactId}.png`))).toBe(false);
  });

  it("returns 404 for valid artifactId but missing job on image route", async () => {
    const config = routeTestConfig();
    const store = new InMemoryJobStore();
    const workspaceResolver = async (job: { workspaceId: string }) =>
      config.workspaces.find((w) => w.id === job.workspaceId) ?? { id: job.workspaceId, label: "?", path: "/tmp/unknown" };
    const app = createTestApp(store, config, workspaceResolver);

    const r = await request(app, "GET", "/api/jobs/nonexistent/visual/validid", { cookie: validCookie });
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body).error).toBe("job_not_found");
  });
});
