# Brownfield Bug Benches (2026-06-25)

Three single-instance benchmarks on real production bugs from one of our own
applications, run against frontier coding tools. Each is n=1 and graded by one
operator, so treat these as recorded case studies, not rankings. They are the
reason we describe the pipeline as "frontier parity on bounded logic bugs, not
on senior-engineer judgment."

The sanitized fixtures, raw tool transcripts, and evaluator outputs are not
included in this public snapshot. The outcomes below are therefore self-reported
historical observations and cannot be independently reproduced from this
repository.

## Method

- Fixtures are real bugs from a production Python/Astro codebase, checked out
  at the pre-fix commit with history stripped and fix-revealing commit messages
  removed (a leak in one early fixture taught us that rule).
- Every tool got the same prepared virtualenv, so environment setup was not a
  differentiator.
- Prompts were deliberately vague, symptom-only descriptions, the way a bug
  actually arrives ("exits 1 and fires an alert", "flashes then reverts").
- Grading: the repository's own oracle test for the bug plus the full
  regression suite (143 tests), compared against the human "gold" fix that
  shipped to production.

## Bench 7: enrichment-defer bug (P1 alert, worker exit 1)

| Tool | Outcome | Cost | Wall clock | Diff shape |
| --- | --- | --- | --- | --- |
| ai-dev-team (portfolio + isolated verify) | pass, 143/143 regression | $0.195 | 25 min | 14 changed lines, identical fix signature to the gold fix |
| Claude Code (Opus, max effort) | pass | $1.83 | 5.7 min | +34/-4 |
| Codex CLI (GPT-5.5, xhigh) | pass | n/a (subscription) | ~7 min | +34/-4 |
| OpenCode | fail | - | timed out at 25 min | no files changed, empty output |

The pipeline also verified its own fix by installing the repo's dependencies
and running the tests in an isolated, secret-free Kubernetes job before
declaring success; the frontier tools asserted success from their own runs.

## Bench 8: boolean logic bug

Second real bug, same protocol: the pipeline passed at $0.08 and again
produced the most surgical diff, matching the gold fix.

## Bench 9: the boundary (architectural judgment)

We replayed a real Claude Code (Opus) session: a language-switching bug whose
correct fix, as executed by Opus with a human in the loop, was a judgment call
to delete an entire client-side translation subsystem (about 1,700 lines
removed) rather than patch it. The pipeline failed this task: it spent 153
minutes and $0.33 trying to repair within the subsystem the gold fix deleted,
and hit its iteration limit. It never made the "this is a band-aid, remove it"
call. The same replay exposed that our chat front door escalated a vague
diagnostic report straight to an autonomous build; that routing was fixed
(open-ended and diagnostic asks now go to a plan-and-propose step first).

## Read

- On bounded, well-scoped brownfield bugs the cheap orchestrated pipeline
  matched Opus and GPT-5.5 on correctness, produced tighter diffs, and cost
  roughly a tenth of the Claude run. OpenCode did not complete either bug it
  was given.
- The pipeline's tax is wall clock: verification and the portfolio pass make
  it the slowest passer.
- The parity ends where diagnosis and architectural judgment begin. Deciding
  to delete a subsystem instead of patching it is the kind of call the
  pipeline does not make; a frontier model with a human in the loop did.
