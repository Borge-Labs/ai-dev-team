# Benchmark Results

This file preserves self-reported historical benchmark observations used for
local follow-up decisions. Raw predictions, run manifests, evaluator reports,
and the detailed ledger are not included in this public snapshot, so the figures
cannot be independently reproduced from this repository. Do not present them as
verified capability or leaderboard results.

## TL;DR

- On the pre-registered fresh mixed 40-instance SWE-bench Lite slice, DeepSeek
  v4 Pro alone scored 28/40 at $1.21 total, the highest score among the measured
  cheap configurations.
- The DSv4+MiMo portfolio scored 17/20 versus DSv4-only's 16/20 on a Django-only
  slice, then 27/40 versus 28/40 on the mixed slice, with no portfolio-only
  resolves and about 3x the cost. The internal production configuration later
  removed the tournament after the second builder won 6 of 61 judged
  tournaments across 210 real jobs, all on vague prompts.
- The first live review arm retained that portfolio and added Qwen3.7 Plus
  review and repair. Although repair ran on roughly 40% of attempts, the arm
  scored 26/40 at a token-reconciled $3.64, and its resolved set was a strict
  subset of DSv4-only's 28/40 set. Without a real test signal, this arm showed
  no benchmark resolve-rate gain. Separate reviewer evidence concerned
  seeded-bug coverage and delivery completeness.
- Codex/GPT-5.5 at xhigh effort scored 33/40 on the same slice versus
  DSv4-only's 28/40. Codex resolved seven cases DSv4-only missed and missed two
  cases DSv4-only resolved. Its roughly $50 API-equivalent estimate was about
  40x DSv4-only's recorded cost, but the run was subscription-backed, so $50
  was not actual marginal spend.
- GLM-5.2 scored 24/40 at $5.37 on the mixed slice. It resolved two cases
  DSv4-only missed but scored lower and cost more as a primary there. A later
  seeded-bug reviewer bake-off selected Qwen3.7 Plus rather than GLM for
  internal review.
- Historical context only: a SWE-bench Verified 50-instance run with MiMo as
  main and DeepSeek as scout was reported as 28/50 (56%) at about $0.33 per
  instance. Its raw artifacts are absent from this snapshot, so the result
  remains a self-reported observation, not a leaderboard result.

## Reference Results

| Date | Benchmark | System | Result | Cost | Notes |
| --- | --- | --- | --- | --- | --- |
| 2026-06 | SWE-bench Verified 50 | ai-dev-team, MiMo Pro main + DeepSeek scout | 28/50, 56% | about $0.33/instance | Historical self-reported observation; raw run and evaluator artifacts are unavailable in this release. |
| 2026-06 | SWE-bench Verified 11-instance slice | GPT-5.5 comparison | 8/11 completed/passed | unknown | Stopped after balance exhaustion. Same observed slice: Prometheus+GPT-5 10/11, Gemini 9/11, Opus/OpenHands 8/11. |

## Local 20-Sample Results

All rows below are small-sample checks, not final capability claims. Scoring used
Kubernetes pods with `swebench/sweb.eval` images and `swebench.get_eval_report`.
Generated eval scripts used the local `--no-build-isolation` patch because
cluster pod egress to PyPI times out.

### Theory 20: First 20 SWE-bench Lite Test Rows

| Date | Arm | Harness | Models / Settings | Score | Cost | Notes |
| --- | --- | --- | --- | ---: | ---: | --- |
| 2026-06-14 | `codex-gpt-5.5-xhigh` | Codex CLI 0.139.0 | `gpt-5.5`, xhigh reasoning | 18/20 | API-equivalent $27.6734; upper-bound $30.3109 | Subscription-backed local run; unresolved: `astropy__astropy-14365`, `astropy__astropy-7746`. |
| 2026-06-14 | `mimo-main-dsv4-pro-scout` | ai-dev-team | MiMo Pro main high, DSv4 Pro scout max | 17/20 | $0.719151 | Tied top cheap-stack score on this sample. |
| 2026-06-14 | `dsv4-pro-only` | ai-dev-team | DSv4 Pro only, max effort | 17/20 | $0.591829 | Matched the tandem score at lower cost. |
| 2026-06-14 | `mimo-only` | ai-dev-team | MiMo Pro only, max effort | 17/20 | $3.140589 | Matched the tandem score, materially more expensive before Xiaomi pricing correction was discovered. |
| 2026-06-14 | `claude-code-dsv4-pro-max-providercost` | Claude Code 2.1.177 | DSv4 Pro via Anthropic-compatible endpoint, max effort | 16/20 | provider-estimated $0.4928; CLI-reported $16.4049 | CLI cost was not provider truth. |
| 2026-06-14 | `dsv4-pro-main-mimo-scout` | ai-dev-team | DSv4 Pro main max, MiMo Pro scout high | 15/20 | $0.266029 | Earlier cheap-sample tandem variant. |
| 2026-06-14 | `claude-code-mimo-pro-max` | Claude Code 2.1.177 | MiMo Pro via Anthropic-compatible endpoint, max effort | 14/20 | provider-estimated $4.2498; CLI-reported $17.2240 | Claude Code did not beat ai-dev-team on this sample. |
| 2026-06-14 | `mimo-main-ds-flash-scout` | ai-dev-team | MiMo Pro main high, DSv4 Flash scout low | 13/20 | $0.356724 | One empty patch. |

### Theory 40: Corrected Next 20 SWE-bench Lite Test Rows

This next-20 slice is all Django instances from `django__django-11630` through
`django__django-12700`. Direct Xiaomi MiMo pricing was corrected before the
MiMo-containing runs. Official 2026-06-14 direct rates used:

- `mimo-v2.5-pro`: $0.435/M input, $0.0036/M cache-hit input, $0.87/M output.
- `deepseek-v4-pro`: $0.435/M input, $0.003625/M cache-hit input, $0.87/M output.

| Date | Arm | Harness | Models / Settings | Score | Cost | Notes |
| --- | --- | --- | --- | ---: | ---: | --- |
| 2026-06-14 | `dsv4-pro-only` | ai-dev-team | DSv4 Pro only, max effort | 16/20 | $0.535958 | Best corrected next-20 result. One non-empty patch recorded zero cost, so cost is a slight undercount. |
| 2026-06-14 | `mimo-main-dsv4-pro-scout` | ai-dev-team | MiMo Pro main max, DSv4 Pro scout max | 15/20 | $1.067390 | Scout helped versus MiMo-only, but did not beat DS-only. |
| 2026-06-15 | `mimo-primary-dsv4-candidate-tournament-v2` | ai-dev-team | MiMo Pro primary max, DSv4 Pro candidate max, DSv4 Pro judge max | 15/20 selected | $2.181234 | Patch tournament selected score. Primary-only variant scored 14/20; candidate-only variant scored 2/20 with only 3 non-empty candidate diffs; oracle best-of-two was 15/20. Selector matched oracle, rescued `django__django-11964`, and broke no primary passes. |
| 2026-06-14 | `dsv4-pro-main-mimo-scout` | ai-dev-team | DSv4 Pro main max, MiMo Pro scout max | 14/20 | $1.287127 | One empty patch; stale-pricing predecessor of this run is invalid. |
| 2026-06-14 | `mimo-only` | ai-dev-team | MiMo Pro only, max effort | 13/20 | $0.837662 recorded | Cost is an undercount because one non-empty patch recorded zero cost after wall-cap termination. |
| 2026-06-15 | `mimo-main-dsv4-pro-fusion-scout` | ai-dev-team | MiMo Pro main max, two DSv4 Pro scouts max, DSv4 Pro structured scout synthesis max | 15/20 | $1.524518 recorded | Tied the non-fusion MiMo-main + DSv4 scout arm, but did not beat DSv4-only. One non-empty patch recorded zero cost after wall-cap termination, so cost is a slight undercount. |

### Strict Scout Fresh 20: SWE-bench Lite Test Rows 40-59

This fresh 20-row slice is all Django instances from `django__django-12708`
through `django__django-13658`. The strict scout contract forced scouts to
produce likely files/functions, root-cause hypotheses, risky edge cases, paired
API surfaces, one focused repro/test idea, wrong fixes to avoid, confidence,
and uncertainty. Implementers had to record scout claims used and rejected.
Total measured generation spend for the original four strict-scout arms was
$2.887646, below the approved $10 cap. The later `portfolio_tournament`
follow-ups were run under separate $5 caps; the first fully valid live
portfolio run cost $1.554470.

| Date | Arm | Harness | Models / Settings | Score | Cost | Notes |
| --- | --- | --- | --- | ---: | ---: | --- |
| 2026-06-15 | `dsv4-pro-only` | ai-dev-team | DSv4 Pro only, max effort | 16/20 | $0.456946 | Best measured arm on this fresh slice. |
| 2026-06-15 | `dsv4-pro-main-mimo-strict-scout` | ai-dev-team | DSv4 Pro main max, MiMo Pro strict scout max | 15/20 | $0.937240 | Rescued `django__django-13315` versus DSv4-only, but broke `django__django-13230` and `django__django-13321`; `django__django-13265` produced no patch after repeated hangs. |
| 2026-06-15 | `mimo-main-dsv4-pro-strict-scout` | ai-dev-team | MiMo Pro main max, DSv4 Pro strict scout max | 15/20 | $1.040455 | Rescued `django__django-13401` and `django__django-13551` versus MiMo-only, but broke `django__django-13230`; `django__django-13265` produced no patch after repeated hangs. |
| 2026-06-15 | `mimo-only` | ai-dev-team | MiMo Pro only, max effort | 14/20 | $0.453004 | MiMo-only added no unique wins over DSv4-only on the singleton baseline pair. |
| 2026-06-15 | `dsv4-pro-main-mimo-protected-tournament` | ai-dev-team | DSv4 Pro primary max, MiMo Pro candidate max, protected patch tournament | 11/20 | $0.610704 | Diagnostic dynamic run, not competitive: 7/20 rows produced no patch after startup/provider stalls. Among generated patches it resolved 11/13 and captured `django__django-13315`, but still failed `django__django-13230` and `django__django-13321`; the protected judge kept the in-run primary on those cases, so this mode protects only the current primary patch, not a previously saved DSv4-only baseline artifact. |
| 2026-06-15 | `dsv4-pro-main-mimo-portfolio-tournament` | ai-dev-team | DSv4 Pro primary max, MiMo Pro candidate max, DSv4 Pro judge max, live `portfolio_tournament` before candidate-worktree cleanup | 15/20 | $0.786372 | Superseded diagnostic run: it produced 20/20 final non-empty patches, but candidate worktree creation failed in 12/20 rows because stale `/tmp/ai-dev-team-worktrees` entries exhausted local worktree space/inodes. Only 8/20 rows reached candidate completion and judge completion, so this was not a fair live portfolio measurement. |
| 2026-06-15 | `dsv4-pro-main-mimo-portfolio-tournament-cleaned` | ai-dev-team | DSv4 Pro primary max, MiMo Pro candidate max, DSv4 Pro judge max, live `portfolio_tournament` after candidate-worktree cleanup | 17/20 | $1.554470 | First fully valid live portfolio measurement on this fresh slice: 20/20 final non-empty patches, 20/20 candidate completions, and 20/20 judge completions. Beat DSv4-only by one point while staying below the 18/20 oracle union. Resolved `django__django-13315` and `django__django-13401`; unresolved: `django__django-13220`, `django__django-13265`, `django__django-13321`. `django__django-13265` and `django__django-13315` required a targeted long-timeout single-worker rerun after timing out in the parallel pass. |
| 2026-06-16 | `mimo-main-dsv4-pro-portfolio-tournament-cleaned` | ai-dev-team | MiMo Pro primary max, DSv4 Pro candidate max, MiMo Pro judge max, mirrored live `portfolio_tournament` after candidate-worktree cleanup | 15/20 | $1.142774 recorded | Clean mirrored portfolio measurement: 20/20 final non-empty patches, 20/20 k8s eval pods completed, 0 scoring errors. Main pass produced 18/20 predictions; `django__django-13265` and `django__django-13315` needed a targeted long-timeout single-worker repair. `django__django-13265` reported zero usage despite producing a patch, so recorded cost is a slight undercount. Unresolved: `django__django-13220`, `django__django-13265`, `django__django-13321`, `django__django-13401`, `django__django-13551`. |
| 2026-06-16 | `dsv4-pro-main-local-ai-portfolio-tournament-cleaned` | ai-dev-team | DSv4 Pro primary max, local-AI candidate, DSv4 Pro judge max, live `portfolio_tournament` with 7-minute candidate cap | 15/20 | $0.517581 | Local-AI helper comparison against MiMo-as-helper. Produced 20/20 final non-empty patches and 20/20 k8s eval pods completed with 0 scoring errors, but scored two points below DSv4+MiMo portfolio and one point below DSv4-only. Resolved `django__django-13265`, which DSv4+MiMo portfolio missed, but failed `django__django-12856`, `django__django-13315`, and `django__django-13551`; unresolved: `django__django-12856`, `django__django-13220`, `django__django-13315`, `django__django-13321`, `django__django-13551`. Local service was operationally poor, with repeated 502s and client-timeout broken pipes; `candidateTimeoutMs` was added so a weak optional challenger cannot consume the whole case budget. |
| 2026-06-16 | `dsv4-pro-main-mimo-portfolio-repro-selector` | ai-dev-team | DSv4 Pro primary max, MiMo Pro candidate max, DSv4 Pro judge max, `portfolio_tournament` plus repro-test-first selector validation | 0/3 targeted; would leave 17/20 full slice unchanged | $0.313022 | Targeted only the three unresolved cases from the 17/20 cleaned live portfolio: `django__django-13220`, `django__django-13265`, `django__django-13321`. Produced 3/3 non-empty patches and 3/3 k8s eval pods completed with 0 scoring errors, but all three remained unresolved. The generated repro tests ran against both primary and candidate patches and passed in all three cases, so the selector kept the DSv4 primary each time. This validates the selector artifact/repro plumbing but did not close the oracle gap. |

### Fresh Mixed 40: SWE-bench Lite Test Rows Excluding 0-59

This pre-registered fresh 40-row slice excludes the earlier rows 0-59 and uses
seed `20260616`. It contains 12 Django, 6 scikit-learn, 6 SymPy, 5 Sphinx, 3
Matplotlib, 2 xarray, 2 pylint, and one each of seaborn, Flask, requests, and
pytest. All scored arms used the same k8s scorer convention as above.
`psf__requests-2317` hit the same scorer timeout/error in all arms and is
counted unresolved.

| Date | Arm | Harness | Models / Settings | Score | Cost | Notes |
| --- | --- | --- | --- | ---: | ---: | --- |
| 2026-06-16 | `dsv4-pro-only` | ai-dev-team | DSv4 Pro only, max effort | 28/40 | $1.214796 | 40/40 predictions and 40/40 non-empty patches. This was the best cheap-stack arm on the fresh mixed slice. |
| 2026-06-16 | `dsv4-pro-main-mimo-portfolio-tournament` | ai-dev-team | DSv4 Pro primary max, MiMo Pro candidate max, DSv4 Pro judge max, live `portfolio_tournament` | 27/40 | $3.794085 | 40/40 scored predictions with no empty patches after one targeted repair for `matplotlib__matplotlib-25079`. Did not repeat the earlier +1 portfolio edge; DSv4-only uniquely resolved `mwaskom__seaborn-3190`, while the portfolio resolved no instance that DSv4-only missed. The DSv4-only plus portfolio oracle was therefore still 28/40. |
| 2026-06-16 | `codex-gpt-5.5-xhigh` | Codex CLI | `gpt-5.5`, `model_reasoning_effort=xhigh` | 33/40 | API-equivalent $50.098399; upper-bound $55.057909; actual marginal spend subscription-backed | Frontier comparison on the same 40. Codex solved seven instances DSv4-only missed and missed two instances DSv4-only solved; all-three oracle was 35/40. |
| 2026-06-17 | `glm-5.2-only-v3` | ai-dev-team | GLM-5.2 via OpenRouter, xhigh effort | 24/40 | $5.374871 | 40/40 predictions, 39/40 non-empty patches, one scorer-output error on the shared `psf__requests-2317` timeout case. GLM-only resolved two DSv4 misses (`pallets__flask-5063`, `scikit-learn__scikit-learn-25747`) but missed six DSv4 solves and had no solves over Codex/GPT-5.5. This falsifies GLM as a cheap primary solver on this slice; GLM remains plausible only as a targeted selector/probe/reviewer. |
| 2026-07-05 | `dsv4-mimo-portfolio-qwen-review` | ai-dev-team | DSv4 primary/judge max, MiMo candidate max, Qwen3.7 Plus reviewer, 2 review iterations + 1 repair loop, no-op deterministic verification | 26/40 | $3.64 reconciled | First arm with a live review loop; see interpretation. Recorded cost was $2.49 because qwen review calls recorded $0 (missing OpenRouter cost metadata); qwen recomputed from 2.01M/0.40M tokens at official rates. |

Fresh mixed-40 discordants:

- Portfolio-only over DSv4-only: none.
- DSv4-only over portfolio: `mwaskom__seaborn-3190`.
- Codex/GPT-5.5 xhigh over DSv4-only: `django__django-14155`,
  `django__django-14534`, `django__django-15819`,
  `matplotlib__matplotlib-23987`, `pallets__flask-5063`,
  `scikit-learn__scikit-learn-25747`, `sphinx-doc__sphinx-7686`.
- DSv4-only over Codex/GPT-5.5 xhigh: `sphinx-doc__sphinx-8506`,
  `sympy__sympy-14817`.
- GLM-only over DSv4-only: `pallets__flask-5063`,
  `scikit-learn__scikit-learn-25747`.
- DSv4-only over GLM-only: `matplotlib__matplotlib-25079`,
  `mwaskom__seaborn-3190`, `pylint-dev__pylint-7080`,
  `sphinx-doc__sphinx-8506`, `sympy__sympy-14817`,
  `sympy__sympy-19487`.
- GLM-only over Codex/GPT-5.5 xhigh: none.
- No measured arm resolved: `psf__requests-2317`,
  `pylint-dev__pylint-7228`, `scikit-learn__scikit-learn-10508`,
  `scikit-learn__scikit-learn-10949`, `sphinx-doc__sphinx-8282`.

### Fusion Scout Hard-5 Follow-Up

This is a targeted hard/interesting subset, not a random sample:
`django__django-11630`, `django__django-11742`, `django__django-11905`,
`django__django-11964`, and `django__django-12308`. Prior measured scores on
this subset were: MiMo-only 0/5, MiMo-main + DSv4 scout 0/5, two-DSv4 fusion
scout 0/5, DSv4-only 1/5, and patch-tournament selected 1/5.

| Date | Arm | Harness | Models / Settings | Score | Cost | Notes |
| --- | --- | --- | --- | ---: | ---: | --- |
| 2026-06-15 | `mimo-main-dsv4-qwen-fusion3-scout-hard5` | ai-dev-team | MiMo Pro main max, DSv4 Pro root scout max, DSv4 Pro repro scout max, Qwen3.7 Plus risk scout, DSv4 Pro structured scout synthesis max | 1/5 | $0.584550 | Resolved only `django__django-11964`; all five patches non-empty and all five k8s eval pods completed. Matched DSv4-only and patch-tournament selected on this targeted subset, while beating prior MiMo-only and MiMo+DSv4 scout variants on this subset. |

## Interpretation

- The recorded 28/50 Verified observation is historical context, not a public
  headline claim, because its raw evidence is unavailable in this release.
- The first 20-sample did not prove tandem advantage because DSv4-only and
  MiMo-only matched the best tandem score.
- The corrected next-20 sample also did not prove general tandem advantage:
  DSv4-only won at 16/20.
- MiMo-main plus DS scout beat MiMo-only on the corrected next-20 sample, so
  scout quality may matter specifically for MiMo. The fusion-scout run tied
  the non-fusion MiMo-main + DSv4 scout score but cost more, so it did not
  validate this structured synthesis variant as an improvement.
- The patch-tournament follow-up selected the oracle-best available patch on
  this slice, but the candidate path under-produced independent diffs: only
  3/20 DSv4 candidate diffs were non-empty. The run validates the selector on
  available candidates more than it validates a full independent best-of-two
  builder setup.
- The existing full standalone runs also bound the full-pipeline diversity
  upside on this slice: MiMo-only resolved 13/20, DSv4-only resolved 16/20,
  and their oracle union was still 16/20. MiMo added no rescues over the
  DSv4-only full pipeline on this slice.
- The hard-5 Fusion Scout follow-up shows a narrow rescue signal for
  hypothesis-fusion-before-patching: the three-scout variant recovered
  `django__django-11964`, matching DSv4-only and the patch-tournament selected
  result on the targeted subset. It did not exceed DSv4-only or tournament
  selected, so it is evidence of a possible MiMo-primary scout rescue path, not
  evidence that Fusion Scout beats the best cheap single-model baseline.
- The strict-scout fresh-20 run also changed the solved set but did not beat
  the best single-model baseline: DSv4-only scored 16/20, both strict-scout
  arms scored 15/20, and MiMo-only scored 14/20. The oracle union across all
  four arms was 18/20, showing method diversity produced unique solves, but the
  actual strict-scout workflows introduced enough breaks and one repeated
  no-patch failure on `django__django-13265` to lose to DSv4-only.
- The protected patch tournament follow-up did not convert the fresh-20 oracle
  potential into a dynamic win. It scored 11/20 because seven rows produced no
  patch, and its protected judge kept the in-run DSv4 primary for the two known
  DSv4-only pass / scout-break cases (`django__django-13230` and
  `django__django-13321`) but those in-run primary patches still failed hidden
  tests. A true do-no-harm portfolio needs an explicitly banked baseline patch
  artifact and a challenger selected against that artifact; this in-flow
  tournament is not that full saved-baseline portfolio yet.
- The first live `portfolio_tournament` follow-up was a useful diagnostic, but
  not a fair live portfolio measurement: 12/20 candidate branches failed while
  creating isolated worktrees under `/tmp`, so only 8/20 rows reached candidate
  completion and judge completion.
- After fixing candidate worktree cleanup and rerunning under the follow-up
  cap, the live `portfolio_tournament` produced 20/20 non-empty patches, 20/20
  candidate completions, and 20/20 judge completions, then scored 17/20. This
  is the first measured dynamic tandem win over the best cheap single-model
  baseline on this slice: DSv4-only scored 16/20, MiMo-only scored 14/20, and
  the live portfolio scored 17/20. It still leaves one oracle-available solve
  uncaptured relative to the 18/20 all-arm oracle union.
- The mirrored live portfolio, MiMo primary plus DSv4 candidate and MiMo judge,
  scored 15/20. On this slice, DSv4-primary portfolio is strictly better:
  every instance resolved by the MiMo-primary portfolio is also resolved by the
  DSv4-primary portfolio, and DSv4-primary additionally resolves
  `django__django-13401` and `django__django-13551`.
- The local-AI candidate follow-up also scored 15/20, below the 17/20
  DSv4-primary + MiMo-candidate portfolio and below the 16/20 DSv4-only
  baseline. It resolved `django__django-13265` but lost `django__django-12856`,
  `django__django-13315`, and `django__django-13551` relative to the MiMo
  helper run. Local AI is therefore worse than MiMo as DSv4's secondary on this
  slice, both in score and in operational reliability.
- The repro-test-first selector diagnostic on the three remaining unresolved
  cleaned-portfolio cases scored 0/3 under official k8s scoring. It produced
  useful selector artifacts and ran the generated repro probes against both the
  incumbent and candidate patches, but every generated probe passed both patches
  and the judge kept DSv4 primary. This shows the plumbing works but the probes
  were not discriminating enough to capture the missing oracle solve.
- On the fresh mixed-40 slice, the DSv4-primary/MiMo-candidate live portfolio
  did not repeat the earlier Django-heavy edge: DSv4-only scored 28/40 while
  the portfolio scored 27/40, with no portfolio-only solves. This is the best
  current falsification of a universal cheap-tandem default. The same slice
  shows a remaining frontier gap: Codex/GPT-5.5 xhigh scored 33/40, while the
  oracle over DSv4-only, portfolio, and Codex was 35/40.
- GLM-5.2 should not be used as a cheap primary solver on the measured mixed-40
  slice: GLM-only scored 24/40 at $5.374871, worse and more expensive than
  DSv4-only. It did add two DSv4-only misses, so the useful GLM direction is a
  bounded selector/probe/reviewer or rare rescue role, not full-time patching.
- The cleaned live portfolio run still exposed product-harness work to do:
  `django__django-13265` and `django__django-13315` timed out in the parallel
  pass and needed a targeted long-timeout single-worker retry. The runner can
  now recover to a full 20/20 prediction set, but product-grade tandem needs
  better timeout/heartbeat behavior before this can be treated as smooth live
  execution.
- Claude Code did not outperform ai-dev-team with DSv4 Pro or MiMo Pro on the
  first 20-sample. Codex/GPT-5.5 did outperform local cheap-stack arms, but at
  much higher API-equivalent cost and via ChatGPT subscription-backed execution.

## Historical Internal Default Decision

At this stage of the internal experiments, the measured configuration narrowed
to two postures: `cheap` for DSv4 Pro max alone on cheap/simple jobs, and
`default` for DSv4 Pro max as primary and judge with MiMo Pro max as the
independent `portfolio_tournament` candidate plus a required compressed GLM-5.2
final review gate. The unmeasured hard/risky profiles and legacy GPT/Opus gates
were removed from that internal configuration.

This is a chronological research decision, not the public onboarding default.
The public starter is mock-first and OpenAI-only. A DSv4/Qwen posture derived
from these results is retained separately in
[`examples/config/research-informed-dsv4-qwen.yaml`](../examples/config/research-informed-dsv4-qwen.yaml).
The exact single DSv4-build + Qwen-review pairing was not measured: the measured
Qwen arm also included a MiMo portfolio candidate.

The portfolio posture is promising but not a universal benchmark win: it beat
DSv4-only on the fresh 20-row Django-heavy slice at 17/20 versus 16/20, then
trailed DSv4-only on the fresh mixed-40 slice at 27/40 versus 28/40. The cheap
stack is not frontier-grade on the measured mixed slice; Codex/GPT-5.5 xhigh
scored 33/40 on the same cases. GLM-5.2 should not be a default primary patcher:
GLM-only scored 24/40 at $5.374871, while the anonymized two-service bakeoff's
GLM final-review gate caught real issues at a bounded $0.344376 GLM cost.

**Update 2026-06-23:** a controlled reviewer/planner bake-off
([reviewer-planner-bakeoff.md](reviewer-planner-bakeoff.md)) revised the
internal review selection: Qwen3.7 Plus matched GLM's 6/6 seeded-bug coverage at a
fraction of the cost while the DeepSeek reviewer proved blind to
conversation-ordering bugs, and GLM never out-planned DeepSeek on a three-task
difficulty ladder. The measured internal posture became planner/judge →
DeepSeek, reviewer → Qwen3.7 Plus, with GLM removed. Note the SWE-bench
arms above predate this and - importantly - ran with model review disabled
entirely: benchmark budgets set `maxRepairLoops: 0`, which skips the review
step after a clean build. They measure plan → build → deterministic verify
only.

**2026-07-05 follow-up - the refined internal posture, measured:** the first arm to run
with a live review loop (DSv4 primary/judge, MiMo portfolio candidate, Qwen3.7
Plus reviewer with a repair loop; June arms ran review-less) scored **26/40 at
a reconciled $3.64** on the same fresh mixed-40 slice. The reviewer was active - needs_fix plus a repair pass on roughly 40% of attempts - and the resolved
set is still a strict subset of DSv4-only's 28/40 (losing `django__django-16046`,
where review approved a patch that failed hidden tests, and
`matplotlib__matplotlib-25079`, an empty patch). It rescued
`mwaskom__seaborn-3190` relative to the review-less portfolio's 27/40. Read:
review-driven repair without a real test signal does not buy hidden-test
correctness on well-specified benchmark tasks; the reviewer's measured value
(seeded-bug coverage, delivery completeness) lives in a different metric.
DSv4-only remains the unbeaten cheap baseline on this slice. Cost note: the
run also exposed that qwen usage recorded $0 per call (missing OpenRouter cost
metadata in the runtime) - the published cost is token-reconciled at official
rates, which is the same discipline this document applies everywhere. Scope
note: this arm keeps the portfolio build to isolate the reviewer delta against
the June portfolio row. The internal production configuration dropped the tournament on
2026-06-25 (6/61 candidate wins over 210 real jobs, all on vague prompts; see
[reviewer-planner-bakeoff.md](reviewer-planner-bakeoff.md)), leaving a historical
single-DeepSeek build with the Qwen reviewer. That exact
combination is unmeasured on SWE-bench; it presumably sits near the DSv4-only
row, whose 28/40 already contains no review contribution.

To get closer to the 18/20 oracle union, the next engineering target is selector
capture, not more collaboration. The portfolio should preserve the incumbent
patch, collect stronger discriminating evidence for each challenger, and switch
only when that evidence justifies it. Initial selector-artifact and
repro-test-first plumbing now exists, but the first targeted diagnostic scored
0/3 because the generated probes were not discriminating against the selected
primary patches. Remaining work items:

- Make generated probes more discriminating: require a candidate-specific
  behavioral claim and prefer probes that fail one patch while passing another,
  not merely probes that both patches can satisfy.
- Add saved-baseline portfolio support for repeated/eval tasks, where the best
  known patch artifact is the incumbent instead of a fresh stochastic primary
  rerun.
- Mine oracle-rescue cases (`django__django-13265`, `django__django-13315`,
  `django__django-13401`, `django__django-13551`) for selector signals that can
  be recognized without hidden tests.

## Original artifact locations

The following paths describe the original private/local run environment. They
are ignored and are **not present** in this public snapshot:

- Local detailed ledger: `.ai-dev-team/bench/BENCHMARK_LEDGER.md`.
- Theory 20 predictions: `.ai-dev-team/bench/theory-20/final/`.
- Corrected next-20 predictions: `.ai-dev-team/bench/theory-40-fixed/final/`.
- Fusion Scout hard-5 predictions: `.ai-dev-team/bench/fusion-hard5/final/`.
- Strict Scout fresh-20 predictions: `.ai-dev-team/bench/strict-scout-40-60/final/`.
- Fresh mixed-40 predictions: `.ai-dev-team/bench/fresh-mixed-40/final/`.
- Fresh mixed-40 Codex predictions: `.ai-dev-team/bench/fresh-mixed-40/codex-gpt-5.5-xhigh/`.
- External harness predictions: `.ai-dev-team/bench/external-20/`.
- K8s score reports: `.ai-dev-team/bench/**/k8s-score*/reports/`.
