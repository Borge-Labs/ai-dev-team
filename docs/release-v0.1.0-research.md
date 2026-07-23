# v0.1.0-research release notes

This document records how the first public research snapshot, tagged
`v0.1.0-research`, was qualified before publication: the tag was created from
the final, independently initialized public history after the qualification
checks below passed, including anonymous clone, history, and quick-start
verification. The scan record is preserved as published evidence.

## Release posture

- as-is research code under the MIT License
- no support SLA, hosted service, roadmap, or compatibility commitment
- issues and pull requests welcome but not guaranteed a response
- forks and independent maintenance welcome
- security reports accepted privately on a best-effort basis

See [SUPPORT.md](../SUPPORT.md) and [SECURITY.md](../SECURITY.md).

## What this snapshot demonstrates

- a supervised Planner → Orchestrator → Reviewer delivery loop
- deterministic, runner-observed verification and bounded repair
- Git worktree isolation for configured-repository jobs and delegates
- inspectable browser events, diffs, test output, reviews, usage, and costs
- optional GitHub App and authenticated service integration
- headless benchmark adapters that can preserve patches and evaluator artifacts
- a candid historical benchmark narrative, including negative and contradictory
  observations; raw run artifacts are not shipped in this snapshot

## Release hardening

- upgraded the Pi runtime and patched Undici/Protobuf dependency chain
- production vulnerability audit runs in CI; Dependabot covers pnpm, Docker,
  and GitHub Actions
- GitHub integration fails closed at startup without a webhook secret
- Compose has no administrator, session, or database credential fallbacks
- known placeholders and undersized auth secrets are rejected
- host web exposure is loopback-only by default
- web and runner containers map to the invoking non-root host UID/GID
- the network-facing Alpine web runtime contains no npm, Corepack, pnpm, or Yarn
- the default runner is Alpine/musl, installs its own native production
  dependencies, and omits Chromium/browser OS libraries
- glibc compatibility and browser automation are explicit
  `AI_DEV_TEAM_RUNNER_TARGET=compat` and `browser` build choices; neither is a
  plain/default runner build
- the starter is provider-free in mock mode and single-provider in live mode
- Loop Engineering, MCP, hooks, and internal repository assumptions were removed
  from the default path
- security boundaries and residual risks are explicit in the threat model

## Known limitations

- worktrees and tool policy are not an operating-system sandbox
- hostile repositories require an external disposable isolation boundary
- authentication is a single shared administrator, without built-in TLS, SSO,
  rate limiting, or multi-tenant authorization
- the mock engine validates orchestration but does not evaluate code changes
- provider model catalogs, prices, APIs, and cost metadata can drift
- benchmark figures are historical and self-reported, with raw artifacts absent
  from this snapshot; they are not independently reproducible or a general
  performance guarantee
- optional GitHub, MCP, hooks, Pi resources, AI Team, and Loop Engineering paths
  require operator-specific configuration and expand the trusted computing base

## Historical observations, not a leaderboard claim

A historical run was recorded as resolving 28/50 SWE-bench Verified instances.
Other internal experiments recorded both a narrow tandem win (17/20 versus 16/20
on a Django-heavy slice) and a stronger falsification (27/40 versus 28/40 on a
fresher mixed slice). These self-reported figures explain design choices, but the
raw predictions and evaluator reports are not included and cannot be reproduced
from this repository alone. See the [case study](case-study-runner-observed-evaluation.md)
and [benchmark narrative](benchmark-results.md).

## Qualification before tagging

From a clean checkout with Node 22.19.0 or newer, pnpm 11.11.0, Docker, Git, and OpenSSL:

```bash
pnpm install --frozen-lockfile
pnpm audit:prod
pnpm typecheck
pnpm build
pnpm test
./scripts/init-local-env.sh
docker compose config --quiet
docker compose build web runner
docker build --target test -f Dockerfile.runner .
AI_DEV_TEAM_RUNNER_TARGET=compat docker compose build runner
AI_DEV_TEAM_RUNNER_TARGET=browser docker compose build runner
docker compose up
```

Confirm the web is reachable only at `127.0.0.1:3000`, sign-in works over the
local HTTP starter, and a mock job against the generated sample repository
reaches a terminal state. Remove local credentials and volumes when the check is
complete. Do not put credentials, private repository identifiers, or benchmark
artifacts into the release commit.

For container qualification, scan `web:runtime`, `runner:runtime`,
`runner:compat`, and `runner:browser` independently with Trivy 0.72 and a current
vulnerability DB. The web and default runner targets must have zero high or
critical findings. Language-package high or critical findings fail every
published target. A full report is required even when an `--ignore-unfixed`
high/critical gate passes.

### Exact container scan record

These results were produced by Trivy 0.72.0 with vulnerability DB v2 updated
2026-07-11 18:55:28 UTC and downloaded 2026-07-11 21:10:46 UTC. Counts are
`critical / high / medium / low / unknown`; a zero means the scanner emitted no
record at that severity.

| Target | Distribution | OS package records | Node records | Python records | H/C records with a distribution fix | Release treatment |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| web `runtime` | Alpine 3.24.1 | 0 / 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 / 0 | not present | 0 | public web candidate |
| runner `runtime` | Alpine 3.24.1 | 0 / 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 / 0 | public/default runner candidate |
| runner `compat` | Debian 13.5 | 9 / 89 / 405 / 636 / 31 | 0 / 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 / 0 | 0 | local, explicit glibc opt-in; not described as clean |
| runner `browser` | Debian 13.5 | 14 / 105 / 444 / 689 / 32 | 0 / 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 / 0 | 0 | local, explicit browser opt-in; do not publish |

The browser target completed a real Chromium screenshot smoke test, but its scan
result is deliberately not treated as equivalent to the default runner. All four
targets passed a separate `--ignore-unfixed --severity HIGH,CRITICAL --exit-code
1` gate; that says only that none of the recorded high/critical OS findings had a
distribution-provided fixed version at scan time.

### Base-image comparison

The package-manager pins remove the language-package findings bundled in both
upstream Node bases. Installing the Debian build toolchain, Python, Git, and
PostgreSQL headers substantially expands the distribution advisory count, which
is why glibc is no longer the default.

| Pinned image | OS package records | Node records | Comparison with final target |
| --- | ---: | ---: | --- |
| Node 24.17.0 Alpine base | 0 / 0 / 0 / 0 / 0 | 0 C / 2 H / 6 M / 2 L / 0 U | final Alpine runner is zero in OS, Node, and Python scans |
| Node 24.17.0 Trixie slim base | 2 / 17 / 53 / 62 / 28 | 0 C / 2 H / 6 M / 2 L / 0 U | final compat runner is 9 / 89 / 405 / 636 / 31 in OS and zero in Node/Python |

### Debian compatibility-target context

The compat target's 98 high/critical OS entries are package records for 64
distinct CVE identifiers, not 98 independent CVEs. All 98 had an empty fixed
version: Trivy classified 86 as `affected` and 12 as `fix_deferred`. The exact
source-package fan-out is:

| Debian source package | Installed binary packages carrying records | Critical records | High records | Distinct H/C CVEs |
| --- | --- | ---: | ---: | ---: |
| `linux` | `linux-libc-dev` | 1 | 35 | 36 |
| `perl` | `libperl5.40`, `perl`, `perl-base`, `perl-modules-5.40` | 8 | 12 | 5 |
| `curl` | `libcurl3t64-gnutls` | 0 | 10 | 10 |
| `python3.13` | `libpython3.13-minimal`, `libpython3.13-stdlib`, `python3.13`, `python3.13-minimal`, `python3.13-venv` | 0 | 10 | 2 |
| `util-linux` | `bsdutils`, `libblkid1`, `liblastlog2-2`, `libmount1`, `libsmartcols1`, `libuuid1`, `login`, `mount`, `util-linux` | 0 | 9 | 1 |
| `expat` | `libexpat1` | 0 | 6 | 6 |
| `ncurses` | `libncursesw6`, `libtinfo6`, `ncurses-base`, `ncurses-bin` | 0 | 4 | 1 |
| `acl` | `libacl1` | 0 | 1 | 1 |
| `gzip` | `gzip` | 0 | 1 | 1 |
| `setuptools` | `python3-setuptools-whl` | 0 | 1 | 1 |
| **Total** | 28 binary packages | **9** | **89** | **64** |

This fan-out is expected from source-package matching: the
[Debian Security Tracker](https://security-tracker.debian.org/tracker/) records
status against source packages, and [Trivy uses Debian's tracker and
OVAL](https://trivy.dev/docs/latest/scanner/vulnerability/#data-sources) for OS
packages. One source advisory can therefore appear against several installed
binary packages. For example, the single `util-linux` CVE appears nine times,
the single `ncurses` CVE four times, and each of two Python CVEs five times.

The 36 `linux-libc-dev` records are kernel-source advisories attached to the
userspace header package; the container does not ship or boot a Debian kernel
and instead uses the host kernel. That makes those records poor evidence of
executable vulnerable kernel code inside this image, but it does not erase the
host-kernel risk. Likewise, the nine critical records collapse to three IDs:
one kernel-source ID and two Perl IDs repeated across four binary packages.
Some remaining advisories can still matter when the runner processes hostile
archives, regular expressions, network content, or build inputs. The compat
target is therefore documented as known-vulnerable-at-source-data, not called
clean or generally safe for untrusted repositories.
