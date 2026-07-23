# Experiment Summary Tables

Last updated: 2026-07-05.

> Evidence status: these are self-reported historical observations. The raw
> predictions, manifests, evaluator reports, and detailed run ledger are not
> included in this public snapshot, so the figures cannot be independently
> reproduced from this repository.

## Reference Benchmarks

| Date | Slice | Arm | Harness | Models / setup | Score | Cost | Notes |
| --- | --- | --- | --- | --- | ---: | ---: | --- |
| 2026-06 | SWE-bench Verified 50 | ai-dev-team v50 | ai-dev-team | MiMo Pro main + DeepSeek scout | 28/50 | about $0.33/instance | Historical self-reported observation; raw evidence unavailable in this release. |
| 2026-06 | SWE-bench Verified 11-instance slice | GPT-5.5 comparison | unknown harness | GPT-5.5 | 8/11 completed/passed | unknown | Stopped after balance exhaustion. Same observed slice: Prometheus+GPT-5 10/11, Gemini 9/11, Opus/OpenHands 8/11. |

## SWE-bench Local Runs

| Date | Slice | Arm | Harness | Models / setup | Score | Cost | Notes |
| --- | --- | --- | --- | --- | ---: | ---: | --- |
| 2026-06-14 | First 20 SWE-bench Lite test rows | `codex-gpt-5.5-xhigh` | Codex CLI 0.139.0 | GPT-5.5, xhigh reasoning | 18/20 | API-equivalent $27.6734; upper-bound $30.3109 | Subscription-backed local run. |
| 2026-06-14 | First 20 SWE-bench Lite test rows | `mimo-main-dsv4-pro-scout` | ai-dev-team | MiMo Pro main high, DSv4 Pro scout max | 17/20 | $0.719151 | Tied top cheap-stack score on this sample. |
| 2026-06-14 | First 20 SWE-bench Lite test rows | `dsv4-pro-only` | ai-dev-team | DSv4 Pro only, max effort | 17/20 | $0.591829 | Matched tandem at lower cost. |
| 2026-06-14 | First 20 SWE-bench Lite test rows | `mimo-only` | ai-dev-team | MiMo Pro only, max effort | 17/20 | $3.140589 | Matched top cheap-stack score before Xiaomi pricing correction. |
| 2026-06-14 | First 20 SWE-bench Lite test rows | `claude-code-dsv4-pro-max-providercost` | Claude Code 2.1.177 | DSv4 Pro via Anthropic-compatible endpoint, max effort | 16/20 | provider-estimated $0.4928; CLI-reported $16.4049 | CLI cost was not provider truth. |
| 2026-06-14 | First 20 SWE-bench Lite test rows | `dsv4-pro-main-mimo-scout` | ai-dev-team | DSv4 Pro main max, MiMo Pro scout high | 15/20 | $0.266029 | Earlier tandem variant. |
| 2026-06-14 | First 20 SWE-bench Lite test rows | `claude-code-mimo-pro-max` | Claude Code 2.1.177 | MiMo Pro via Anthropic-compatible endpoint, max effort | 14/20 | provider-estimated $4.2498; CLI-reported $17.2240 | Claude Code did not beat ai-dev-team on this sample. |
| 2026-06-14 | First 20 SWE-bench Lite test rows | `mimo-main-ds-flash-scout` | ai-dev-team | MiMo Pro main high, DSv4 Flash scout low | 13/20 | $0.356724 | One empty patch. |
| 2026-06-14 | Corrected next-20 Django rows | `dsv4-pro-only` | ai-dev-team | DSv4 Pro only, max effort | 16/20 | $0.535958 | Best corrected next-20 result. |
| 2026-06-14 | Corrected next-20 Django rows | `mimo-main-dsv4-pro-scout` | ai-dev-team | MiMo Pro main max, DSv4 Pro scout max | 15/20 | $1.067390 | Scout helped versus MiMo-only, but did not beat DSv4-only. |
| 2026-06-15 | Corrected next-20 Django rows | `mimo-primary-dsv4-candidate-tournament-v2` | ai-dev-team | MiMo primary, DSv4 candidate, DSv4 judge | 15/20 selected | $2.181234 | Primary-only 14/20; candidate-only 2/20; oracle best-of-two 15/20. |
| 2026-06-14 | Corrected next-20 Django rows | `dsv4-pro-main-mimo-scout` | ai-dev-team | DSv4 Pro main max, MiMo Pro scout max | 14/20 | $1.287127 | One empty patch. |
| 2026-06-14 | Corrected next-20 Django rows | `mimo-only` | ai-dev-team | MiMo Pro only, max effort | 13/20 | $0.837662 recorded | Cost undercount from one zero-cost non-empty patch after wall-cap termination. |
| 2026-06-15 | Corrected next-20 Django rows | `mimo-main-dsv4-pro-fusion-scout` | ai-dev-team | MiMo main, two DSv4 scouts, DSv4 structured scout synthesis | 15/20 | $1.524518 recorded | Tied non-fusion MiMo-main + DSv4 scout, did not beat DSv4-only. |
| 2026-06-15 | Strict Scout fresh 20 Django rows 40-59 | `dsv4-pro-only` | ai-dev-team | DSv4 Pro only, max effort | 16/20 | $0.456946 | Best measured arm on this fresh slice. |
| 2026-06-15 | Strict Scout fresh 20 Django rows 40-59 | `dsv4-pro-main-mimo-strict-scout` | ai-dev-team | DSv4 main, MiMo strict scout | 15/20 | $0.937240 | Rescued one DSv4 miss but broke two DSv4 solves. |
| 2026-06-15 | Strict Scout fresh 20 Django rows 40-59 | `mimo-main-dsv4-pro-strict-scout` | ai-dev-team | MiMo main, DSv4 strict scout | 15/20 | $1.040455 | Changed solved set but did not beat DSv4-only. |
| 2026-06-15 | Strict Scout fresh 20 Django rows 40-59 | `mimo-only` | ai-dev-team | MiMo Pro only, max effort | 14/20 | $0.453004 | Added no unique wins over DSv4-only on singleton baseline pair. |
| 2026-06-15 | Strict Scout fresh 20 Django rows 40-59 | `dsv4-pro-main-mimo-protected-tournament` | ai-dev-team | DSv4 primary, MiMo candidate, protected patch tournament | 11/20 | $0.610704 | Diagnostic run; 7/20 no-patch rows. |
| 2026-06-15 | Strict Scout fresh 20 Django rows 40-59 | `dsv4-pro-main-mimo-portfolio-tournament` | ai-dev-team | DSv4 primary, MiMo candidate, DSv4 judge, pre-cleanup portfolio | 15/20 | $0.786372 | Superseded diagnostic; 12/20 candidate branches failed worktree creation. |
| 2026-06-15 | Strict Scout fresh 20 Django rows 40-59 | `dsv4-pro-main-mimo-portfolio-tournament-cleaned` | ai-dev-team | DSv4 primary, MiMo candidate, DSv4 judge, cleaned live portfolio | 17/20 | $1.554470 | First fully valid live tandem win over DSv4-only on this slice. |
| 2026-06-16 | Strict Scout fresh 20 Django rows 40-59 | `mimo-main-dsv4-pro-portfolio-tournament-cleaned` | ai-dev-team | MiMo primary, DSv4 candidate, MiMo judge | 15/20 | $1.142774 recorded | Mirrored portfolio; worse than DSv4-primary portfolio. |
| 2026-06-16 | Strict Scout fresh 20 Django rows 40-59 | `dsv4-pro-main-local-ai-portfolio-tournament-cleaned` | ai-dev-team | DSv4 primary, local-AI candidate, DSv4 judge | 15/20 | $0.517581 | Local-AI helper resolved one missed case but was operationally poor. |
| 2026-06-16 | Strict Scout fresh 20 Django rows 40-59 | `dsv4-pro-main-mimo-portfolio-repro-selector` | ai-dev-team | DSv4 primary, MiMo candidate, DSv4 judge, repro-selector | 0/3 targeted | $0.313022 | Targeted unresolved cases only; probes were non-discriminating. |
| 2026-06-15 | Fusion Scout hard-5 | `mimo-main-dsv4-qwen-fusion3-scout-hard5` | ai-dev-team | MiMo main, DSv4 root scout, DSv4 repro scout, Qwen risk scout, DSv4 synthesis | 1/5 | $0.584550 | Matched DSv4-only and tournament-selected on this targeted subset. |
| 2026-06-16 | Fresh mixed 40 | `dsv4-pro-only` | ai-dev-team | DSv4 Pro only, max effort | 28/40 | $1.214796 | Best cheap-stack arm on the fresh mixed slice. |
| 2026-06-16 | Fresh mixed 40 | `dsv4-pro-main-mimo-portfolio-tournament` | ai-dev-team | DSv4 primary, MiMo candidate, DSv4 judge, live portfolio | 27/40 | $3.794085 | Did not repeat earlier portfolio edge; no portfolio-only solves. |
| 2026-06-16 | Fresh mixed 40 | `codex-gpt-5.5-xhigh` | Codex CLI | GPT-5.5, xhigh reasoning | 33/40 | API-equivalent $50.098399; upper-bound $55.057909; subscription-backed | Frontier comparison on same 40. |
| 2026-06-17 | Fresh mixed 40 | `glm-5.2-only-v3` | ai-dev-team | GLM-5.2 via OpenRouter, xhigh effort | 24/40 | $5.374871 | GLM-only not viable as cheap primary on this slice. |
| 2026-07-05 | Fresh mixed 40 | `dsv4-mimo-portfolio-qwen-review` | ai-dev-team | DSv4 primary/judge, MiMo candidate, Qwen3.7 Plus reviewer + repair loop (first review-enabled arm) | 26/40 | $3.64 reconciled | Strict subset of DSv4-only; rescued seaborn-3190 vs review-less portfolio; qwen calls recorded $0 (metadata gap), cost token-reconciled. |

## Fresh Mixed-40 Discordants

| Group | Instances |
| --- | --- |
| Portfolio-only over DSv4-only | none |
| DSv4-only over portfolio | `mwaskom__seaborn-3190` |
| Codex/GPT-5.5 over DSv4-only | `django__django-14155`, `django__django-14534`, `django__django-15819`, `matplotlib__matplotlib-23987`, `pallets__flask-5063`, `scikit-learn__scikit-learn-25747`, `sphinx-doc__sphinx-7686` |
| DSv4-only over Codex/GPT-5.5 | `sphinx-doc__sphinx-8506`, `sympy__sympy-14817` |
| GLM-only over DSv4-only | `pallets__flask-5063`, `scikit-learn__scikit-learn-25747` |
| DSv4-only over GLM-only | `matplotlib__matplotlib-25079`, `mwaskom__seaborn-3190`, `pylint-dev__pylint-7080`, `sphinx-doc__sphinx-8506`, `sympy__sympy-14817`, `sympy__sympy-19487` |
| GLM-only over Codex/GPT-5.5 | none |
| No measured arm resolved | `psf__requests-2317`, `pylint-dev__pylint-7228`, `scikit-learn__scikit-learn-10508`, `scikit-learn__scikit-learn-10949`, `sphinx-doc__sphinx-8282` |

## Anonymized Two-Service Delivery Bakeoff

The application, repository host, and internal change identifiers are omitted.
The model setups, outcomes, and costs are retained because they are material to
the comparison.

| Arm | Setup | Pipeline status | Generation cost | Notes |
| --- | --- | --- | ---: | --- |
| codex | Codex contestant | external | unknown | Cost not measured in ai-dev-team artifacts. |
| claude | Claude contestant | external | unknown | Cost not measured in ai-dev-team artifacts. |
| ai-dev-team | DSv4 Pro + MiMo Pro portfolio | failed review after 2 iterations | $0.390457 | Original ai-dev-team bakeoff arm. |
| ai-dev-team-glm-only | GLM-5.2 only | completed, runner verification skipped | estimated $2.562555 | GLM cost estimated from tokens; run predated GLM cost tracking fix. |
| ai-dev-team-glm-ds | GLM-5.2 primary/judge + DSv4 Pro candidate/reviewer | completed, runner verification skipped | estimated $3.112524 | Raw artifact recorded only $0.153225 DeepSeek cost; GLM cost estimated from tokens. |
| ai-dev-team GLM review fix | DSv4 Pro + MiMo Pro portfolio + GLM-5.2 final reviewer | failed review, then manually fixed and delivered | $0.740107 | GLM final reviewer cost portion was $0.344376. |
| ai-dev-team DSv4-only | DSv4 Pro only | failed review, then manually fixed and delivered | $0.222102 | Manual follow-up fixed a standalone web `/api` proxy. |

## Anonymized Bakeoff Cost Breakdown

| Arm | DSv4 cost | MiMo cost | GLM cost | Total cost |
| --- | ---: | ---: | ---: | ---: |
| ai-dev-team | $0.264628 | $0.125829 | $0 | $0.390457 |
| ai-dev-team GLM review fix | $0.290193 | $0.105538 | $0.344376 | $0.740107 |
| ai-dev-team DSv4-only | $0.222102 | $0 | $0 | $0.222102 |
| ai-dev-team-glm-only | $0 | $0 | estimated $2.562555 | estimated $2.562555 |
| ai-dev-team-glm-ds | $0.153225 | $0 | estimated $2.959300 | estimated $3.112524 |
