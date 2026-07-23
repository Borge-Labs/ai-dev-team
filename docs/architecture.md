# Architecture

AI Dev Team separates the control plane from the coding engine. See the
[architecture diagram](architecture.svg) for the same flow visually.

## Components

- **Web:** authenticates the single administrator, serves the browser UI, owns
  public and internal HTTP APIs, accepts signed GitHub webhooks, and creates or
  steers jobs.
- **Postgres:** is the source of truth for jobs, steps, events, approvals,
  queued messages, usage, installations, and per-repository learning notes.
- **Runner:** claims queued jobs, prepares the effective workspace, executes the
  workflow, runs deterministic verification, records events, and optionally
  publishes a branch and pull request.
- **Pi engine adapter:** resolves a configured model, translates Pi events into
  product events, exposes selected tools/MCP servers, and applies the runner's
  tool-policy decisions.
- **Mock engine:** provides deterministic, provider-free output for control-plane
  smoke tests. It does not edit files.

The web and runner share configuration but are separate processes. They
coordinate through Postgres rather than through an in-memory queue or a model
session. Pi session files are engine logs attached to a step, not authoritative
product state.

## Job flow

1. An authenticated browser, internal bridge, or signed GitHub webhook creates a
   job. Jobs from external integrations can wait for explicit approval.
2. The runner atomically claims a queued job and selects its workflow profile.
3. For a configured repository, the runner creates a per-job Git worktree. A
   delegated worker can receive its own worktree.
4. Planning and build roles run according to the selected profile. Optional
   scouts, delegates, tandem candidates, and judges emit ordinary job events.
5. The runner executes detected or explicitly configured verification commands.
   Their exit status and captured output, not the model's narrative, form the
   verification result.
6. Review and bounded repair passes consume the final diff and verification
   evidence. Budget and quality gates can stop further model work.
7. The runner stores the terminal result and a short per-repository learning
   note. When configured and permitted, it pushes a branch and opens a pull
   request; merge and other high-impact actions remain approval-gated.

Active jobs can receive queued steering messages. Completed jobs can be retried,
forked, compacted, or continued as linked jobs without making an engine session
the database of record.

## Isolation and trust

Worktrees provide change and concurrency isolation, not security isolation. The
runner invokes model tools, repository test/build commands, hooks, and optional
Pi/MCP extensions as operating-system subprocesses. Non-root containers and
tool-policy checks reduce accidental damage but do not safely contain hostile
repository code. See the [threat model](threat-model.md).

The bundled Compose deployment binds the browser endpoint to host loopback and
runs the web and runner as non-root users. Postgres is reachable only on the
Compose network. Remote operators must add their own HTTPS reverse proxy,
network policy, secret management, backups, and stronger workload sandbox.

## Optional boundaries

- **GitHub App:** installation tokens clone selected repositories and publish
  results. HMAC verification is mandatory whenever the integration is enabled.
- **AI Team bridge:** `/internal/*` accepts a separate bearer token. The routes
  return 503 when no token is configured.
- **MCP, hooks, and Pi resources:** disabled in the starter. Enabling them adds
  operator-selected code or services to the trusted computing base.
- **Loop Engineering:** a prototype issue-to-job adapter layered on the same jobs
  and approvals. Only the internal executor and `before-dev` gate are integrated;
  other reserved values fail closed. It is disabled in the starter.
- **Benchmark mode:** bypasses web/product surfaces and persistent cross-task
  memory, then writes patches, events, usage, and evaluator-format artifacts.

## Budgets and approvals

The runner aggregates engine-reported tokens and cost per model. Soft caps emit
status; hard caps prevent the next model step after a breach. They limit ordinary
spend but cannot undo a provider request already in flight.

`externalActions` distinguishes actions that may be automated from those that
require a recorded approval. Actions in neither list are denied, and approval
requirements take precedence over an accidental overlap. Branch push and pull
request creation are both checked before the publisher mutates the worktree or
contacts GitHub. This is an application guardrail. A compromised runner process
or leaked external credential lies outside that policy boundary.

Every approve/deny request carries the immutable approval ID returned when the
approval was created. Job approvals are resolved in the same database
transaction that moves a still-`pending_approval` job to `queued` or `aborted`;
action-specific decisions lock both the approval and job rows. Approval is
rejected for aborted or failed jobs (denial remains possible), while completed
jobs may still receive legitimate post-completion action approval. Action
requests also reject aborted or failed jobs even if an older approval exists.
Runner terminal updates are conditional on the job still being `running`, so a
concurrent Stop cannot be overwritten by completion or failure. Publication
rechecks the persisted `completed` state with a compare-and-set immediately
before publishing.

An in-place retry is accepted only when the persisted job is `failed`. The
failed-to-queued compare-and-set, step rebuild, and invalidation of all reusable
pending or approved action approvals happen in one transaction. Pending, running, completed,
aborted, or denied work must be continued or recreated as a new job rather than
resurrected under old approval state.

Repository paths remain user-owned during publication. The publisher does not
delete `.ai-dev-team`, planning-document directories, or other content based only
on a path convention; unexpected artifacts remain visible in the reviewable diff.
When an action-specific approval is missing, publication is skipped and recorded
as an event. This release has no delayed-publication worker, so approvals should
be recorded before a job reaches that point.
