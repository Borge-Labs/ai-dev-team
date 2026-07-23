# Reviewer and Planner Bake-off (2026-06-22/23)

This records the controlled experiments that selected a historical internal
measured posture: planner → DeepSeek, reviewer → Qwen3.7 Plus, judge → DeepSeek,
with GLM-5.2 removed. The public onboarding default is mock-first and
OpenAI-only; a research-informed posture is available separately in
[`examples/config/research-informed-dsv4-qwen.yaml`](../examples/config/research-informed-dsv4-qwen.yaml).
That simplified DSv4-build + Qwen-review pairing is derived from the findings,
not an exact measured arm; the measured Qwen arm also included a MiMo portfolio
candidate.
Sample sizes are small and the tasks are infrastructure-flavored TypeScript;
treat this as historical decision data, not general model rankings. Raw run
transcripts and evaluator artifacts are not included in this public snapshot, so
the figures cannot be independently reproduced from the repository.

## Reviewer bake-off: identical planted-bug fixture

Method: a `mode=review` job carrying a `review.fixture_patch` event gets that
patch applied to its worktree, so every reviewer model reviews the **identical**
diff - a 67-line threading module seeded with six bugs. The primary reviewer
varied per arm; the MiMo advisory partner was held constant.

Seeded bug classes: message ordering, dedup, cycle guard, `message.end`
boilerplate, dead code, non-real parent id.

| Reviewer | Caught | Notes | Reviewer-only cost (fixture) |
| --- | ---: | --- | ---: |
| GLM-5.2 | 6/6 | most findings (~12, 4 critical) | ~$0.032 |
| Kimi k2.7-code | 6/6 | ~10 findings | ~$0.024 |
| Qwen3.7 Plus | 6/6 | full coverage, fewest words | ~$0.008 |
| MiniMax M3 | 4/6 | criticals-only; missed the two low-severity bugs | ~$0.011 |
| DeepSeek v4 Pro (then default) | 4/6 | **missed the ordering bug and the cycle guard** | - |

Two findings drove the decision:

1. **DeepSeek is blind to conversation-ordering bugs.** It missed the seeded
   ordering bug here *and* had previously passed a real build that shipped
   backwards message ordering through three clean review rounds. Every other
   model caught it.
2. **GLM's review premium buys no coverage.** On a real ~900-line build the
   reviewer-only spend was MiniMax ~$0.099, Kimi ~$0.116, GLM ~$0.36 - a
   consistent 3-4× premium over the cheap full-coverage reviewers.

Emergent bonus: the fixture accidentally contained a real bug - reading
`message.end` events for agent text yields the boilerplate "Message completed"
(the real text is in `message.delta`). All five reviewers caught it. Good
discriminator for future fixtures.

## Planner bake-off: does a frontier planner earn its premium?

Hypothesis: a planner earns its keep on vague ("vibey") input, so that is the
decisive regime; on well-specified input planners converge.

- **Single A/B (vibey rate-limiter task, qwen reviewer + DS judge held
  constant):** DeepSeek-as-planner produced the best build (per-tenant scope,
  sliding window, memory pruning, injected-clock tests) at $0.26 - beating
  GLM-as-planner ($0.70, more elaborate but weaker design: per-IP, fixed
  window, no pruning). No-planner did not hard-fail but produced minimal,
  untested code.
- **Replicated 2×2 (planner {GLM, DS} × reviewer {GLM, qwen}, n=3/cell):**
  DeepSeek planned better (per-tenant + sliding window in nearly all trials vs
  GLM's generic per-IP + fixed window) and cheaper ($0.35 vs $0.61/job). The
  cheapest cell (DS-plan + qwen-review, ~$0.22/job) built better than the
  all-GLM cell (~$0.72/job).
- **Difficulty ladder (three tasks):** easy rate-limiter - DeepSeek wins;
  hard idempotency task - tie; very-hard pure-logic single-flight cache
  (chosen so DeepSeek had no codebase-familiarity advantage) - tie, with both
  planners covering all five seeded traps. GLM stayed 1.2-1.7× more expensive
  throughout and never surpassed DeepSeek.

**Judge self-preference audit:** across 16 historical patch tournaments the
DeepSeek judge picked its own primary 8/8 on judgment calls, which looked like
self-dealing - but re-judging a run with three different judge models (DS,
qwen, GLM) produced the same verdict, so the primary was genuinely better and
the DeepSeek judge was kept.

## Historical Internal Decisions

- Reviewer selected: **Qwen3.7 Plus** (full coverage, cheapest).
- Planner selected: **DeepSeek** (plans at least as well as GLM at a
  fraction of the price).
- Judge: **DeepSeek** (self-preference exonerated).
- **GLM-5.2 was removed from that measured posture** - reserve it for occasional
  exhaustive long-tail audits.

## Internal Follow-up: the Portfolio Tournament Was Removed (2026-06-25)

Benchmarks got the tournament promoted; production telemetry removed it. Over
210 real jobs, the second builder won only 6 of 61 judged tournaments (about
10%), and every win was on a vague UI or feature prompt. On bounded, well
specified work it added a serial build-plus-judge pass for nothing (on the
enrichment bug bench it fired on a 973-character bounded bugfix and the judge
kept the primary). The second model's perspective is already provided by the
advisory review partner, so that internal build became a single DeepSeek pass
with the tournament as an opt-in for vague or greenfield-heavy workloads.
That is also the refined answer to "when does model diversity pay": on
underspecified prompts, and almost never on well specified ones.

## Caveats

- Small n throughout (the 2×2 replication is n=3/cell; the ladder is one run
  per cell per task).
- Review coverage on seeded bugs is not the same metric as SWE-bench score.
  The SWE-bench campaign in [benchmark-results.md](benchmark-results.md)
  predates this bake-off and ran with model review disabled
  (`maxRepairLoops: 0` skips the review step after a clean build); whether a
  working review loop moves benchmark scores is measured separately.
