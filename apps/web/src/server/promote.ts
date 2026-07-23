import type { JobEvent, JobWithSteps } from "@borge-labs/ai-dev-team-core";

type JobRecord = JobWithSteps | null;
const MAX_PROMOTED_PLAN_CHARS = 14000;

export function compactJobTranscript(job: JobRecord, events: JobEvent[]): string {
  if (!job) return "";
  const lines = [
    `Task: ${job.job.prompt}`,
    `Status: ${job.job.status}`,
    ...job.steps.filter((step) => step.summary).map((step) => `${step.role}: ${step.summary}`),
    ...events
      .filter((event) => ["review.status", "subagent.completed", "pipeline.completed", "pipeline.failed", "pipeline.aborted"].includes(event.type))
      .map((event) => `${event.type}: ${event.message}`)
  ];
  return lines.join("\n").slice(0, 12000);
}

export function promotePlanPrompt(job: JobRecord, events: JobEvent[], instruction: string): string {
  const finalPlan = planArtifactText(job, events);
  const parts = [
    "Build from the completed planning session below.",
    "Treat the final plan/report as the source of truth. Use the original planning request only as background.",
    "If the final plan/report is missing or only generic status text, stop and report blocked_plan_artifact_missing instead of implementing from the original request.",
    "Do not create or commit generated planning artifact files in the target repository, including docs/planning-artifacts/** or .ai-dev-team/**. The planning artifacts already live in AI Dev Team; only commit product code, tests, and intentionally requested human-facing docs.",
    `Source plan job: ${job?.job.id ?? "unknown"}`,
    "",
    "Final plan/report:",
    finalPlan || "MISSING_SUBSTANTIVE_PLAN_ARTIFACT",
    "",
    "Original planning request (background only):",
    job?.job.prompt ?? "",
    "",
    "Implementation instruction:",
    instruction || "Implement the final plan in the repository, keep the change scoped, run targeted verification, and open/publish the normal build artifacts for this workspace."
  ];
  return parts.join("\n").slice(0, 50000);
}

export function promotePlanApprovalPrompt(job: JobRecord, instruction: string): string {
  const lines = [
    `Promote completed plan job ${job?.job.id ?? "unknown"} to a full build.`,
    "",
    "The build job will use the completed plan/report as the implementation source of truth, edit the isolated workspace, run targeted verification, and publish the normal build artifacts such as a PR when available."
  ];
  if (instruction.trim()) {
    lines.push("", "Additional build instruction:", instruction.trim());
  }
  return lines.join("\n").slice(0, 3500);
}

export function continueSessionPrompt(job: JobRecord, events: JobEvent[], instruction: string): string {
  const summary = compactJobTranscript(job, events);
  const recentUserMessages = events
    .filter((event) => event.type === "user.message")
    .slice(-8)
    .map((event) => `- ${event.message}`)
    .join("\n");
  const latest = instruction.trim();
  const parts = [
    "Continue the AI Dev Team browser session below.",
    "Treat this as the next user turn in the same conversation, with the previous run as compact context.",
    "Use the current repository/workspace state as it exists now. Do not repeat completed work unless the latest user message asks for it.",
    "If the latest message is a question or status request, answer with the best current facts in the final report. If it requests implementation, make scoped edits, run targeted verification, and publish the normal artifacts for this workspace.",
    "Preserve unrelated user changes and continue from the prior session's decisions, caveats, and artifacts.",
    `Source job: ${job?.job.id ?? "unknown"}`,
    `Source status: ${job?.job.status ?? "unknown"}`,
    "",
    "Previous session compact transcript:",
    summary || "No prior transcript was available.",
    "",
    "Recent live user messages in the previous run:",
    recentUserMessages || "None recorded.",
    "",
    "Latest user message:",
    latest
  ];
  return parts.join("\n").slice(0, 50000);
}

export function planArtifactText(job: JobRecord, events: JobEvent[]): string {
  if (!job) return "";
  const sections: Array<{ label: string; text: string; score: number }> = [];
  for (const event of [...events].reverse()) {
    if (!["pipeline.completed", "planning.tandem.reviewed", "planning.gate.status"].includes(event.type)) continue;
    const payload = event.payload ?? {};
    addCandidate(sections, "Terminal full report", stringPayload(payload, "fullReport"), 110);
    addCandidate(sections, "Terminal summary", stringPayload(payload, "summary"), 80);
    addCandidate(sections, "Terminal Slack summary", stringPayload(payload, "slackSummary"), 60);
  }
  for (const step of job.steps) {
    if (step.status !== "completed" || !step.summary) continue;
    const role = String(step.role || "");
    const score = role.includes("orchestrator")
      ? 100
      : role.includes("planner") || role.includes("reviewer")
        ? 90
        : role.includes("worker")
          ? 75
          : 65;
    addCandidate(sections, `Step ${role}`, step.summary, score);
  }
  for (const event of events) {
    if (!["step.completed", "subagent.completed", "delegation.completed"].includes(event.type)) continue;
    addCandidate(sections, `Event ${event.type}`, stringPayload(event.payload ?? {}, "summary"), 55);
  }
  const unique = dedupeSections(sections).sort((left, right) => right.score - left.score);
  return assembleSections(unique, MAX_PROMOTED_PLAN_CHARS);
}

function addCandidate(sections: Array<{ label: string; text: string; score: number }>, label: string, value: string | null, score: number): void {
  const text = curatePlanText(value);
  if (!isSubstantivePlanText(text)) return;
  sections.push({ label, text, score: score + planContentScore(text) });
}

function dedupeSections(sections: Array<{ label: string; text: string; score: number }>): Array<{ label: string; text: string; score: number }> {
  const seen = new Set<string>();
  const unique: Array<{ label: string; text: string; score: number }> = [];
  for (const section of sections) {
    const key = section.text.replace(/\s+/g, " ").slice(0, 500);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(section);
  }
  return unique;
}

function normalizePlanText(value: string | null): string {
  return String(value ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

function curatePlanText(value: string | null): string {
  let text = normalizePlanText(value);
  const start = firstPlanSignalIndex(text);
  if (start > 0) {
    text = text.slice(start).trim();
  }
  const cleanedLines = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => !isProcessChatterLine(line));
  return dedupeRepeatedLines(cleanedLines).join("\n").replace(/\n{4,}/g, "\n\n\n").trim();
}

function firstPlanSignalIndex(text: string): number {
  const signals = [
    /^##\s+(?:Implementation Plan|Acceptance|Revision Complete|Review:|Handoff|Navigation\/Header|Intent Brief)/im,
    /\b(?:The revised artifact is written|The Intent Brief is written|Acceptance, Risk, and Test Plan|Files to modify|Target files|Recommended approach)\b/i
  ];
  const indexes = signals
    .map((signal) => text.search(signal))
    .filter((index) => index >= 0);
  return indexes.length ? Math.min(...indexes) : 0;
}

function isProcessChatterLine(line: string): boolean {
  const clean = line.trim();
  if (!clean) return false;
  return /^(?:now let me|let me|i'll|i will|good\.|great\.|excellent\.|next,|looking at|this confirms)\b/i.test(clean);
}

function dedupeRepeatedLines(lines: string[]): string[] {
  const counts = new Map<string, number>();
  const output: string[] = [];
  for (const line of lines) {
    const key = line.trim().replace(/\s+/g, " ");
    if (!key) {
      output.push(line);
      continue;
    }
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    if (count < 3) output.push(line);
  }
  return output;
}

function planContentScore(text: string): number {
  let score = 0;
  if (/\bimplementation plan\b/i.test(text)) score += 30;
  if (/\bacceptance\b|\brisk\b|\btest plan\b|\bverification\b/i.test(text)) score += 25;
  if (/\bfiles? to (?:modify|create)|\btarget files?\b|\bmodify:\b/i.test(text)) score += 20;
  if (/\bopen questions?\b|\bnon-goals?\b|\bassumptions?\b/i.test(text)) score += 10;
  if (/\binventory\b|\bhandoff\b/i.test(text)) score -= 10;
  return score;
}

function assembleSections(sections: Array<{ label: string; text: string; score: number }>, maxChars: number): string {
  const output: string[] = [];
  let remaining = maxChars;
  for (const section of sections) {
    if (remaining < 800) break;
    const heading = `## ${section.label}\n`;
    const textBudget = Math.min(sectionLimit(section), remaining - heading.length);
    const text = trimSectionText(section.text, textBudget);
    if (!isSubstantivePlanText(text)) continue;
    const rendered = `${heading}${text}`;
    output.push(rendered);
    remaining -= rendered.length + 2;
  }
  return output.join("\n\n").trim();
}

function sectionLimit(section: { label: string; text: string; score: number }): number {
  if (/implementation plan|acceptance|risk|test plan/i.test(section.text)) return 5000;
  if (/orchestrator/i.test(section.label)) return 3500;
  if (/planner|reviewer/i.test(section.label)) return 2500;
  if (/worker|handoff|inventory/i.test(section.label + "\n" + section.text)) return 1800;
  return 2200;
}

function trimSectionText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const hard = Math.max(300, maxChars - 28);
  const slice = text.slice(0, hard);
  const boundary = Math.max(slice.lastIndexOf("\n\n"), slice.lastIndexOf("\n- "), slice.lastIndexOf("\n## "));
  const trimmed = boundary > 700 ? slice.slice(0, boundary).trimEnd() : slice.trimEnd();
  return `${trimmed}\n\n[section truncated]`;
}

function isSubstantivePlanText(value: string): boolean {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length < 120) return false;
  if (/^job finished with status:\s*\w+\.?$/i.test(clean)) return false;
  if (/^(planning|pipeline|job|review report|test report)\s+(completed|finished|aborted|failed)\.?$/i.test(clean)) return false;
  if (/^aborted by user\.?$/i.test(clean)) return false;
  return true;
}

function stringPayload(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value : null;
}
