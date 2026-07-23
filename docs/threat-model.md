# Threat model

This document describes the self-hosted research snapshot and its bundled
Docker Compose posture. It is not a certification or claim that the system is
safe for hostile code or multi-tenant use.

## Assets

- mounted source code, uncommitted changes, and generated patches
- model-provider keys, GitHub App credentials, optional integration tokens, and
  the web administrator credential
- job prompts, transcripts, diffs, test output, usage, approvals, and repository
  learning notes stored in Postgres
- the host and network reachable by web, runner, repository subprocesses, MCP
  servers, and lifecycle hooks
- provider budget and the authority to push branches or open pull requests

## Trust assumptions

The operator, administrator, deployment configuration, container images, model
providers, and explicitly enabled integrations are trusted. Repositories mounted
into the bundled runner are also assumed to be trusted enough to execute their
build and test code.

The following are untrusted inputs even in that posture: browser requests before
authentication, webhook payloads, issue/comment text, prompts, model output,
repository file contents consumed as context, and dependency output.

AI Dev Team is single-administrator software. It does not provide tenant
isolation, per-user authorization, SSO, built-in TLS, rate limiting, or an
operating-system sandbox for individual jobs.

## Trust boundaries

### Browser to web

The web uses one administrator password and an HMAC-derived, HTTP-only,
SameSite=Lax session cookie. Compose publishes port 3000 only on host loopback
and has no credential fallbacks. The process rejects documented placeholder
credentials and short secrets.

Residual risk: there is no built-in brute-force protection, CSRF token system,
account recovery, or audit-grade identity. For remote access, place the web
behind an HTTPS reverse proxy with access control and rate limiting, set
`SESSION_COOKIE_SECURE=true`, and restrict network exposure.

### GitHub to web

When GitHub integration is enabled, startup requires both
`github.webhookSecretEnv` and a non-empty referenced secret. Every webhook must
have a valid `X-Hub-Signature-256`; missing or invalid signatures are rejected.
Webhook-created work is approval-gated by default.

Residual risk: signed text and repository content can still contain prompt
injection. Install the App on the smallest repository set and grant only the
permissions needed for the selected workflow.

### Internal clients to web

`/internal/*` requires a constant-time-checked bearer or service token and
returns 503 if no token is configured. Treat the token as administrator-level
job authority and do not send it to model providers or repository processes.

### Web and runner to Postgres

Postgres holds authoritative job and approval state. Compose does not publish
its port to the host. The runner captures its database connection, then removes
`DATABASE_URL`, the internal token, and the public web URL from the environment
inherited by later agent subprocesses.

Residual risk: the runner itself remains database-privileged. Back up and
encrypt production data, use a dedicated database role, restrict network access,
and define a retention policy for prompts and source-derived artifacts.

### Runner to repository code

This is the most important boundary: the bundled runner does **not safely
contain or sandbox** hostile repository code.

- Git worktrees isolate concurrent changes but share the runner account,
  environment, filesystem mounts, and network.
- The web and runner map to the invoking host user's non-root UID/GID. Compose
  mounts workspaces read-only in web, while the runner can modify that user's
  mounted workspaces and invoke the installed Node, Python, Git, and build tools.
  Chromium and its OS libraries are isolated in the opt-in `browser` image target;
  the default `runtime` target cannot perform visual or Playwright E2E work.
- Tool policy blocks obvious secret reads, destructive commands, and release or
  deploy commands. It is pattern-based and cannot cover every interpreter,
  generated script, build hook, test, native binary, or indirect network path.
- Provider and Git credentials needed by the live engine or PR publisher remain
  available to the runner process. Repository subprocesses may inherit some
  environment unless an outer sandbox removes it.
- A model can be prompt-injected by files, issues, test output, or web content.
  Approval gates reduce external impact but do not make model reasoning trusted.

For untrusted repositories, run each job in a disposable VM, microVM, Kubernetes
sandbox, or comparably strong boundary with an allow-listed filesystem, minimal
environment, no host sockets, restricted egress, resource limits, and ephemeral
credentials. Mounting a hostile repository into the provided Compose runner is
out of scope.

### Extensions and integrations

MCP servers, lifecycle hooks, explicit Pi extensions/skills, and verification
commands can run code or receive source context. They are disabled or absent from
the starter. Enabling one makes it part of the trusted computing base; pin,
review, isolate, and credential it accordingly. Non-internal Loop executor values
are reserved scaffolding and fail closed in this release.

## Principal threats and mitigations

| Threat | Included mitigation | Important residual risk |
| --- | --- | --- |
| Public exposure with default credentials | no fallbacks, placeholder/length checks, loopback host bind | reverse proxy and remote access policy are operator-owned |
| Forged GitHub job | mandatory HMAC verification, approval by default | valid signed content may still be malicious or injected |
| Agent reads or exfiltrates secrets | tool-policy hard blocks, selected control-plane env removed | pattern checks and shared process environment are not a sandbox |
| Destructive repository command | worktree isolation, non-root runner, destructive-command blocks | mounted files and reachable services remain exposed |
| Unauthorized external action | application approval policy, scoped GitHub App recommended | leaked credentials or compromised runner bypass app policy |
| Unbounded model spend | soft/hard caps and per-model usage events | in-flight calls and inaccurate provider metadata can exceed a cap |
| Vulnerable dependency or image | lockfile, production audit in CI, Dependabot | audits are incomplete and container/OS supply chain remains |
| Sensitive transcript retention | self-hosted Postgres, operator-controlled storage | no automatic classification, redaction, or retention policy |
| Denial of service | body-size limit, timeouts, concurrency and budget controls | no built-in rate limiting or tenant quotas |

## Deployment checklist

- Use `./scripts/init-local-env.sh`; never retain example or shared credentials.
- Keep the web on loopback, a private network, or behind authenticated HTTPS.
- Set `SESSION_COOKIE_SECURE=true` whenever the browser uses HTTPS.
- Do not expose Postgres or mount the Docker socket, host home, SSH directory,
  cloud metadata credentials, or unrelated repositories.
- Give the runner a dedicated host/account and disposable workspace.
- Use low-value, short-lived, repository-scoped provider and Git credentials.
- Restrict outbound network access to required providers and Git hosts.
- Keep GitHub integration, Loop Engineering, MCP, hooks, and Pi resources off
  unless their additional authority is understood and required.
- Keep the Alpine/musl `AI_DEV_TEAM_RUNNER_TARGET=runtime` default. Use `compat`
  only when a trusted repository requires glibc, and `browser` only when it also
  requires browser automation. Treat both Debian targets as a larger executable
  and known advisory surface.
- Review diffs, verification evidence, and approvals before merge or deploy.
- Patch dependencies and images; monitor `pnpm audit:prod`, all four documented
  container scans, and Dependabot output. Do not silently accept fixable high or
  critical findings. Record every accepted unfixed OS finding, source-package
  fan-out, and target-specific exploitability assessment without calling an
  advisory-bearing target clean.
- Establish backups, retention, incident response, and credential rotation before
  storing real source code or personal data.
