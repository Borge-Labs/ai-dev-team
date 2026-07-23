import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AppConfig, WorkspaceConfig } from "@borge-labs/ai-dev-team-core";
import { loadProjectMemory } from "./memory.js";

describe("loadProjectMemory", () => {
  it("includes configured learned failure patterns before instruction files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-dev-team-memory-"));
    await mkdir(join(dir, ".ai-dev-team"));
    await writeFile(join(dir, "AGENTS.md"), "Repo instructions");
    const config = {
      memory: {
        enabled: true,
        instructionFiles: ["AGENTS.md"],
        maxBytes: 65536,
        failurePatterns: ["Prefer runner-observed validation over model claims."]
      }
    } as AppConfig;
    const workspace = { id: "demo", label: "Demo", path: dir } as WorkspaceConfig;

    const memory = await loadProjectMemory(config, workspace);

    expect(memory).toContain("## Learned failure patterns");
    expect(memory.indexOf("Prefer runner-observed validation")).toBeLessThan(memory.indexOf("## AGENTS.md"));
    expect(memory).toContain("Repo instructions");
  });
});
