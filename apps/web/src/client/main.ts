import "./styles.css";

type RoleId = string;
type JobStatus = "pending_approval" | "queued" | "running" | "completed" | "failed" | "aborted";
type JobMode = "chat" | "full" | "plan" | "review" | "test";

interface GitHubRepositorySummary {
  id: string;
  label: string;
  fullName: string;
}

interface WorkspaceConfig {
  id: string;
  label: string;
  path: string;
}

interface AppConfig {
  workspaces: WorkspaceConfig[];
  githubRepositories: GitHubRepositorySummary[];
  slashCommands: Array<{ name: string; description?: string; prompt: string }>;
}

interface Job {
  id: string;
  workspaceId: string;
  workspacePath: string;
  title: string;
  mode: JobMode;
  prompt: string;
  status: JobStatus;
  currentStep: RoleId | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

interface JobStep {
  id: string;
  role: RoleId;
  status: string;
}

interface JobEvent {
  id: number;
  jobId: string;
  stepId: string | null;
  role: RoleId | null;
  type: string;
  message: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface JobWithSteps {
  job: Job;
  steps: JobStep[];
  pendingApproval?: { id: string; action: string | null } | null;
}

interface RepoClarificationSuggestion {
  kind: string;
  value: string;
  label: string;
  repository?: string;
  workspaceId?: string;
}

interface RepoClarification {
  prompt: string;
  message: string;
  suggestions: RepoClarificationSuggestion[];
}

interface ThreadSummary {
  rootJobId: string;
  title: string;
  activeJobId: string;
  activeJobStatus: JobStatus;
  createdAt: string;
}

interface State {
  authenticated: boolean;
  config: AppConfig | null;
  jobs: JobWithSteps[];
  threads: ThreadSummary[];
  selectedRootId: string | null;
  selectedJobId: string | null;
  selectedJob: JobWithSteps | null;
  rootJob: JobWithSteps | null;
  events: JobEvent[];
  repoClarification: RepoClarification | null;
  inspectorOpen: boolean;
  activityOpen: boolean;
  sidebarOpen: boolean;
  busy: boolean;
  error: string | null;
}

const state: State = {
  authenticated: false,
  config: null,
  jobs: [],
  threads: [],
  selectedRootId: null,
  selectedJobId: null,
  selectedJob: null,
  rootJob: null,
  events: [],
  repoClarification: null,
  inspectorOpen: false,
  activityOpen: false,
  sidebarOpen: false,
  busy: false,
  error: null
};

const EVENT_STREAM_TAIL = 400;
const MAX_BROWSER_EVENTS = 1200;
const INSPECTOR_ARTIFACT_TABS = [
  { id: "diff", label: "Diff" },
  { id: "test", label: "Test" },
  { id: "review", label: "Review" },
  { id: "policy", label: "Policy" },
  { id: "visual", label: "Visual" }
] as const;
let inspectorArtifactTab: string = "diff";

let eventSource: EventSource | null = null;
let liveRenderFrame: number | null = null;

void boot();

async function boot() {
  const session = await api<{ authenticated: boolean }>("/api/session", { allow401: true });
  state.authenticated = Boolean(session?.authenticated);
  if (state.authenticated) await loadApp();
  render();
}

async function loadApp() {
  const [config, tree] = await Promise.all([
    api<AppConfig>("/api/config"),
    api<{ threads: ThreadSummary[]; nodes: Array<{ job: Job; parentJobId: string | null; relation: string | null; rootJobId: string }> }>("/api/sessions/tree")
  ]);
  state.config = config;
  state.threads = tree.threads;
  // Keep jobs for fallback (inspector) - rebuild from tree data
  state.jobs = []; // The tree response doesn't include full JobWithSteps; we'll fetch on select
  if (!state.selectedRootId && state.threads[0]) {
    await selectThread(state.threads[0].rootJobId, false);
  } else if (state.selectedRootId) {
    await selectThread(state.selectedRootId, false);
  }
}

async function selectJob(jobId: string, shouldRender = true) {
  // Legacy shim: find the thread containing this job and select that thread.
  if (state.threads.length) {
    const tree = await api<{ threads: ThreadSummary[]; nodes: Array<{ job: Job; parentJobId: string | null; relation: string | null; rootJobId: string }> }>("/api/sessions/tree");
    state.threads = tree.threads;
    const node = tree.nodes.find((n) => n.job.id === jobId);
    if (node) {
      await selectThread(node.rootJobId, shouldRender);
      return;
    }
  }
  // Fallback: single-job mode
  state.selectedJobId = jobId;
  state.selectedRootId = null;
  state.rootJob = null;
  state.selectedJob = await api<JobWithSteps>(`/api/jobs/${encodeURIComponent(jobId)}`);
  state.events = [];
  state.repoClarification = null;
  state.activityOpen = false;
  startEventStream(jobId);
  if (shouldRender) render();
}

async function selectThread(rootId: string, shouldRender = true) {
  state.selectedRootId = rootId;
  state.selectedJobId = rootId;
  state.repoClarification = null;
  state.activityOpen = false;

  const merged = await api<{ events: JobEvent[]; activeJobId: string; jobs: JobWithSteps[] }>(`/api/sessions/${encodeURIComponent(rootId)}/events?tail=${EVENT_STREAM_TAIL}`);
  state.events = merged.events.slice(-MAX_BROWSER_EVENTS);
  state.selectedJob = merged.jobs.find((j) => j.job.id === merged.activeJobId) ?? merged.jobs[0] ?? null;
  state.rootJob = merged.jobs.find((j) => j.job.id === rootId) ?? merged.jobs[0] ?? null;
  state.selectedJobId = merged.activeJobId;

  // Refresh threads sidebar data
  try {
    const tree = await api<{ threads: ThreadSummary[] }>("/api/sessions/tree");
    state.threads = tree.threads;
  } catch { /* keep stale threads */ }

  startThreadEventStream(rootId);
  if (shouldRender) render();
}

function startNewChat() {
  state.selectedRootId = null;
  state.selectedJobId = null;
  state.selectedJob = null;
  state.rootJob = null;
  state.events = [];
  state.repoClarification = null;
  eventSource?.close();
  eventSource = null;
  render();
  focusComposer();
}

function startEventStream(jobId: string) {
  eventSource?.close();
  eventSource = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events?tail=${EVENT_STREAM_TAIL}`);
  eventSource.onmessage = (message) => {
    const event = JSON.parse(message.data) as JobEvent;
    if (!mergeEvent(event)) return;
    if (shouldRefreshForEvent(event.type)) {
      void refreshSelectedJob();
      return;
    }
    scheduleLiveRender();
  };
}

function startThreadEventStream(rootId: string) {
  eventSource?.close();
  eventSource = new EventSource(`/api/sessions/${encodeURIComponent(rootId)}/stream?tail=${EVENT_STREAM_TAIL}`);
  eventSource.onmessage = (message) => {
    const event = JSON.parse(message.data) as JobEvent;
    if (event.type === "session.active_changed") {
      const newActive = event.payload?.activeJobId as string | undefined;
      if (newActive && newActive !== state.selectedJobId) {
        state.selectedJobId = newActive;
        // Fetch the new active job details
        api<JobWithSteps>(`/api/jobs/${encodeURIComponent(newActive)}`).then((job) => {
          state.selectedJob = job;
          scheduleLiveRender();
        }).catch(() => {});
      }
      return;
    }
    if (!mergeEvent(event)) return;
    if (shouldRefreshForEvent(event.type)) {
      void refreshThread();
      return;
    }
    scheduleLiveRender();
  };
}

async function refreshSelectedJob() {
  if (!state.selectedJobId) return;
  const [job, jobs] = await Promise.all([
    api<JobWithSteps>(`/api/jobs/${encodeURIComponent(state.selectedJobId)}`),
    api<{ jobs: JobWithSteps[] }>("/api/jobs")
  ]);
  state.selectedJob = job;
  state.jobs = jobs.jobs;
  render();
}

async function refreshThread() {
  if (!state.selectedRootId) return;
  try {
    const [merged, tree] = await Promise.all([
      api<{ events: JobEvent[]; activeJobId: string; jobs: JobWithSteps[] }>(`/api/sessions/${encodeURIComponent(state.selectedRootId)}/events?tail=${EVENT_STREAM_TAIL}`),
      api<{ threads: ThreadSummary[] }>("/api/sessions/tree")
    ]);
    state.threads = tree.threads;
    state.events = merged.events.slice(-MAX_BROWSER_EVENTS);
    state.selectedJob = merged.jobs.find((j) => j.job.id === merged.activeJobId) ?? merged.jobs[0] ?? state.selectedJob;
    state.rootJob = merged.jobs.find((j) => j.job.id === (state.selectedRootId as string)) ?? merged.jobs[0] ?? state.rootJob;
    state.selectedJobId = merged.activeJobId;
    render();
  } catch {
    // Fallback: refresh just the active job
    if (state.selectedJobId) {
      const job = await api<JobWithSteps>(`/api/jobs/${encodeURIComponent(state.selectedJobId)}`);
      state.selectedJob = job;
      render();
    }
  }
}

function mergeEvent(event: JobEvent): boolean {
  // Dedupe by (jobId, id) - event ids are per-job sequences in Postgres (bigserial).
  if (state.events.some((existing) => existing.jobId === event.jobId && existing.id === event.id)) return false;
  state.events.push(event);
  if (state.events.length > MAX_BROWSER_EVENTS) state.events.splice(0, state.events.length - MAX_BROWSER_EVENTS);
  return true;
}

function scheduleLiveRender() {
  if (liveRenderFrame !== null) return;
  liveRenderFrame = window.requestAnimationFrame(() => {
    liveRenderFrame = null;
    renderConversationOnly();
  });
}

function shouldRefreshForEvent(type: string): boolean {
  return [
    "step.completed", "step.failed", "step.aborted",
    "pipeline.completed", "pipeline.failed", "pipeline.aborted",
    "job.intent.escalated", "job.retry", "job.aborted",
    "session.continued", "session.promoted", "session.forked", "session.resumed", "session.compacted",
    "external_action.approval_requested", "external_action.approved", "external_action.denied"
  ].includes(type);
}

/* ---------------------------------------------------------------- rendering */

function render() {
  const app = document.querySelector<HTMLDivElement>("#app");
  if (!app) return;
  app.innerHTML = state.authenticated ? workbenchTemplate() : loginTemplate();
  document.title = state.selectedJob ? `${state.selectedJob.job.title || "Chat"} · AI Dev Team` : "AI Dev Team";
  bindHandlers();
  stickToBottom();
}

function renderConversationOnly() {
  const conversation = document.querySelector<HTMLElement>("[data-conversation]");
  if (!conversation) {
    render();
    return;
  }
  const scroller = document.querySelector<HTMLElement>("[data-scroll]");
  const wasAtBottom = scroller ? isNearBottom(scroller) : true;
  conversation.innerHTML = conversationBodyTemplate();
  bindActivityToggle();
  if (wasAtBottom) stickToBottom();
}

function stickToBottom() {
  const scroller = document.querySelector<HTMLElement>("[data-scroll]");
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
}

function isNearBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 120;
}

function loginTemplate() {
  return `
    <main id="main-content" class="login" tabindex="-1">
      <form class="login-card" data-login-form>
        <p class="eyebrow">AI Dev Team</p>
        <h1>Sign in</h1>
        <label><span>Admin password</span>
          <input type="password" name="password" autocomplete="current-password" required autofocus />
        </label>
        ${state.error ? `<p class="form-error">${escapeHtml(state.error)}</p>` : ""}
        <button type="submit">Continue</button>
      </form>
    </main>`;
}

function workbenchTemplate() {
  return `
    <div class="shell">
      ${state.error ? `<div class="toast" role="alert" data-dismiss-error title="Dismiss">${escapeHtml(state.error)}</div>` : ""}
      ${sidebarLeftTemplate()}
      ${state.sidebarOpen ? `<div class="sidebar-backdrop" data-close-sidebar></div>` : ""}
      <main id="main-content" class="main" tabindex="-1">
        ${statusBarTemplate()}
        <div class="scroll" data-scroll>
          ${repoClarificationTemplate()}
          <div class="conversation" data-conversation>${conversationBodyTemplate()}</div>
        </div>
        ${composerTemplate()}
      </main>
      ${sidebarRightTemplate()}
    </div>`;
}

function sidebarLeftTemplate() {
  const items = state.threads.length
    ? state.threads.map(threadItem).join("")
    : `<p class="muted pad">No chats yet.</p>`;
  return `
    <aside class="sidebar${state.sidebarOpen ? " open" : ""}">
      <div class="sidebar-head">
        <span class="brand">AI Dev Team</span>
        <button class="btn primary sm" type="button" data-new-chat>New</button>
      </div>
      <div class="session-list">${items}</div>
    </aside>`;
}

function threadItem(thread: ThreadSummary) {
  const active = thread.rootJobId === state.selectedRootId ? " active" : "";
  return `
    <button class="session${active}" type="button" data-root-id="${escapeHtml(thread.rootJobId)}" title="${escapeHtml(thread.title)}">
      <span class="dot ${thread.activeJobStatus}"></span>
      <span class="session-title">${escapeHtml(thread.title || "Untitled")}</span>
    </button>`;
}

function statusBarTemplate() {
  const selected = state.selectedJob;
  if (!selected) {
    return `<header class="status-bar"><button class="menu-btn" type="button" data-toggle-sidebar aria-label="Sessions">☰</button><span class="status-title">New chat</span></header>`;
  }
  return `
    <header class="status-bar">
      <button class="menu-btn" type="button" data-toggle-sidebar aria-label="Sessions">☰</button>
      <span class="status-title" title="${escapeHtml(selected.job.title || selected.job.prompt)}">${escapeHtml(selected.job.title || selected.job.prompt || "Chat")}</span>
      <span class="pill ${selected.job.status}">${escapeHtml(statusLabel(selected.job.status))}</span>
      <div class="grow"></div>
      ${inspectorToggleTemplate()}
      ${actionButtons(selected)}
    </header>`;
}

function inspectorToggleTemplate() {
  const selected = state.selectedJob;
  if (!selected) return "";
  const label = state.inspectorOpen ? "Hide details" : "Details";
  return `<button class="btn sm ghost" type="button" data-toggle-inspector>${escapeHtml(label)}</button>`;
}

function actionButtons(selected: JobWithSteps) {
  const parts: string[] = [];
  const inactive = selected.job.status === "aborted" || selected.job.status === "failed";
  if (selected.pendingApproval && !inactive && (selected.pendingApproval.action || selected.job.status === "pending_approval")) {
    parts.push(`<button class="btn sm" type="button" data-approve>Approve</button>`);
    parts.push(`<button class="btn sm ghost" type="button" data-deny>Deny</button>`);
  }
  if (isActiveSessionStatus(selected.job.status)) {
    parts.push(`<button class="btn sm ghost" type="button" data-abort>Stop</button>`);
  }
  return parts.join("");
}

function sidebarRightTemplate() {
  if (!state.selectedJob || !state.inspectorOpen) return "";
  return `
    <aside class="sidebar-right" id="sidebar-inspector">
      ${sidebarRightContentTemplate()}
    </aside>`;
}

function sidebarRightContentTemplate() {
  return `
    <div class="inspector-tabs" role="tablist" aria-label="Session inspector">
      ${inspectorTabsTemplate()}
    </div>
    <div class="inspector-body" data-artifacts>${inspectorArtifactTemplate()}</div>
  `;
}

function inspectorTabsTemplate() {
  return INSPECTOR_ARTIFACT_TABS.map((tab) => {
    const active = inspectorArtifactTab === tab.id ? " active" : "";
    return `<button class="inspector-tab${active}" type="button" role="tab" aria-selected="${inspectorArtifactTab === tab.id}" data-artifact-tab="${tab.id}">${escapeHtml(tab.label)}</button>`;
  }).join("");
}

function inspectorArtifactTemplate(): string {
  if (inspectorArtifactTab === "diff") return inspectorDiffTemplate();
  if (inspectorArtifactTab === "test") return inspectorTestTemplate();
  if (inspectorArtifactTab === "review") return inspectorReviewTemplate();
  if (inspectorArtifactTab === "policy") return inspectorPolicyTemplate();
  if (inspectorArtifactTab === "visual") return inspectorVisualTemplate();
  return `<div class="inspector-empty">Select a tab.</div>`;
}

function inspectorDiffTemplate(): string {
  const diffEvent = [...state.events].reverse().find((event) => event.type === "workspace.diff");
  if (!diffEvent) return `<div class="inspector-empty">No workspace diff has been captured yet.</div>`;
  const stat = payloadString(diffEvent.payload, "stat");
  const diff = payloadString(diffEvent.payload, "diff");
  return `
    <div class="inspector-grid">
      ${stat ? `<pre class="inspector-log small">${escapeHtml(stat)}</pre>` : ""}
      ${diff ? `<pre class="inspector-log">${escapeHtml(diff)}</pre>` : `<div class="inspector-empty">No full diff payload was recorded.</div>`}
    </div>`;
}

function inspectorTestTemplate(): string {
  const testEvents = state.events.filter((event) => event.type.startsWith("verification."));
  if (!testEvents.length) return `<div class="inspector-empty">No test results recorded.</div>`;
  return `<div class="inspector-list">${testEvents.map((event) => `
    <article class="inspector-row">
      <span class="inspector-label">${escapeHtml(event.type.replace("verification.", ""))}</span>
      <span class="inspector-msg">${escapeHtml(truncate(event.message, 300))}</span>
    </article>`).join("")}</div>`;
}

function inspectorReviewTemplate(): string {
  const reviewEvents = state.events.filter((event) => event.type.startsWith("review.") || event.type === "review.status");
  if (!reviewEvents.length) return `<div class="inspector-empty">No review status recorded.</div>`;
  return `<div class="inspector-list">${reviewEvents.map((event) => `
    <article class="inspector-row">
      <span class="inspector-label">${escapeHtml(event.type)}</span>
      <span class="inspector-msg">${escapeHtml(truncate(event.message, 300))}</span>
    </article>`).join("")}</div>`;
}

function inspectorPolicyTemplate(): string {
  const policyEvents = state.events.filter((event) => event.type.startsWith("tool.policy."));
  if (!policyEvents.length) return `<div class="inspector-empty">No tool policy checks recorded.</div>`;
  return `<div class="inspector-list">${policyEvents.map((event) => `
    <article class="inspector-row">
      <span class="inspector-label">${escapeHtml(event.type.replace("tool.policy.", ""))}</span>
      <span class="inspector-msg">${escapeHtml(truncate(event.message, 300))}</span>
    </article>`).join("")}</div>`;
}

function inspectorVisualTemplate(): string {
  const visualCaptured = state.events.filter((event) => event.type === "visual.captured");
  const visualSkipped = state.events.filter((event) => event.type === "visual.skipped" || event.type === "visual.failed");

  if (!visualCaptured.length) {
    if (visualSkipped.length) {
      const reason = visualSkipped.map((e) => e.message).join("; ") || "Visual verification was skipped.";
      return `<div class="inspector-list"><article class="inspector-row"><span class="inspector-label">${escapeHtml(reason)}</span></article></div>`;
    }
    return `<div class="inspector-empty">No visual screenshots captured.</div>`;
  }

  type ViewportInfo = { id: string; label: string; width: number; height: number };
  const groups = new Map<string, { viewport: ViewportInfo; items: typeof visualCaptured }>();
  for (const event of visualCaptured) {
    const viewport = event.payload.viewport as ViewportInfo | undefined;
    const vpId = viewport?.id ?? "unknown";
    if (!groups.has(vpId)) groups.set(vpId, { viewport: viewport ?? { id: vpId, label: vpId, width: 0, height: 0 }, items: [] });
    groups.get(vpId)!.items.push(event);
  }

  let gridHtml = "";
  for (const { viewport, items } of groups.values()) {
    for (const event of items) {
      const artifactId = payloadString(event.payload, "artifactId") ?? "";
      const route = payloadString(event.payload, "route") ?? "/";
      const w = payloadNumber(event.payload, "width") ?? viewport.width;
      const h = payloadNumber(event.payload, "height") ?? viewport.height;
      const visualJobId = event.jobId || state.selectedJobId;
      gridHtml += `
        <figure class="inspector-visual-card">
          <img src="/api/jobs/${escapeHtml(visualJobId)}/visual/${escapeHtml(artifactId)}" alt="${escapeHtml(route)} @ ${escapeHtml(viewport.label)}" loading="lazy" />
          <figcaption>${escapeHtml(viewport.label)} · ${escapeHtml(route)} · ${w}×${h}</figcaption>
        </figure>`;
    }
  }

  return `<div class="inspector-visual-grid">${gridHtml}</div>`;
}

function payloadNumber(payload: Record<string, unknown> | undefined, key: string): number | null {
  const value = payload?.[key];
  return typeof value === "number" ? value : null;
}

/* ----------------------------------------------------- repo clarification */

function repoClarificationTemplate(): string {
  const clarification = state.repoClarification;
  if (!clarification) return "";
  const suggestions = clarification.suggestions.length
    ? clarification.suggestions.map((suggestion) => `
        <button class="repo-choice" type="button" data-repo-suggestion="${escapeHtml(suggestion.value)}">
          <span class="repo-choice-label">${escapeHtml(suggestion.label)}</span>
          ${suggestion.repository ? `<span class="repo-choice-repo">${escapeHtml(suggestion.repository)}</span>` : ""}
        </button>`).join("")
    : "";
  return `
    <div class="repo-clarification" data-repo-clarification>
      <p><strong>Which repository?</strong> ${escapeHtml(clarification.message)}</p>
      ${suggestions ? `<div class="repo-choice-grid">${suggestions}</div>` : ""}
      <form data-repo-clarification-form style="margin-top:8px;display:flex;gap:8px">
        <input type="text" name="repo" placeholder="Type a repo name…" style="flex:1" />
        <button class="btn sm" type="submit">Use this repo</button>
      </form>
    </div>`;
}

/* ------------------------------------------------------------- conversation */

function conversationBodyTemplate() {
  const selected = state.selectedJob;
  if (!selected) return emptyStateTemplate();

  const view = buildConversation(selected, state.events);
  const bubbles = view.bubbles.map(bubbleTemplate).join("");
  const status = isActiveSessionStatus(selected.job.status) && view.statusLine
    ? `<div class="status-line"><span class="spinner"></span>${escapeHtml(view.statusLine)}</div>`
    : "";
  const activity = view.activity.length ? activityTemplate(view.activity) : "";
  return `${bubbles || `<div class="muted pad">Waiting for the agent…</div>`}${status}${activity}`;
}

function emptyStateTemplate() {
  return `
    <div class="empty">
      <h2>What can I help you build?</h2>
      <p>Choose a workspace and describe the work. The starter runs in mock mode so you can verify orchestration without provider calls. Set AI_DEV_TEAM_ENGINE=pi and OPENAI_API_KEY to use read-only Chat or the configured Planner → Orchestrator → Reviewer pipeline.</p>
    </div>`;
}

type BubbleKind = "you" | "agent" | "error" | "diff" | "note" | "thinking" | "tool" | "subagent";

interface Bubble {
  kind: BubbleKind;
  label: string;
  body: string;
  time: string;
  stat?: string;
  raw?: string;
}

interface ConversationView {
  bubbles: Bubble[];
  activity: Array<{ label: string; message: string; time: string }>;
  statusLine: string | null;
}

function buildConversation(selected: JobWithSteps, events: JobEvent[]): ConversationView {
  const bubbles: Bubble[] = [];
  const activity: Array<{ label: string; message: string; time: string }> = [];
  let statusLine: string | null = null;

  // Initial "You" bubble: use the root job's original prompt (the user's first message).
  // fall back to the selected/active job's prompt for single-job (non-thread) sessions.
  const rootPrompt = state.rootJob?.job.prompt ?? selected.job.prompt;
  const rootCreatedAt = state.rootJob?.job.createdAt ?? selected.job.createdAt;
  bubbles.push({
    kind: "you",
    label: "You",
    body: renderMarkdown(rootPrompt),
    time: formatTime(rootCreatedAt)
  });

  const assistantStreams = new Map<string, Bubble>();

  for (const event of events) {
    const type = event.type;

    if (type === "user.message") {
      bubbles.push({ kind: "you", label: "You", body: renderMarkdown(event.message), time: formatTime(event.createdAt) });
      continue;
    }
    if (type === "session.continuation.message") {
      bubbles.push({ kind: "you", label: "You", body: renderMarkdown(event.message), time: formatTime(event.createdAt) });
      continue;
    }
    if (type === "message" || type === "message.delta") {
      const key = `${event.jobId}:${event.stepId ?? event.role ?? "agent"}`;
      const existing = assistantStreams.get(key);
      if (existing) {
        existing.raw = (existing.raw ?? "") + event.message;
        existing.body = renderMarkdown(existing.raw);
        existing.time = formatTime(event.createdAt);
        continue;
      }
      const bubble: Bubble = { kind: "agent", label: "AI Dev Team", body: renderMarkdown(event.message), time: formatTime(event.createdAt), raw: event.message };
      assistantStreams.set(key, bubble);
      bubbles.push(bubble);
      continue;
    }
    if (type === "thinking.delta" || type.startsWith("thinking.")) {
      const key = `${event.jobId}:thinking-${event.stepId ?? "agent"}`;
      const existing = assistantStreams.get(key);
      if (existing) {
        existing.raw = (existing.raw ?? "") + event.message;
        existing.body = collapseDetailBody("Thinking", existing.raw);
        existing.time = formatTime(event.createdAt);
        continue;
      }
      const bubble: Bubble = { kind: "thinking", label: "Thinking", body: collapseDetailBody("Thinking", event.message), time: formatTime(event.createdAt), raw: event.message };
      assistantStreams.set(key, bubble);
      bubbles.push(bubble);
      continue;
    }
    if (type.startsWith("tool.")) {
      const key = `tool-${event.stepId ?? event.id}`;
      const existing = bubbles.find((b) => b.kind === "tool" && b.raw?.includes(String(event.id)));
      if (existing) {
        existing.raw = (existing.raw ?? "") + "\n" + event.message;
        existing.body = collapseDetailBody(eventLabel(type), existing.raw);
        continue;
      }
      bubbles.push({ kind: "tool", label: eventLabel(type), body: collapseDetailBody(eventLabel(type), event.message), time: formatTime(event.createdAt), raw: event.message });
      continue;
    }
    if (type.startsWith("subagent.") || type.startsWith("delegate.")) {
      const key = `subagent-${event.stepId ?? event.id}`;
      const existing = bubbles.find((b) => b.kind === "subagent" && b.raw?.includes(String(event.id)));
      if (existing) {
        existing.raw = (existing.raw ?? "") + "\n" + event.message;
        existing.body = collapseDetailBody("Subagent", existing.raw);
        continue;
      }
      bubbles.push({ kind: "subagent", label: "Subagent", body: collapseDetailBody("Subagent", event.message), time: formatTime(event.createdAt), raw: event.message });
      continue;
    }
    if (type === "workspace.diff" || type === "workspace.diff.aggregate") {
      const stat = payloadString(event.payload, "stat");
      const diff = payloadString(event.payload, "diff");
      if (stat || diff) bubbles.push({ kind: "diff", label: "Code changes", body: escapeHtml(diff ?? ""), stat: stat ?? undefined, time: formatTime(event.createdAt) });
      continue;
    }
    if (type === "github.pull_request") {
      const url = payloadString(event.payload, "pullRequestUrl");
      bubbles.push({ kind: "note", label: "Pull request", body: url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(url)}</a>` : escapeHtml(event.message), time: formatTime(event.createdAt) });
      continue;
    }
    if (type === "loop.source") {
      const sourceKey = payloadString(event.payload, "sourceKey") ?? event.message;
      const url = payloadString(event.payload, "ticketUrl");
      bubbles.push({ kind: "note", label: "Loop ticket", body: url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(sourceKey)}</a>` : escapeHtml(sourceKey), time: formatTime(event.createdAt) });
      continue;
    }
    if (type === "loop.spec" || type === "loop.executor" || type === "loop.project_status") {
      bubbles.push({ kind: "note", label: eventLabel(type), body: escapeHtml(event.message), time: formatTime(event.createdAt) });
      continue;
    }
    if (type === "visual.completed") {
      const artifactCount = payloadNumber(event.payload, "artifactCount") ?? 0;
      bubbles.push({ kind: "note", label: "Visual verification", body: `${artifactCount} screenshot${artifactCount === 1 ? "" : "s"} captured - <a href="#" data-action="switch-visual-tab">view in Visual tab</a>`, time: formatTime(event.createdAt) });
      continue;
    }
    if (type === "job.intent.escalated") {
      const to = payloadString(event.payload, "to");
      bubbles.push({ kind: "note", label: "", body: `Escalated to ${escapeHtml(to === "full" ? "build" : to ?? "build")}`, time: formatTime(event.createdAt) });
      continue;
    }
    if (type === "pipeline.completed") {
      continue;
    }
    if (type === "pipeline.failed" || type === "pipeline.aborted") {
      bubbles.push({ kind: "error", label: type === "pipeline.aborted" ? "Stopped" : "Failed", body: escapeHtml(event.message), time: formatTime(event.createdAt) });
      continue;
    }
    if (type === "review.status") {
      const status = payloadString(event.payload, "status");
      bubbles.push({ kind: "note", label: "Review", body: status === "clean" ? "Review is clean ✓" : `Review found issues (${escapeHtml(status ?? "needs fix")})`, time: formatTime(event.createdAt) });
      continue;
    }
    if (type === "external_action.approval_requested") {
      bubbles.push({ kind: "note", label: "Approval needed", body: escapeHtml(event.message), time: formatTime(event.createdAt) });
      continue;
    }

    const label = progressLabel(event);
    if (label && isProgressEvent(type)) statusLine = label;
    if (isActivityEvent(type)) activity.push({ label: eventLabel(type), message: truncate(event.message, 200), time: formatTime(event.createdAt) });
  }

  return { bubbles, activity, statusLine };
}

function collapseDetailBody(label: string, body: string): string {
  const count = body.length;
  return `<details class="output-details"><summary>${escapeHtml(label)} · ${count} chars</summary><pre>${escapeHtml(truncate(body, 50000))}</pre></details>`;
}

function bubbleTemplate(bubble: Bubble): string {
  if (bubble.kind === "diff") {
    return `
      <div class="diff-card">
        <div class="diff-head">${escapeHtml(bubble.label)}</div>
        ${bubble.stat ? `<pre class="diff-stat">${escapeHtml(bubble.stat)}</pre>` : ""}
        ${bubble.body ? `<pre class="diff-body">${bubble.body}</pre>` : ""}
      </div>`;
  }
  if (bubble.kind === "note") {
    return `<div class="note">${bubble.label ? `<strong>${escapeHtml(bubble.label)}:</strong> ` : ""}${bubble.body}</div>`;
  }
  if (bubble.kind === "thinking" || bubble.kind === "tool" || bubble.kind === "subagent") {
    return `<div class="output-details-wrapper">${bubble.body}</div>`;
  }
  const cls = bubble.kind === "you" ? "msg you" : bubble.kind === "error" ? "msg error" : "msg agent";
  return `
    <article class="${cls}">
      <div class="msg-head"><strong>${escapeHtml(bubble.label)}</strong><time>${escapeHtml(bubble.time)}</time></div>
      <div class="msg-body">${bubble.body || "<p class=\"muted\">…</p>"}</div>
    </article>`;
}

function activityTemplate(activity: Array<{ label: string; message: string; time: string }>): string {
  const rows = activity.slice(-200).map((row) => `
    <div class="activity-row"><span class="activity-label">${escapeHtml(row.label)}</span><span class="activity-msg">${escapeHtml(row.message)}</span></div>`).join("");
  return `
    <details class="activity"${state.activityOpen ? " open" : ""} data-activity>
      <summary>Activity · ${activity.length}</summary>
      <div class="activity-list">${rows}</div>
    </details>`;
}

function composerTemplate() {
  const selected = state.selectedJob;
  const active = selected ? isActiveSessionStatus(selected.job.status) : false;
  const placeholder = !selected
    ? "Describe a task, ask a question, or request a review…"
    : active
      ? "Add a follow-up - the agent picks it up as it works…"
      : "Reply to continue this chat…";
  const hint = active ? "Sent into the running session" : "Enter to send · Shift+Enter for newline";
  const workspaces = !selected ? state.config?.workspaces ?? [] : [];
  const workspacePicker = workspaces.length ? `
    <label class="workspace-picker">
      <span>Workspace</span>
      <select name="workspaceId" aria-label="Workspace">
        <option value="root"${workspaces.length === 1 ? "" : " selected"}>All mounted repositories</option>
        ${workspaces.map((workspace) => `<option value="${escapeHtml(workspace.id)}"${workspaces.length === 1 ? " selected" : ""}>${escapeHtml(workspace.label)}</option>`).join("")}
      </select>
    </label>` : "";
  return `
    <form class="composer" data-chat-form>
      <textarea name="message" data-chat-input rows="1" required placeholder="${escapeHtml(placeholder)}"></textarea>
      <div class="composer-foot">
        <div class="composer-context">${workspacePicker}<span class="muted">${escapeHtml(hint)}</span></div>
        <button class="btn primary" type="submit" ${state.busy ? "disabled" : ""}>Send</button>
      </div>
    </form>`;
}

/* ---------------------------------------------------------------- handlers */

function bindHandlers() {
  document.querySelector<HTMLFormElement>("[data-login-form]")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    const response = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: form.get("password") }) });
    if (!response.ok) { state.error = "Password did not match."; render(); return; }
    state.error = null;
    state.authenticated = true;
    await loadApp();
    render();
  });

  document.querySelector<HTMLButtonElement>("[data-new-chat]")?.addEventListener("click", () => { state.sidebarOpen = false; startNewChat(); });
  document.querySelector<HTMLElement>("[data-dismiss-error]")?.addEventListener("click", () => { state.error = null; render(); });

  document.querySelector<HTMLButtonElement>("[data-toggle-sidebar]")?.addEventListener("click", () => {
    state.sidebarOpen = !state.sidebarOpen;
    render();
  });
  document.querySelector<HTMLElement>("[data-close-sidebar]")?.addEventListener("click", () => {
    state.sidebarOpen = false;
    render();
  });

  document.querySelectorAll<HTMLButtonElement>("[data-root-id]").forEach((button) => {
    button.addEventListener("click", () => { state.sidebarOpen = false; void selectThread(button.dataset.rootId ?? ""); });
  });

  const chatForm = document.querySelector<HTMLFormElement>("[data-chat-form]");
  const input = chatForm?.querySelector<HTMLTextAreaElement>("[data-chat-input]");
  input?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); chatForm?.requestSubmit(); }
  });
  input?.addEventListener("input", () => autoGrow(input));
  if (input) autoGrow(input);
  chatForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    void submitMessage(String(form.get("message") ?? ""), String(form.get("workspaceId") ?? "").trim() || undefined);
  });

  bindAction("[data-abort]", "/abort");
  bindAction("[data-approve]", "/approve", true);
  bindAction("[data-deny]", "/deny", true);

  document.querySelector<HTMLButtonElement>("[data-toggle-inspector]")?.addEventListener("click", () => {
    state.inspectorOpen = !state.inspectorOpen;
    render();
  });

  document.querySelectorAll<HTMLButtonElement>("[data-artifact-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      inspectorArtifactTab = button.dataset.artifactTab ?? "diff";
      const body = document.querySelector<HTMLElement>("[data-artifacts]");
      if (body) body.innerHTML = inspectorArtifactTemplate();
      document.querySelectorAll<HTMLButtonElement>("[data-artifact-tab]").forEach((tab) => {
        tab.classList.toggle("active", tab.dataset.artifactTab === inspectorArtifactTab);
        tab.setAttribute("aria-selected", String(tab.dataset.artifactTab === inspectorArtifactTab));
      });
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-repo-suggestion]").forEach((button) => {
    button.addEventListener("click", () => void submitClarifiedRepo(button.dataset.repoSuggestion ?? "__auto__"));
  });
  document.querySelector<HTMLFormElement>("[data-repo-clarification-form]")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget as HTMLFormElement).get("repo") ?? "").trim();
    if (value) void submitClarifiedRepo(value);
  });

  document.querySelectorAll<HTMLElement>('[data-action="switch-visual-tab"]').forEach((link) => {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      inspectorArtifactTab = "visual";
      state.inspectorOpen = true;
      render();
    });
  });

  bindActivityToggle();
}

function bindActivityToggle() {
  document.querySelector<HTMLDetailsElement>("[data-activity]")?.addEventListener("toggle", (event) => {
    state.activityOpen = (event.currentTarget as HTMLDetailsElement).open;
  });
}

async function submitMessage(raw: string, workspaceId?: string) {
  const message = raw.trim();
  if (!message) return;
  state.busy = true;
  state.error = null;
  state.repoClarification = null;
  render();
  try {
    const active = state.selectedJob ? isActiveSessionStatus(state.selectedJob.job.status) : false;
    const activeJobId = state.selectedJob?.job.id ?? state.selectedJobId;
    if (active && activeJobId) {
      // Inline message to running session
      await api(`/api/jobs/${encodeURIComponent(activeJobId)}/messages`, { method: "POST", body: JSON.stringify({ message }) });
      if (state.selectedRootId) {
        await refreshThread();
      } else {
        await refreshSelectedJob();
      }
    } else if (activeJobId) {
      // Continue a finished session - create child, do NOT change selection.
      await api(`/api/jobs/${encodeURIComponent(activeJobId)}/continue`, { method: "POST", body: JSON.stringify({ message }) });
      // Refresh thread tree and events; the SSE session.active_changed will swap to the new active child.
      if (state.selectedRootId) {
        await refreshThread();
      } else {
        // Single-job mode fallback: treat the new child as a single job.
        await loadApp();
        if (state.threads[0]) {
          await selectThread(state.threads[0].rootJobId);
        }
      }
    } else {
      await createNewJob(message, workspaceId);
    }
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    if (errMsg.includes("workspace_clarification_required")) {
      await handleWorkspaceClarificationRequired(error);
    } else {
      state.error = errMsg;
    }
  } finally {
    state.busy = false;
    render();
  }
}

async function createNewJob(message: string, workspaceId?: string) {
  const created = await api<JobWithSteps>("/api/jobs", { method: "POST", body: JSON.stringify({ prompt: message, workspaceId }) });
  await loadApp();
  // The new job is its own root; find its thread and select it.
  const thread = state.threads.find((t) => t.rootJobId === created.job.id);
  if (thread) {
    await selectThread(thread.rootJobId);
  } else {
    // Fallback: single-job mode
    state.selectedJobId = created.job.id;
    state.selectedRootId = null;
    state.rootJob = null;
    state.selectedJob = created;
    state.events = [];
    startEventStream(created.job.id);
    render();
  }
}

async function handleWorkspaceClarificationRequired(error: unknown) {
  try {
    const payload = error instanceof Error ? JSON.parse(error.message.includes("{") ? error.message.slice(error.message.indexOf("{")) : "{}") : {};
    if (payload.suggestions) {
      state.repoClarification = {
        prompt: payload.prompt ?? "",
        message: payload.message ?? "Select a repository to work in.",
        suggestions: Array.isArray(payload.suggestions) ? payload.suggestions : []
      };
    } else {
      state.error = error instanceof Error ? error.message : String(error);
    }
  } catch {
    state.error = error instanceof Error ? error.message : String(error);
  }
}

async function submitClarifiedRepo(value: string) {
  if (!value) return;
  const prompt = state.repoClarification?.prompt ?? "";
  state.busy = true;
  state.repoClarification = null;
  render();
  try {
    const created = await api<JobWithSteps>("/api/jobs", { method: "POST", body: JSON.stringify({ prompt, workspaceId: value }) });
    await loadApp();
    const thread = state.threads.find((t) => t.rootJobId === created.job.id);
    if (thread) {
      await selectThread(thread.rootJobId);
    } else {
      state.selectedJobId = created.job.id;
      state.selectedRootId = null;
      state.rootJob = null;
      state.selectedJob = created;
      state.events = [];
      startEventStream(created.job.id);
      render();
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.busy = false;
    render();
  }
}

function bindAction(selector: string, path: string, includeApprovalId = false) {
  document.querySelector<HTMLButtonElement>(selector)?.addEventListener("click", async () => {
    if (!state.selectedJobId) return;
    try {
      const approvalId = state.selectedJob?.pendingApproval?.id;
      if (includeApprovalId && !approvalId) throw new Error("The approval is no longer pending. Refresh and try again.");
      await api(`/api/jobs/${encodeURIComponent(state.selectedJobId)}${path}`, {
        method: "POST",
        body: includeApprovalId ? JSON.stringify({ approvalId }) : undefined
      });
      state.error = null;
      if (state.selectedRootId) {
        await refreshThread();
      } else {
        await refreshSelectedJob();
      }
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
      render();
    }
  });
}

/* ----------------------------------------------------------------- helpers */

async function api<T>(path: string, options: RequestInit & { allow401?: boolean } = {}): Promise<T> {
  const response = await fetch(path, { ...options, headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...(options.headers ?? {}) } });
  if (response.status === 401 && options.allow401) return { authenticated: false } as T;
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(JSON.stringify({ message: String(payload.message ?? payload.error ?? response.statusText), ...payload }));
  }
  return response.json() as Promise<T>;
}

function focusComposer() {
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("[data-chat-input]")?.focus());
}

function autoGrow(input: HTMLTextAreaElement) {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
}

function statusLabel(status: JobStatus): string {
  return ({ pending_approval: "needs approval", queued: "queued", running: "working", completed: "done", failed: "failed", aborted: "stopped" } as Record<JobStatus, string>)[status] ?? status;
}

function isActiveSessionStatus(status: JobStatus): boolean {
  return status === "pending_approval" || status === "queued" || status === "running";
}

const PROGRESS_TYPES = new Set(["step.start", "context.index.started", "job.intent.escalated", "planning.tandem.started", "review.status"]);

function isProgressEvent(type: string): boolean {
  return PROGRESS_TYPES.has(type) || type.startsWith("verification.") || type.endsWith(".start");
}

function isActivityEvent(type: string): boolean {
  if (["message", "message.delta", "user.message", "workspace.diff", "workspace.diff.aggregate"].includes(type)) return false;
  const normalized = type.toLowerCase();
  if (normalized.startsWith("pi.")) return false;
  if (normalized.startsWith("thinking.")) return false;
  if (normalized.startsWith("tool.")) return false;
  if (normalized.startsWith("subagent.")) return false;
  if (normalized.startsWith("delegate.")) return false;
  if (normalized.endsWith(".end") || normalized.endsWith("_end") || normalized.endsWith(".update")) return false;
  return true;
}

function progressLabel(event: JobEvent): string | null {
  if (event.type === "step.start") {
    const purpose = payloadString(event.payload, "purpose");
    return purposeVerb(purpose) || `${event.role ?? "Agent"} working`;
  }
  if (event.type === "job.intent.escalated") {
    const to = payloadString(event.payload, "to");
    return `Escalating to ${to === "full" ? "build" : to ?? "build"}`;
  }
  if (event.type === "context.index.started") return "Indexing repository";
  if (event.type.startsWith("verification")) return "Running verification";
  if (event.type === "review.status") return "Reviewing";
  return event.message ? truncate(event.message, 80) : null;
}

function purposeVerb(purpose: string | null): string | null {
  if (!purpose) return null;
  if (purpose === "chat") return "Thinking";
  if (purpose.includes("implementation") || purpose.includes("build")) return "Implementing";
  if (purpose.includes("review")) return "Reviewing";
  if (purpose.includes("plan")) return "Planning";
  if (purpose.includes("scout")) return "Scouting the codebase";
  if (purpose.includes("repro")) return "Writing a reproduction test";
  if (purpose.includes("test")) return "Running tests";
  return null;
}

function eventLabel(type: string): string {
  if (type.startsWith("tool.")) return type.replace("tool.", "tool: ").replaceAll(".", " ");
  if (type.startsWith("subagent.") || type.startsWith("delegate")) return "subagent";
  if (type === "thinking.delta" || type.startsWith("thinking.")) return "thinking";
  return type.replaceAll("_", " ").replaceAll(".", " ");
}

function stripSentinels(text: string): string {
  return text
    .replace(/^\s*AI_DEV_TEAM_INTENT:\s*[a-zA-Z_]+\s*$/gim, "")
    .replace(/^\s*AI_DEV_TEAM_REVIEW_STATUS:\s*[a-zA-Z_]+\s*$/gim, "")
    .trimEnd();
}

function payloadString(payload: Record<string, unknown> | undefined, key: string): string | null {
  const value = payload?.[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

function escapeHtml(value: unknown): string {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function renderMarkdown(value: unknown): string {
  const lines = escapeHtml(stripSentinels(String(value))).replaceAll("\r\n", "\n").split("\n");
  const html: string[] = [];
  let listType: "ul" | "ol" | null = null;
  let codeLines: string[] | null = null;
  const closeList = () => { if (listType) { html.push(`</${listType}>`); listType = null; } };
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      if (codeLines) { html.push(`<pre><code>${codeLines.join("\n")}</code></pre>`); codeLines = null; }
      else { closeList(); codeLines = []; }
      continue;
    }
    if (codeLines) { codeLines.push(line); continue; }
    if (!trimmed) { closeList(); continue; }
    const heading = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (heading) { closeList(); const level = heading[1].length + 2; html.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`); continue; }
    const unordered = trimmed.match(/^[-*]\s+(.+)$/);
    if (unordered) { if (listType !== "ul") { closeList(); listType = "ul"; html.push("<ul>"); } html.push(`<li>${inlineMarkdown(unordered[1])}</li>`); continue; }
    const ordered = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (ordered) { if (listType !== "ol") { closeList(); listType = "ol"; html.push("<ol>"); } html.push(`<li>${inlineMarkdown(ordered[1])}</li>`); continue; }
    closeList();
    html.push(`<p>${inlineMarkdown(trimmed)}</p>`);
  }
  closeList();
  if (codeLines) html.push(`<pre><code>${codeLines.join("\n")}</code></pre>`);
  return html.join("");
}

function inlineMarkdown(value: string): string {
  return value
    .replace(/\[([^\]]+)]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}
