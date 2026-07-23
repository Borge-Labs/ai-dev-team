# Fusion-Style Scout Improvements

Handoff for the benchmark session. Goal: make the current pre-implementation
scout path stronger by borrowing the useful parts of OpenRouter Fusion without
turning coding into always-on multi-patch voting.

> Evidence status: the figures below are self-reported historical observations.
> Their raw run and evaluator artifacts are not included in this public snapshot.

## Context

OpenRouter Fusion's useful pattern is not "many models edit the answer." It is:

1. Run independent model passes.
2. Ask a judge/synthesizer for a structured comparison artifact.
3. Let one final model use that artifact.

For coding, our current scout architecture is already closer to the right shape
than a generic answer panel:

- Scouts run before edits.
- Scouts should not own patches.
- Scouts collect likely files, repro ideas, edge cases, paired APIs, and wrong
  fixes to avoid.
- A synthesis role can replace raw scout notes with one `SCOUT_SYNTHESIS`
  packet before the primary build pass.
- Later deterministic verification and patch tournaments still decide code
  outcomes when there is executable evidence.

The gap: scout synthesis is currently free-form prose. It preserves
disagreements in the prompt, but the runner does not require or parse a
structured artifact. That makes the output harder to audit, harder to compare
across benchmark runs, and easier for the builder or reviewer to ignore.

## Non-Goals

- Do not enable unprotected eager patch tournaments. In this historical
  benchmark handoff, the protected DSv4-primary/MiMo-candidate
  `portfolio_tournament` was the measured arm under study, not the current
  public onboarding default.
- Do not let multiple models edit the same workspace.
- Do not let a model judge replace a patch that already passes deterministic
  verification.
- Do not add broad web access for SWE-bench-style benchmarks.
- Do not make scout failure terminal. Bad scout output should degrade to the
  existing legacy text path.

## Recommended Change 1: Structured Scout Synthesis

Add a Fusion-style structured artifact for `implementation-scout-synthesis`.
Keep the existing `SCOUT_SYNTHESIS:` text marker for backward compatibility,
but prefer a parseable JSON block when available.

Suggested marker:

````text
SCOUT_SYNTHESIS_JSON:
```json
{
  "consensus": [
    {
      "claim": "Short claim supported by multiple scouts or retrieved context.",
      "sources": ["deepseek-flash-worker"],
      "confidence": "medium"
    }
  ],
  "disagreements": [
    {
      "topic": "Competing root cause or fix direction.",
      "positions": [
        { "source": "deepseek-flash-worker", "claim": "Position A" },
        { "source": "qwen-worker", "claim": "Position B" }
      ],
      "how_to_resolve": "Focused check or file inspection that should decide it."
    }
  ],
  "likely_files": [
    {
      "path": "src/example.ts",
      "symbol": "optionalSymbol",
      "reason": "Why this file matters.",
      "sources": ["deepseek-flash-worker"]
    }
  ],
  "focused_tests": [
    {
      "command": "pnpm test -- example.test.ts",
      "purpose": "What this should prove.",
      "expected_failure_signal": "Expected assertion/error before the fix, if known.",
      "sources": ["qwen-worker"]
    }
  ],
  "edge_cases": [
    {
      "case": "Boundary or compatibility case.",
      "risk": "What could regress.",
      "sources": ["deepseek-flash-worker"]
    }
  ],
  "wrong_fixes_to_avoid": [
    {
      "fix": "Tempting narrow fix.",
      "why_wrong": "Why it may miss hidden tests or break paired behavior.",
      "sources": ["qwen-worker"]
    }
  ],
  "implementation_candidates": [
    {
      "approach": "Candidate fix direction.",
      "confidence": "low",
      "hidden_test_risk": "What hidden tests may catch.",
      "distinguishing_check": "Smallest check that separates this from alternatives.",
      "sources": ["deepseek-flash-worker"]
    }
  ],
  "open_questions": [
    {
      "question": "Unresolved issue the builder should verify in code.",
      "why_it_matters": "Risk if ignored.",
      "sources": ["qwen-worker"]
    }
  ]
}
```
````

Implementation notes:

- Update `implementationScoutSynthesisFocus(...)` in
  `apps/runner/src/pipeline.ts`.
- Ask the synthesis role to emit both:
  - `SCOUT_SYNTHESIS_JSON:` with the JSON block above.
  - `SCOUT_SYNTHESIS:` with a compact human-readable rendering.
- Add a parser, for example `parseScoutSynthesisArtifact(summary: string)`.
- Add a renderer, for example
  `renderScoutSynthesisArtifactForBuilder(artifact)`, so the primary builder
  sees compact ordered sections rather than raw JSON noise.
- In `synthesizeImplementationScoutEvidence(...)`, store both forms:
  - `payload.summary`: existing normalized text.
  - `payload.artifact`: parsed JSON if valid.
  - `payload.artifactValid`: boolean.
- If JSON parsing fails, keep the current fallback behavior. Optionally retry
  once with a strict "repair this JSON only" prompt, but do not fail the run.

Expected unit tests:

- Structured synthesis is parsed and emitted on
  `implementation.scout.synthesis.completed`.
- The orchestrator sees the rendered structured synthesis.
- Raw scout outputs are still removed from the builder context when synthesis
  succeeds.
- Invalid JSON falls back to legacy `SCOUT_SYNTHESIS:` text and sets
  `artifactValid: false`.
- Provenance survives when two scouts disagree.

## Recommended Change 2: Make Scouts Deliberately Diverse

Right now scouts can become redundant: two cheap workers may inspect the same
obvious file and produce similar prose. Fusion's value comes from independent
coverage. For coding, we should induce useful diversity without giving scouts
write ownership.

Update `implementationScoutTask(...)` so different scout slots emphasize
different lenses:

- Scout 1: root cause, control flow, likely files/symbols.
- Scout 2: focused repro/test, edge cases, paired APIs, compatibility traps.
- Scout 3, if enabled: wrong fixes, hidden-test risks, data/schema/security
  implications.

Keep all scouts responsible for the same final categories, but bias their
attention. This should improve coverage without increasing the number of
agents.

Suggested task text addition:

```text
Your assigned scout lens is: <lens>.
Still report all categories, but spend extra attention on that lens and avoid
repeating obvious findings unless they are important evidence.
```

Expected unit tests:

- Generated scout delegation tasks include distinct lens text by index.
- Existing one-scout behavior remains valid.
- Scouts still receive the no-edit, no-secrets, no-web benchmark restrictions.

## Recommended Change 3: Add Scout Coverage To Review

The reviewer already gets an instruction to check `SCOUT_SYNTHESIS` risks.
Make that check more explicit and measurable.

Add a required section or marker to review output when scout synthesis exists:

```text
AI_DEV_TEAM_SCOUT_COVERAGE: covered
```

Allowed values:

- `covered`: named scout risks were either handled or shown not applicable.
- `partial`: at least one plausible scout risk remains untested or unhandled.
- `not_applicable`: scout artifact did not contain actionable risks.

Do not make this a separate model call. It should be part of the existing
review pass. If the review status is `clean` while scout coverage is `partial`,
consider treating the review as `needs_fix` in a follow-up change, but benchmark
the marker first before making it gating.

Expected unit tests:

- When prior output contains structured scout risks, reviewer prompt asks for
  scout coverage.
- Review event payload exposes parsed scout coverage when present.
- Missing scout coverage does not break legacy reviews initially.

## Recommended Change 4: Add Benchmark Metrics

Add cheap metrics to benchmark artifacts so we can see whether the scout changes
help for the right reason.

Suggested metrics:

- `scout_enabled`: boolean.
- `scout_agents_started`: number.
- `scout_synthesis_used`: boolean.
- `scout_artifact_valid`: boolean.
- `scout_artifact_bytes`: number.
- `scout_synthesis_bytes`: number sent to builder.
- `scout_likely_file_gold_hit_rate`: if gold files are available.
- `scout_focused_tests_count`: count from parsed artifact.
- `scout_wrong_fixes_count`: count from parsed artifact.
- `scout_coverage`: parsed review marker when available.
- `pass`, `pipeline_completed`, `budget_exhausted`, `wall_time_ms`,
  `total_cost_usd`: existing or existing-equivalent outcome metrics.

For SWE-bench tasks with gold patches, the most useful early signal is whether
`likely_files` overlap the gold touched files. That is much cheaper to evaluate
than waiting for pass-rate changes on a tiny sample.

## Benchmark Matrix

Keep the first benchmark small and controlled. Do not combine this with eager
tandem build changes.

Recommended first run:

```text
5 SWE-bench Lite dev instances x 3 profiles
1 repair loop
no tandem build
no frontier gate
same primary/reviewer models across profiles
same hard caps across profiles
```

Profiles:

1. `baseline_no_scout`
   - `workflow.scout.enabled: false`
   - tandem build off
   - frontier gates off

2. `legacy_scout`
   - current scout behavior
   - free-form `SCOUT_SYNTHESIS`
   - no structured parser

3. `structured_scout`
   - structured scout JSON
   - diversified scout lenses
   - review scout coverage marker

Interpretation:

- Structured scout is a win if pass/completion improves without a large cost
  increase.
- Structured scout is also promising if gold-file hit rate improves and review
  finds fewer "wrong file/wrong root cause" failures, even if the first sample
  is too small for pass-rate confidence.
- Treat it as negative if cost rises by more than roughly 20 percent with no
  improvement in completion, gold-file hit rate, or error category.
- Track budget exhaustion separately. A scout that improves reasoning but causes
  more hard-cap failures needs compression or fewer agents, not necessarily
  removal.

## Larger Follow-Up Matrix

Only after the small run:

```text
20 SWE-bench Lite/dev instances x 3 profiles
same instance set for every profile
same seed/order where applicable
retrieval eval over the full available set
```

Optional fourth profile:

- `structured_scout_one_agent`
  - structured synthesis disabled because only one scout runs
  - one diversified scout prompt
  - useful to separate "extra parallel model" from "better scout prompt"

Optional fifth profile:

- `structured_scout_plus_adaptive_tournament`
  - keep `candidateExecution: adaptive`
  - candidates only after explicit request or deterministic verification failure
  - use this only after the scout-only effect is measured

## Failure Categories To Label

Ask the benchmark session to label failures manually or semi-automatically from
events:

- `wrong_files`: builder worked in files not related to gold or issue evidence.
- `missed_edge_case`: likely file was right, behavior was too narrow.
- `bad_repro`: test/check did not exercise the reported bug.
- `overfit_fix`: solved visible case but broke paired API or compatibility.
- `scout_noise`: scout artifact distracted builder with unsupported claims.
- `review_ignored_scout`: reviewer marked clean while structured scout risk was
  unhandled.
- `budget_or_timeout`: pipeline ended because of cap or wall time.

These labels matter because scout changes should primarily reduce
`wrong_files`, `bad_repro`, and `missed_edge_case`. They will not fix every
implementation or API-design failure.

## Safety Constraints To Preserve

- Scouts must not edit files or create patches.
- Scouts must not read secrets or environment values.
- Scouts must not use hidden benchmark answers, future commits, or broad web
  search.
- Scouts should run in isolated subagent workspaces when possible.
- Builder should receive synthesized scout evidence, not all raw scout output,
  when synthesis succeeds.
- Deterministic verification remains the source of truth.

## Suggested Implementation Order

1. Add the structured synthesis schema and parser.
2. Render parsed synthesis into compact builder-facing text.
3. Emit parsed synthesis metadata in scout events.
4. Add diversified scout lenses.
5. Add review scout coverage marker parsing.
6. Add benchmark metrics.
7. Run unit tests.
8. Run the 5-instance micro-eval matrix.
9. Decide whether to expand to 20 instances.

## Success Criteria

Minimum code-quality bar:

- Existing scout tests still pass.
- New parser/fallback tests pass.
- Benchmark artifacts include enough fields to compare scout quality without
  reading every transcript.
- No unprotected eager tandem build behavior. The measured cheap-stack default
  is the protected `portfolio_tournament` path, not shared-workspace
  collaboration or a blocking reviewer.

Minimum benchmark bar:

- `structured_scout` does not materially increase non-completion or hard-cap
  failures.
- `structured_scout` improves at least one of:
  - pass/completion on the micro-eval,
  - gold-file hit rate,
  - failure category distribution,
  - reviewer detection of unhandled scout risks.

If the first sample is mixed, keep the structured artifact but reduce cost:

- lower `synthesisMaxChars`,
- one scout for standard tasks and two scouts for hard/risky tasks,
- omit low-value artifact sections from the builder rendering while retaining
  them in event payloads.

## 2026-06-14 Benchmark Follow-Up

This section records the historical follow-up that motivated the next scout
iteration. Treat these as cheap-sample hypothesis checks, not final product
capability claims. A SWE-bench Verified 50 run was recorded at 28/50, or 56%, at
about $0.33 per instance; its raw evidence is unavailable in this release, so it
is context rather than a public capability claim.

### Pricing Correction

Direct Xiaomi MiMo pricing in the bundled Pi model metadata was stale for
`provider: xiaomi`. On 2026-06-14, official overseas pay-as-you-go pricing was:

- `mimo-v2.5-pro`: $0.435/M input, $0.0036/M cache-hit input, $0.87/M output.
- `deepseek-v4-pro`: $0.435/M input, $0.003625/M cache-hit input,
  $0.87/M output.

Upstream `@earendil-works/pi-ai@0.79.3` still had stale direct
`xiaomi/mimo-v2.5-pro` pricing when checked, so a local direct-Xiaomi override
was required. The stale-pricing DS-main/MiMo-scout run under
`.ai-dev-team/bench/theory-40/` is invalid as a capability datapoint: it wrote
20 predictions but only 11 non-empty patches because the budget gate was tripped
by bad MiMo scout accounting.

### Corrected Next-20 Result

Dataset:
`.ai-dev-team/bench/theory-40-fixed/data/swe-lite-test-20-40.jsonl`.
This is the next 20 SWE-bench Lite `test` rows after the earlier theory-20
sample; all instances are Django.

Scoring used Kubernetes pods with generated `swebench/sweb.eval` tasks and
`swebench.harness.grading.get_eval_report`. Eval scripts used the same local
`--no-build-isolation` patch as the earlier scoring runs because cluster pod
egress to PyPI times out.

| Arm | Score | Recorded generation cost | Notes |
| --- | ---: | ---: | --- |
| `dsv4-pro-only` | 16/20 | $0.535958 | Best result on this slice; one non-empty patch recorded zero cost, so cost is a slight undercount. |
| `mimo-main-dsv4-pro-scout` | 15/20 | $1.067390 | No empty patches. Scout helped versus MiMo-only, but did not beat DS-only. |
| `mimo-main-dsv4-pro-fusion-scout` | 15/20 | $1.524518 recorded | Structured scout synthesis variant. Tied the non-fusion MiMo-main + DSv4 scout arm, but cost more and did not beat DS-only. One non-empty patch recorded zero cost after wall-cap termination, so cost is a slight undercount. |
| `dsv4-pro-main-mimo-scout` | 14/20 | $1.287127 | One empty patch, `django__django-11905`; one case exceeded the nominal per-instance cap while still producing a patch. |
| `mimo-only` | 13/20 | $0.837662 recorded | One non-empty patch recorded zero cost after wall-cap termination, so cost is an undercount. |

Interpretation: this corrected next-20 slice does not validate a general tandem
advantage. DSv4 Pro-only was strongest and cheapest. MiMo-main with DeepSeek
scout beat MiMo-only by two instances, so scout work may help MiMo on this
slice, but the current scout path is not strong enough to beat the best
single-model cheap stack. The measured fusion-style structured synthesis run
tied the non-fusion MiMo-main + DSv4 scout arm at higher recorded cost, so this
specific implementation should not be treated as a validated improvement.

Artifacts:

- Full local ledger:
  `.ai-dev-team/bench/BENCHMARK_LEDGER.md`.
- Corrected next-20 predictions:
  `.ai-dev-team/bench/theory-40-fixed/final/`.
- Corrected next-20 score reports:
  `.ai-dev-team/bench/theory-40-fixed/k8s-score-*/reports/`.

## References

- OpenRouter Fusion Router:
  <https://openrouter.ai/docs/guides/routing/routers/fusion-router>
- OpenRouter Fusion plugin:
  <https://openrouter.ai/docs/guides/features/plugins/fusion>
- Current scout implementation touch points:
  `apps/runner/src/pipeline.ts` functions
  `synthesizeImplementationScoutEvidence(...)`,
  `implementationScoutTask(...)`, and
  `implementationScoutSynthesisFocus(...)`.
