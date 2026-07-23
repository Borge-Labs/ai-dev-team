import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  artifactId,
  artifactPath,
  captureScreenshots,
  detectDevServerScript,
  planVisualCaptures,
  resolveVisualArtifactsRoot,
  resolveVisualConfig,
  type VisualVerificationConfig,
  type VisualViewport
} from "./visual.js";

// Re-import slug since it's not exported; test via artifactId
function slug(route: string): string {
  // Re-implement for test verification
  let s = route.trim();
  if (s === "/" || s === "") return "root";
  s = s.replace(/^\/+/, "").replace(/\/+$/, "");
  s = s.replace(/[^a-zA-Z0-9_-]/g, "-");
  s = s.replace(/-+/g, "-").replace(/^-|-$/g, "");
  return s || "root";
}

const defaultViewports: VisualViewport[] = [
  { id: "mobile", label: "Mobile", width: 390, height: 844 },
  { id: "desktop", label: "Desktop", width: 1280, height: 800 }
];

const defaultConfig: VisualVerificationConfig = {
  enabled: true,
  mode: "advisory",
  routes: ["/"],
  viewports: defaultViewports,
  readyPath: "/",
  readyTimeoutMs: 30_000,
  captureTimeoutMs: 30_000,
  baseUrl: "http://127.0.0.1"
};

describe("captureScreenshots browser target gate", () => {
  it("fails clearly before capture when the default browser-free runner is used", async () => {
    const previous = process.env.AI_DEV_TEAM_PLAYWRIGHT_PREINSTALLED;
    process.env.AI_DEV_TEAM_PLAYWRIGHT_PREINSTALLED = "0";
    try {
      await expect(captureScreenshots("http://127.0.0.1", [], "/tmp", "job", { captureTimeoutMs: 1000 }))
        .rejects.toThrow(/AI_DEV_TEAM_RUNNER_TARGET=browser/);
    } finally {
      if (previous === undefined) delete process.env.AI_DEV_TEAM_PLAYWRIGHT_PREINSTALLED;
      else process.env.AI_DEV_TEAM_PLAYWRIGHT_PREINSTALLED = previous;
    }
  });
});

describe("planVisualCaptures", () => {
  it("produces cartesian product of routes × viewports", () => {
    const config = { ...defaultConfig, routes: ["/", "/login"] };
    const captures = planVisualCaptures(config);
    expect(captures).toHaveLength(4);
    expect(captures[0]).toEqual({ route: "/", viewport: defaultViewports[0] });
    expect(captures[1]).toEqual({ route: "/", viewport: defaultViewports[1] });
    expect(captures[2]).toEqual({ route: "/login", viewport: defaultViewports[0] });
    expect(captures[3]).toEqual({ route: "/login", viewport: defaultViewports[1] });
  });

  it("caps at 8 captures", () => {
    const config = {
      ...defaultConfig,
      routes: ["/", "/a", "/b", "/c", "/d"],
      viewports: defaultViewports
    };
    const captures = planVisualCaptures(config);
    expect(captures).toHaveLength(8); // 5 routes × 2 viewports = 10, capped at 8
  });
});

describe("slug / artifactId", () => {
  it("converts / to root", () => {
    expect(slug("/")).toBe("root");
    expect(slug("")).toBe("root");
  });

  it("converts /login to login", () => {
    expect(slug("/login")).toBe("login");
  });

  it("converts nested paths", () => {
    expect(slug("/deep/nested")).toBe("deep-nested");
  });

  it("produces stable artifact IDs", () => {
    const id = artifactId("job-123", "/", { id: "mobile" });
    expect(id).toBe("job-123--root--mobile");
  });
});

describe("artifactPath", () => {
  it("resolves under root/jobId/", () => {
    const root = "/tmp/artifacts";
    const path = artifactPath(root, "job-1", "artifact-a");
    const expected = resolve(join(root, "job-1", "artifact-a.png"));
    expect(path).toBe(expected);
  });

  it("rejects traversal via jobId", () => {
    expect(() => artifactPath("/tmp/artifacts", "../escape", "ok")).toThrow("traversal");
  });

  it("rejects traversal via artifactId", () => {
    expect(() => artifactPath("/tmp/artifacts", "job-1", "../escape")).toThrow("traversal");
  });
});

describe("resolveVisualConfig", () => {
  it("returns defaults when nothing provided", () => {
    const result = resolveVisualConfig(null, null);
    expect(result.enabled).toBe(false);
    expect(result.mode).toBe("advisory");
    expect(result.routes).toEqual(["/"]);
    expect(result.viewports).toEqual(defaultViewports);
    expect(result.baseUrl).toBe("http://127.0.0.1");
  });

  it("uses workflow config as base", () => {
    const result = resolveVisualConfig({ enabled: true, mode: "required" }, null);
    expect(result.enabled).toBe(true);
    expect(result.mode).toBe("required");
    expect(result.routes).toEqual(["/"]); // default filled
  });

  it("workspace override wins", () => {
    const result = resolveVisualConfig(
      { enabled: false, routes: ["/"] },
      { enabled: true, routes: ["/dashboard"] }
    );
    expect(result.enabled).toBe(true);
    expect(result.routes).toEqual(["/dashboard"]);
  });
});

describe("resolveVisualArtifactsRoot", () => {
  it("uses explicit artifactsRoot", () => {
    const root = resolveVisualArtifactsRoot(
      { artifactsRoot: "/custom/artifacts" },
      { path: "/workspaces/demo" }
    );
    expect(root).toBe(resolve("/custom/artifacts"));
  });

  it("defaults to workspace .ai-dev-team/visual", () => {
    const root = resolveVisualArtifactsRoot({}, { path: "/workspaces/demo" });
    expect(root).toBe(resolve(join("/workspaces/demo", ".ai-dev-team", "visual")));
  });
});

describe("detectDevServerScript", () => {
  it("returns null for no package.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-visual-"));
    const result = await detectDevServerScript(dir);
    expect(result).toBeNull();
  });

  it("returns null for package.json without dev/start/preview/serve", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-visual-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { build: "tsc", test: "vitest" } }));
    const result = await detectDevServerScript(dir);
    expect(result).toBeNull();
  });

  it("detects dev script", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-visual-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
    const result = await detectDevServerScript(dir);
    expect(result).not.toBeNull();
    expect(result!.scriptName).toBe("dev");
    expect(result!.command.label).toBe("dev");
  });

  it("detects start script when dev absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-visual-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
    const result = await detectDevServerScript(dir);
    expect(result).not.toBeNull();
    expect(result!.scriptName).toBe("start");
  });

  it("detects preview when dev/start absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-visual-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { preview: "vite preview" } }));
    const result = await detectDevServerScript(dir);
    expect(result).not.toBeNull();
    expect(result!.scriptName).toBe("preview");
  });

  it("honors serverCommand override", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-visual-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
    const result = await detectDevServerScript(dir, {
      serverCommand: { label: "custom", command: "node", args: ["server.js"] }
    });
    expect(result).not.toBeNull();
    expect(result!.scriptName).toBe("configured");
    expect(result!.command.label).toBe("custom");
    expect(result!.command.command).toBe("node");
  });

  it("prefers dev over start over preview over serve", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-visual-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({
      scripts: { serve: "python -m http.server", preview: "vite preview", dev: "vite", start: "node server.js" }
    }));
    const result = await detectDevServerScript(dir);
    expect(result).not.toBeNull();
    expect(result!.scriptName).toBe("dev");
  });
});
