# Case study: runner-observed evaluation changed the default

AI Dev Team began with a plausible product hypothesis: planning, multiple
builders, independent review, and a frontier gate should outperform a single
coding model often enough to justify the extra coordination. The measured
record is more useful than that hypothesis because it contains both confirming
and falsifying results.

This is a narrative based on the project's self-reported historical run record,
not a fresh benchmark or a claim of statistical significance. The raw
predictions, manifests, evaluator reports, and detailed ledger are not included
in this snapshot, so the figures are not independently reproducible here. The
recorded arms, dates, instances, costs, and limitations are summarized in
[benchmark-results.md](benchmark-results.md) and
[experiment-summary-tables.md](experiment-summary-tables.md).

## Method

The headless runner checks out each benchmark repository at its base commit,
runs the same role pipeline used by product jobs, captures the resulting Git
diff, and writes evaluator-format predictions plus event and usage artifacts.
Official evaluation, not the agent's own summary, determines whether a patch
resolved the instance.

The important controls were:

- one workspace per instance and isolated candidate worktrees
- runner-observed command results and explicit terminal events
- preserved empty patches, timeouts, candidate failures, and retries rather
  than silently dropping them
- per-call token/cost aggregation, followed by provider reconciliation when
  runtime metadata was missing or implausible
- identical slices when comparing workflow arms

The record also labels invalid or superseded runs. For example, an early live
portfolio attempt had 12/20 candidate worktree failures; it was retained as a
diagnostic, fixed, and rerun rather than presented as a model comparison.

## Results that pulled in opposite directions

| Slice / arm | Result | Recorded or reconciled cost | What it established |
| --- | ---: | ---: | --- |
| Historical SWE-bench Verified 50 | 28/50 | about $0.33/instance | self-reported observation; raw evidence unavailable in this release |
| Django-heavy fresh 20, DSv4 only | 16/20 | $0.456946 | strong cheap single-model baseline |
| Same 20, cleaned DSv4 + MiMo portfolio | 17/20 | $1.554470 | one valid, narrow dynamic tandem win |
| Fresh mixed 40, DSv4 only | 28/40 | $1.214796 | best measured cheap-stack arm on that slice |
| Same 40, DSv4 + MiMo portfolio | 27/40 | $3.794085 | no portfolio-only solves; falsified a universal tandem default |
| Same 40, Codex/GPT-5.5 xhigh | 33/40 | $50.098399 API-equivalent | frontier comparison was better but far more expensive |
| Same 40, portfolio + Qwen review/repair | 26/40 | $3.64 reconciled | review activity did not improve hidden-test correctness |

The review-enabled run matters because its reviewer was active: roughly 40% of
attempts received a `needs_fix` decision and repair pass. Yet its solved set was
still a strict subset of the DSv4-only baseline. Review can catch seeded defects
and delivery omissions in other evaluations, but without a discriminating test
signal it did not buy hidden-test correctness on this benchmark slice.

## Product decisions

The evidence produced four concrete decisions for this research release:

1. **The public starter is linear and single-provider.** A first run should
   establish the control plane and verification path before paying coordination
   cost or debugging several providers. This onboarding choice is separate from
   the [research-informed DSv4/Qwen config](../examples/config/research-informed-dsv4-qwen.yaml)
   retained alongside the benchmark findings. That exact simplified pairing was
   not measured; the measured Qwen arm also included a MiMo portfolio candidate.
2. **Tandem paths remain opt-in experiments.** A portfolio can win on a suitable
   slice, but the mixed-40 result rejects “more agents is better” as a safe
   default.
3. **Verification is runner-owned.** Model self-reports are transcript data;
   command exits, captured output, final diffs, and official evaluation are the
   evidence used for status.
4. **Failure artifacts stay visible.** Empty patches, timeouts, worktree bugs,
   zero-cost metadata, and negative arms are part of the result, because hiding
   them would optimize the story rather than the system.

## What can and cannot be inferred

The runs show that the harness can produce competitive patches and that
coordination overhead is task- and implementation-dependent. They do not show
that AI Dev Team is universally better than another harness, that the named
models retain the same performance or price, or that a 20/40/50-instance slice
predicts a particular private repository.

The reusable lesson is methodological: keep the executor, verification, patch,
cost, and failure record outside the model conversation. That makes it possible
to learn from an attractive idea when the measured result says not to ship it as
the default.
