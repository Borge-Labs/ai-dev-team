import http from "node:http";
import express from "express";
import { describe, expect, it } from "vitest";
import { InMemoryJobStore, type AppConfig, type Job, type JobEvent } from "@borge-labs/ai-dev-team-core";
import {
  isAuthenticatedCookieHeader,
  sessionCookieValue,
} from "./auth.js";

/**
 * Minimal Express app that mounts the sessions routes under test.
 * Mirrors the production route logic in index.ts.
 */
function createSessionsTestApp(store: InMemoryJobStore) {
  const app = express();

  // Auth middleware (same as production)
  app.use("/api", (req, res, next) => {
    const cookieHeader = req.headers.cookie ?? "";
    const settings = { adminPassword: "pw", sessionSecret: "secret" };
    if (isAuthenticatedCookieHeader(cookieHeader, settings)) {
      return next();
    }
    res.status(401).json({ error: "unauthorized" });
  });

  // ----- Helpers (inlined from index.ts) -----

  type JobWithSteps = Awaited<ReturnType<InMemoryJobStore["getJob"]>>;

  const PARENT_EVENT_TYPES = new Set([
    "session.forked",
    "session.resumed",
    "session.continued",
    "session.promoted",
  ]);

  async function threadRootOf(
    jobId: string,
    parentMap: Map<string, string | null>,
    store: InMemoryJobStore
  ): Promise<string> {
    let current = jobId;
    let depth = 0;
    const visited = new Set<string>();
    while (depth < 20) {
      if (visited.has(current)) break;
      visited.add(current);
      const parentId = parentMap.get(current);
      if (parentId === undefined) {
        const parentJob = await store.getJob(current);
        if (!parentJob) break;
        const events = await store.listEvents(current);
        const parentEvent = events.find((e) => PARENT_EVENT_TYPES.has(e.type));
        const pid =
          typeof parentEvent?.payload.parentJobId === "string"
            ? parentEvent.payload.parentJobId
            : null;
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

  function activeLeafChain(
    rootId: string,
    parentMap: Map<string, string | null>,
    relationMap: Map<string, string | null>,
    jobs: JobWithSteps[]
  ): string[] {
    const chain: string[] = [rootId];
    let current = rootId;
    while (true) {
      const children = jobs
        .filter((j) => {
          const pid = parentMap.get(j!.job.id);
          if (pid !== current) return false;
          const rel = relationMap.get(j!.job.id);
          return rel === "session.continued" || rel === "session.promoted";
        })
        .sort((a, b) => b!.job.createdAt.localeCompare(a!.job.createdAt));
      if (children.length === 0) break;
      current = children[0]!.job.id;
      chain.push(current);
    }
    return chain;
  }

  function boundedNumber(
    value: unknown,
    fallback: number,
    min: number,
    max: number
  ): number {
    const numeric = Number(value ?? fallback);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(numeric)));
  }

  // ----- Routes -----

  // GET /api/sessions/tree
  app.get("/api/sessions/tree", async (req, res) => {
    try {
      const limit = Number(req.query.limit ?? "100");
      const jobs = await store.listJobs(limit);
      const parentMap = new Map<string, string | null>();
      const relationMap = new Map<string, string | null>();
      const nodeMap = new Map<
        string,
        { job: Job; parentJobId: string | null; relation: string | null }
      >();

      for (const job of jobs) {
        const events = await store.listEvents(job.job.id);
        const parentEvent = events.find((e) => PARENT_EVENT_TYPES.has(e.type));
        const parentJobId =
          typeof parentEvent?.payload.parentJobId === "string"
            ? parentEvent.payload.parentJobId
            : null;
        parentMap.set(job.job.id, parentJobId);
        relationMap.set(job.job.id, parentEvent?.type ?? null);
        nodeMap.set(job.job.id, {
          job: job.job,
          parentJobId,
          relation: parentEvent?.type ?? null,
        });
      }

      const rootMap = new Map<string, string>();
      for (const job of jobs) {
        rootMap.set(job.job.id, await threadRootOf(job.job.id, parentMap, store));
      }

      const threadJobs = new Map<string, Job[]>();
      for (const job of jobs) {
        const rootId = rootMap.get(job.job.id) ?? job.job.id;
        if (!threadJobs.has(rootId)) threadJobs.set(rootId, []);
        threadJobs.get(rootId)!.push(job.job);
      }

      const activeStatuses = new Set(["pending_approval", "queued", "running"]);
      const threads = [...threadJobs.entries()]
        .map(([rootJobId, threadJobList]) => {
          const activeJob =
            threadJobList.find((j) => activeStatuses.has(j.status)) ??
            threadJobList.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
          const rootJob =
            threadJobList.find((j) => j.id === rootJobId) ?? threadJobList[0];
          return {
            rootJobId,
            title: rootJob.title || rootJob.prompt || "Untitled",
            activeJobId: activeJob.id,
            activeJobStatus: activeJob.status,
            createdAt: rootJob.createdAt,
          };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const nodes = [...nodeMap.values()].map((node) => ({
        ...node,
        rootJobId: rootMap.get(node.job.id) ?? node.job.id,
        activeJobId:
          threads.find(
            (t) => t.rootJobId === (rootMap.get(node.job.id) ?? node.job.id)
          )?.activeJobId ?? node.job.id,
      }));

      res.json({ threads, nodes });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // GET /api/sessions/:rootId/events
  app.get("/api/sessions/:rootId/events", async (req, res) => {
    try {
      const rootId = req.params.rootId;
      const rootJob = await store.getJob(rootId);
      if (!rootJob) {
        res.status(404).json({ error: "root_not_found" });
        return;
      }

      const limit = 200;
      const jobs = await store.listJobs(limit);
      const parentMap = new Map<string, string | null>();
      const relationMap = new Map<string, string | null>();

      for (const job of jobs) {
        const events = await store.listEvents(job.job.id);
        const parentEvent = events.find((e) => PARENT_EVENT_TYPES.has(e.type));
        parentMap.set(
          job.job.id,
          typeof parentEvent?.payload.parentJobId === "string"
            ? parentEvent.payload.parentJobId
            : null
        );
        relationMap.set(job.job.id, parentEvent?.type ?? null);
      }

      const chainJobIds = activeLeafChain(rootId, parentMap, relationMap, jobs);
      const chainJobs = jobs.filter((j) => chainJobIds.includes(j.job.id));

      const tail = boundedNumber(req.query.tail, 400, 1, 2000);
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

      const activeStatuses = new Set(["pending_approval", "queued", "running"]);
      const activeJob =
        chainJobs.find((j) => activeStatuses.has(j.job.status)) ??
        [...chainJobs].sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt))[0];

      res.json({
        events: allEvents.slice(-tail),
        activeJobId: activeJob?.job.id ?? rootId,
        jobs: chainJobs.map((j) => ({ job: j!.job, steps: j!.steps })),
      });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.use("/api", (_req, res) => res.status(404).json({ error: "not_found" }));

  return app;
}

/** HTTP helper */
function request(
  app: express.Express,
  method: string,
  path: string,
  opts?: { cookie?: string }
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("no address"));
        return;
      }
      const port = addr.port;
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method,
          headers: opts?.cookie ? { cookie: opts.cookie } : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 500,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf-8"),
            });
            server.close();
          });
        }
      );
      req.on("error", (err) => {
        server.close();
        reject(err);
      });
      req.end();
    });
  });
}

const authSettings = { adminPassword: "pw", sessionSecret: "secret" };
const validCookie = `ai_dev_team_session=${sessionCookieValue(authSettings)}`;

/** Monotonic timestamp helper for deterministic ordering in tests. */
let timestampOffset = 0;
function nextTimestamp(): string {
  timestampOffset += 1000;
  return new Date(Date.UTC(2026, 5, 21, 12, 0, 0) + timestampOffset).toISOString();
}

/** Seed helper: create a job with given status and events */
async function seedJob(
  store: InMemoryJobStore,
  overrides: {
    title?: string;
    prompt?: string;
    mode?: string;
    status?: string;
  } = {}
): Promise<Awaited<ReturnType<InMemoryJobStore["createJob"]>>> {
  const workspace = {
    id: "demo",
    label: "Demo",
    path: "/tmp/demo",
    isolation: { mode: "shared" as const, cleanup: "never" as const, subagents: "shared" as const },
  };
  const job = await store.createJob(
    {
      workspaceId: "demo",
      title: overrides.title ?? "Test Job",
      prompt: overrides.prompt ?? "Do something",
      mode: (overrides.mode as any) ?? "full",
      status: (overrides.status as any) ?? "completed",
    },
    workspace,
    ["planner"]
  );
  // Override createdAt for deterministic ordering (all jobs otherwise get the same ms)
  const ts = nextTimestamp();
  job.job.createdAt = ts;
  job.job.updatedAt = ts;
  return job;
}

/** Append a session.forked/continued/resumed/promoted event to establish parentage */
async function seedSessionLink(
  store: InMemoryJobStore,
  childJobId: string,
  parentJobId: string,
  type: "session.forked" | "session.continued" | "session.resumed" | "session.promoted"
) {
  return store.appendEvent({
    jobId: childJobId,
    type,
    message: `${type} from ${parentJobId}`,
    payload: { parentJobId },
  });
}

describe("sessions tree and events routes", () => {
  it("returns 401 when unauthenticated", async () => {
    const store = new InMemoryJobStore();
    const app = createSessionsTestApp(store);
    const r = await request(app, "GET", "/api/sessions/tree");
    expect(r.status).toBe(401);
  });

  it("tree: computes rootJobId for a linear chain (root → continued → promoted)", async () => {
    const store = new InMemoryJobStore();
    const app = createSessionsTestApp(store);

    // Create root job
    const root = await seedJob(store, { title: "Root Session", status: "completed" });
    const rootId = root.job.id;

    // Create continued child
    const child = await seedJob(store, { title: "Root Session (continued)", status: "completed" });
    await seedSessionLink(store, child.job.id, rootId, "session.continued");

    // Create promoted grandchild
    const grandchild = await seedJob(store, {
      title: "Root Session (continued) (build)",
      status: "completed",
    });
    await seedSessionLink(store, grandchild.job.id, child.job.id, "session.promoted");

    const r = await request(app, "GET", "/api/sessions/tree", {
      cookie: validCookie,
    });
    expect(r.status).toBe(200);
    const payload = JSON.parse(r.body);

    // Should have exactly 1 thread
    expect(payload.threads).toHaveLength(1);
    expect(payload.threads[0].rootJobId).toBe(rootId);
    expect(payload.threads[0].title).toBe("Root Session");
    expect(payload.threads[0].activeJobId).toBe(grandchild.job.id); // latest by createdAt

    // All 3 nodes should have rootJobId = rootId
    expect(payload.nodes).toHaveLength(3);
    for (const node of payload.nodes) {
      expect(node.rootJobId).toBe(rootId);
    }
  });

  it("tree: groups fork sibling under same root, but chain excludes it", async () => {
    const store = new InMemoryJobStore();
    const app = createSessionsTestApp(store);

    const root = await seedJob(store, { title: "Root", status: "completed" });
    const rootId = root.job.id;

    const continued = await seedJob(store, { title: "Root (continued)", status: "completed" });
    await seedSessionLink(store, continued.job.id, rootId, "session.continued");

    const forked = await seedJob(store, { title: "Root (fork)", status: "completed" });
    await seedSessionLink(store, forked.job.id, rootId, "session.forked");

    // Tree: both children grouped under root (1 thread)
    const treeRes = await request(app, "GET", "/api/sessions/tree", {
      cookie: validCookie,
    });
    expect(treeRes.status).toBe(200);
    const treePayload = JSON.parse(treeRes.body);
    expect(treePayload.threads).toHaveLength(1);
    expect(treePayload.threads[0].rootJobId).toBe(rootId);
    expect(treePayload.nodes).toHaveLength(3);
    // All nodes share the same root
    for (const node of treePayload.nodes) {
      expect(node.rootJobId).toBe(rootId);
    }

    // Events: linear chain includes continued but not forked
    const eventsRes = await request(
      app,
      "GET",
      `/api/sessions/${rootId}/events?tail=400`,
      { cookie: validCookie }
    );
    expect(eventsRes.status).toBe(200);
    const eventsPayload = JSON.parse(eventsRes.body);

    // chainJobs should include root and continued, but NOT forked
    const chainJobIds = eventsPayload.jobs.map(
      (j: { job: { id: string } }) => j.job.id
    );
    expect(chainJobIds).toContain(rootId);
    expect(chainJobIds).toContain(continued.job.id);
    expect(chainJobIds).not.toContain(forked.job.id);
  });

  it("events: returns merged events sorted by createdAt then id", async () => {
    const store = new InMemoryJobStore();
    const app = createSessionsTestApp(store);

    // Root with two user-visible events (+1 auto job.created from createJob)
    const root = await seedJob(store, { title: "Root", status: "completed" });
    const rootId = root.job.id;
    await store.appendEvent({
      jobId: rootId,
      type: "user.message",
      message: "First question",
      payload: {},
    });
    await store.appendEvent({
      jobId: rootId,
      type: "message",
      message: "First answer",
      payload: {},
    });

    // Continued child with link event + two user-visible events (+1 auto job.created)
    const child = await seedJob(store, { title: "Root (continued)", status: "completed" });
    await seedSessionLink(store, child.job.id, rootId, "session.continued");
    await store.appendEvent({
      jobId: child.job.id,
      type: "session.continuation.message",
      message: "Second question",
      payload: {},
    });
    await store.appendEvent({
      jobId: child.job.id,
      type: "message",
      message: "Second answer",
      payload: {},
    });

    const r = await request(
      app,
      "GET",
      `/api/sessions/${rootId}/events?tail=400`,
      { cookie: validCookie }
    );
    expect(r.status).toBe(200);
    const payload = JSON.parse(r.body);

    // Root: 1 job.created + 2 user = 3 events
    // Child: 1 job.created + 1 session.continued + 1 continuation.message + 1 message = 4 events
    // Total: 7 events
    expect(payload.events).toHaveLength(7);

    // Each event should carry its own jobId
    for (const event of payload.events) {
      expect(typeof event.jobId).toBe("string");
    }

    // Events should be in chronological order (sorted by createdAt)
    for (let i = 1; i < payload.events.length; i++) {
      const prev = payload.events[i - 1].createdAt;
      const curr = payload.events[i].createdAt;
      expect(prev.localeCompare(curr)).toBeLessThanOrEqual(0);
    }

    // Root events should come before child events (since root was created first)
    const rootEvents = payload.events.filter(
      (e: { jobId: string }) => e.jobId === rootId
    );
    const childEvents = payload.events.filter(
      (e: { jobId: string }) => e.jobId === child.job.id
    );
    expect(rootEvents).toHaveLength(3);
    expect(childEvents).toHaveLength(4);

    // activeJobId should be the latest (child)
    expect(payload.activeJobId).toBe(child.job.id);
  });

  it("events: activeJobId reflects the active job (queued/running)", async () => {
    const store = new InMemoryJobStore();
    const app = createSessionsTestApp(store);

    const root = await seedJob(store, { title: "Root", status: "completed" });
    const rootId = root.job.id;

    const child = await seedJob(store, {
      title: "Root (continued)",
      status: "running", // active!
    });
    await seedSessionLink(store, child.job.id, rootId, "session.continued");

    const r = await request(
      app,
      "GET",
      `/api/sessions/${rootId}/events?tail=400`,
      { cookie: validCookie }
    );
    expect(r.status).toBe(200);
    const payload = JSON.parse(r.body);
    expect(payload.activeJobId).toBe(child.job.id);
  });

  it("events: returns 404 for unknown rootId", async () => {
    const store = new InMemoryJobStore();
    const app = createSessionsTestApp(store);

    const r = await request(
      app,
      "GET",
      "/api/sessions/nonexistent/events?tail=400",
      { cookie: validCookie }
    );
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body).error).toBe("root_not_found");
  });

  it("events: degenerate single-job thread returns only that job's events", async () => {
    const store = new InMemoryJobStore();
    const app = createSessionsTestApp(store);

    const root = await seedJob(store, { title: "Solo", status: "completed" });
    const rootId = root.job.id;
    await store.appendEvent({
      jobId: rootId,
      type: "user.message",
      message: "Solo question",
      payload: {},
    });

    const r = await request(
      app,
      "GET",
      `/api/sessions/${rootId}/events?tail=400`,
      { cookie: validCookie }
    );
    expect(r.status).toBe(200);
    const payload = JSON.parse(r.body);
    // 1 auto job.created + 1 user.message = 2 events
    expect(payload.events).toHaveLength(2);
    expect(payload.activeJobId).toBe(rootId);
    expect(payload.jobs).toHaveLength(1);
  });

  it("tree: multiple independent roots produce separate threads", async () => {
    const store = new InMemoryJobStore();
    const app = createSessionsTestApp(store);

    const root1 = await seedJob(store, { title: "Thread A", status: "completed" });
    const root2 = await seedJob(store, { title: "Thread B", status: "completed" });

    const r = await request(app, "GET", "/api/sessions/tree", {
      cookie: validCookie,
    });
    expect(r.status).toBe(200);
    const payload = JSON.parse(r.body);
    expect(payload.threads).toHaveLength(2);

    const threadA = payload.threads.find(
      (t: { rootJobId: string }) => t.rootJobId === root1.job.id
    );
    const threadB = payload.threads.find(
      (t: { rootJobId: string }) => t.rootJobId === root2.job.id
    );
    expect(threadA).toBeTruthy();
    expect(threadB).toBeTruthy();
    expect(threadA.title).toBe("Thread A");
    expect(threadB.title).toBe("Thread B");
  });

  it("events: multiple events from different jobs with the same numeric id are both present", async () => {
    // NOTE: InMemoryJobStore uses a global counter so ids are naturally unique.
    // But we verify that the event objects carry distinct jobId fields,
    // ensuring the client-side ${jobId}:${id} dedupe key works.
    const store = new InMemoryJobStore();
    const app = createSessionsTestApp(store);

    const root = await seedJob(store, { title: "Root", status: "completed" });
    const rootId = root.job.id;

    const child = await seedJob(store, { title: "Root (continued)", status: "completed" });
    await seedSessionLink(store, child.job.id, rootId, "session.continued");

    // Append events to both
    await store.appendEvent({
      jobId: rootId,
      type: "message",
      message: "from root",
      payload: {},
    });
    await store.appendEvent({
      jobId: child.job.id,
      type: "message",
      message: "from child",
      payload: {},
    });

    const r = await request(
      app,
      "GET",
      `/api/sessions/${rootId}/events?tail=400`,
      { cookie: validCookie }
    );
    expect(r.status).toBe(200);
    const payload = JSON.parse(r.body);

    // Both user-added events present (each carries its jobId)
    const rootEvent = payload.events.find(
      (e: { jobId: string; message: string }) => e.jobId === rootId && e.message === "from root"
    );
    const childEvent = payload.events.find(
      (e: { jobId: string; message: string }) => e.jobId === child.job.id && e.message === "from child"
    );
    expect(rootEvent).toBeTruthy();
    expect(childEvent).toBeTruthy();
    expect(rootEvent.message).toBe("from root");
    expect(childEvent.message).toBe("from child");
  });
});
