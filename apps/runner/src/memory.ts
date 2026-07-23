import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { AppConfig, WorkspaceConfig } from "@borge-labs/ai-dev-team-core";

export async function loadProjectMemory(config: AppConfig, workspace: WorkspaceConfig): Promise<string> {
  if (!config.memory.enabled) return "";
  const files = workspace.instructionFiles ?? config.memory.instructionFiles;
  const chunks: string[] = [];
  let remaining = config.memory.maxBytes;
  if (config.memory.failurePatterns.length && remaining > 0) {
    const patterns = [
      "## Learned failure patterns",
      ...config.memory.failurePatterns.map((pattern) => `- ${pattern}`)
    ].join("\n");
    const clipped = patterns.slice(0, remaining);
    remaining -= clipped.length;
    chunks.push(clipped.trim());
  }
  for (const file of files) {
    if (remaining <= 0) break;
    const path = isAbsolute(file) ? file : resolve(workspace.path, file);
    const content = await readFile(path, "utf8").catch(() => "");
    if (!content.trim()) continue;
    const clipped = content.slice(0, remaining);
    remaining -= clipped.length;
    chunks.push(`## ${file}\n${clipped.trim()}`);
  }
  return chunks.join("\n\n");
}
