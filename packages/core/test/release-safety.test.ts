import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("Docker build context", () => {
  it("excludes private environment/config overlays while retaining public examples", async () => {
    const patterns = (await readFile(".dockerignore", "utf8"))
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    expect(patterns).toContain(".env.*");
    expect(patterns).toContain("!.env.example");
    expect(patterns.indexOf("!.env.example")).toBeGreaterThan(patterns.indexOf(".env.*"));
    expect(patterns).toContain("ai-dev-team.yaml");
    expect(patterns).toContain("workspaces");
    expect(patterns).toContain("logs");
    expect(patterns).toContain("**/dist");
    expect(patterns).toContain("**/*.tsbuildinfo");

    // The exact synthetic private filenames used by the release probe are
    // covered, while neither public example is named by an exclusion rule.
    expect(patterns.some((pattern) => pattern === ".env.*" && ".env.local".startsWith(".env."))).toBe(true);
    expect(patterns.includes("ai-dev-team.yaml")).toBe(true);
    expect(patterns.includes(".env.example")).toBe(false);
    expect(patterns.includes("ai-dev-team.example.yaml")).toBe(false);
  });

  it("mounts repositories read-only in web while leaving the runner writable", async () => {
    const compose = await readFile("docker-compose.yml", "utf8");
    const web = compose.slice(compose.indexOf("  web:"), compose.indexOf("  runner:"));
    const runner = compose.slice(compose.indexOf("  runner:"), compose.indexOf("\nvolumes:"));
    expect(web).toContain("${AI_DEV_TEAM_WORKSPACES_DIR:-./workspaces}:/workspaces:ro");
    expect(runner).toContain("${AI_DEV_TEAM_WORKSPACES_DIR:-./workspaces}:/workspaces");
    expect(runner).not.toContain("${AI_DEV_TEAM_WORKSPACES_DIR:-./workspaces}:/workspaces:ro");
  });
});
