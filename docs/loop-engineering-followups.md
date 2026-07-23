# Loop Engineering Follow-Up Specs

## 1. GitHub Projects GraphQL Sync

Goal: turn the current retry-safe status sync helper into a real GitHub Projects v2 integration.

Acceptance Criteria:

- Discover project, field and option IDs from organization/project number.
- Update Project status, Run ID, PR and Last Agent Result fields best-effort.
- Treat retries as safe and idempotent.
- Never fail the underlying agent run solely because an optional project field is missing.

Verification:

- Mock GraphQL tests for discovery, missing fields, status update retries and permission failures.
- Optional credentialed smoke test behind an explicit environment flag.

## 2. Repair Run Intake

Goal: create loop repair runs from CI failures and unresolved review comments.

Acceptance Criteria:

- A repair trigger binds to the original source ticket and PR.
- Duplicate CI/review webhooks do not create duplicate active repairs.
- Repair prompts include failing check logs or review thread context and prior run artifacts.
- Project status moves to `CI/Review Repair` best-effort.

Verification:

- Unit tests for duplicate trigger idempotency and prompt-pack content.
- Mock webhook tests for CI failure and review-comment events.

## 3. Executor SDK Adapters

Goal: integrate real server-side Codex SDK and Claude Agent SDK adapters behind the existing vendor-neutral interface.

Acceptance Criteria:

- No hardcoded model names or credentials.
- Credentials come from the runner environment.
- Sandbox/permission mappings are explicit.
- External output still goes through verification, policy gates and secret redaction.

Verification:

- Mock SDK adapter tests with no external API calls.
- Policy tests for full-access denial unless configured.
