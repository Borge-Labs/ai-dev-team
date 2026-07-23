import type { Job, JobStore, PipelineContext, WorkspaceConfig } from "@borge-labs/ai-dev-team-core";

// A tiny, curated per-repo "learnings" note that replaces the old embedding context index.
// It is distilled once per job (by a cheap model, in the pipeline) and injected once at the start
// of the next run for the same repo - durable facts grep can't give (build/test commands, stack,
// conventions, gotchas). No embeddings, no per-step retrieval, no vector store.

const MAX_MEMORY_BYTES = 2400;

export function repoMemoryEnabled(): boolean {
  return (process.env.AI_DEV_TEAM_REPO_MEMORY ?? "on").trim().toLowerCase() !== "off";
}

export function repoMemoryId(workspace: WorkspaceConfig): string {
  return workspace.source?.type === "github" ? workspace.source.repository : workspace.id;
}

export async function loadRepoMemory(store: JobStore, job: Job, workspace: WorkspaceConfig): Promise<string> {
  if (!repoMemoryEnabled()) return "";
  const memory = await store.getRepoMemory({ repoId: repoMemoryId(workspace) }).catch(() => null);
  return memory?.learnings?.trim() ?? "";
}

export async function saveRepoMemory(store: JobStore, job: Job, workspace: WorkspaceConfig, learnings: string): Promise<void> {
  const trimmed = learnings.replace(/```[a-z]*\n?|```/g, "").trim().slice(0, MAX_MEMORY_BYTES);
  if (!trimmed) return;
  await store.saveRepoMemory({ repoId: repoMemoryId(workspace), learnings: trimmed });
}

export function repoMemoryBlock(memory: string): string {
  return memory.trim() ? `Learned facts about this repository (from past runs):\n${memory.trim()}` : "";
}

// Deterministic v1: merge the durable facts from this job into the existing per-repo note.
// (A future upgrade can replace this with a cheap-model distillation via a tool-less engine call.)
export function buildRepoMemoryNote(existing: string, job: Job, context: PipelineContext, outcome: Job["status"], diff: { stat: string; diff: string } | null): string {
  const files = filesFromDiffStat(diff?.stat ?? "").slice(0, 8);
  const verify = context.history
    .filter((item) => /verification|smoke|test|build/.test(item.purpose))
    .map((item) => firstLine(item.summary))
    .filter(Boolean)
    .slice(-3);
  const newLines = [
    `- ${outcome === "completed" ? "OK" : outcome} - ${firstLine(job.prompt).slice(0, 90)}${files.length ? ` [${files.join(", ")}]` : ""}`,
    ...verify.map((line) => `- verify: ${line.slice(0, 120)}`)
  ];
  const merged = [...existing.split("\n"), ...newLines].map((line) => line.trim()).filter(Boolean);
  return [...new Set(merged)].slice(-14).join("\n");
}

function firstLine(value: string): string {
  return value.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

function filesFromDiffStat(stat: string): string[] {
  return stat.split(/\r?\n/)
    .map((line) => line.split("|")[0]?.trim())
    .filter((value): value is string => Boolean(value && !value.includes("files changed")))
    .slice(0, 30);
}
