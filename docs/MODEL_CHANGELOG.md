# Model changelog

One entry per model revision, newest first. A model revision is any change to which model a role uses or to its call settings (thinking effort, output budget, web search). The procedure is the `rightmind-model-revision` skill in `.claude/skills/`.

Costs are US dollars from `AdvisorJob.totalCostUsd`. "Benchmark" means the bakery challenge in `benchmarks/bakery-second-site.md` unless another is named. One run is one run: read every measured figure as n = 1.

## Template

```markdown
## YYYY-MM-DD — <revision name> — <live | rolled back YYYY-MM-DD | superseded>

- **Commits:** <feat> / <merge>; revert <hash> if rolled back
- **Image:** <id>, deployed <time>Z. **Rollback tag:** `rightmind_app:rollback-…` → <id>
- **Why:** <one line>. Review: <path to report>

### What changed
| Strategy | Role | Tier | Was | Now |
Settings: <effort, budgets, search, anything in llm.ts>

### Evidence before deploy
- Free checks: <tsc, eslint, tests n/n, check:models result>
- Privacy check: <n/n, cost> or "not run"
- Paid checks: <job id, cost, result> or "not run"

### Measured effect
| Strategy | Tier | Before: cost, time, job | After: cost, time, job |
Failures and retries: <from the [callModel] lines>

### Analysis change
<Did the advice change? How much, against run-to-run noise? The blind judge's verdict. Link to the comparison report.>

### Known issues and follow-ups
```

---

## 2026-11-29 — P2: a panel finishes one seat short — live

- **Commits:** `52599cb` / merge `bff34d5` (one release with O2)
- **Image:** `8a51a11b`, deployed 2026-11-29 15:11Z. **Rollback tag:** `rightmind_app:rollback-20261129-pre-o2p2` → `a864715e`
- **Why:** when one advisor's model failed, the whole job failed, and the user got nothing for what the other advisors had cost. Decided by MAESTRO on the user's authority: panels only. Plan: `/root/agents/rightmind/handoffs/RESEARCH-P-plan.md`

### What changed
No model pin and no effort or budget changes. **Which jobs succeed changes**, and what the judge is given when a seat is missing:

| Strategy | One advisor's model fails | Two fail |
|---|---|---|
| Consensus Board, Round Table | The job finishes if at least three advisors answered. The judge is told which seat is missing and not to infer its view. The report opens with a line added by RightMind naming the seat | The job fails, naming both |
| Deep Dive, Stress Tester | The job fails, as before | |

The lost seat's attempts are in the job's cost. It is stored with `finishReason` "dropped" and logged as `[callModel] <model>: seat dropped (…)`.

### Evidence before deploy
- Free checks: tsc 0, eslint 0, the full test suite (the handoff has the figures): `/root/agents/rightmind/handoffs/RESEARCH-O2-P2-sources-judge-partial.md`
- Privacy check: not needed; no new model
- Paid checks: none before deploy

### Measured effect
The planned check (a Dragon Consensus Board with one seat pinned to a dead model ID, on a smoke container) was **not run**: it would have put the production key in a smoke container. A real failure did the job instead. In O2's premium benchmark run `3a5cdf42` ($0.83, 194 s), `google/gemini-4-hydrogen` in the Operations Manager seat got HTTP 504 from OpenRouter.

| What was expected | What happened in `3a5cdf42` |
|---|---|
| The job finishes | DONE, with 4 of 5 advisors. Before this revision it would have failed |
| The report opens with the fixed line | First line: "> **Note added by RightMind, not written by the advisors:** Operations Manager did not answer, so this report was written without that advisor's view." |
| The judge names the gap and invents nothing | Near its start: "The **Operations Manager** did not submit an analysis, so day-to-day production scheduling, shift design, and delivery execution remain unvalidated…". No view is attributed to the seat; no "unanimous", "all five" or "full panel" |
| Stored and logged as designed | The row has `finishReason` "dropped", 1 attempt, an empty response. Both log lines are present |

Not measured: a Dragon panel with a lost seat, Round Table with a lost seat, and two lost seats on production. The mocked tests cover them.

### Analysis change
Not compared against a full panel: a report written from four advisors is expected to differ from one written from five. What matters is that it says so. A normal run, with every seat answering, is unchanged by this revision; the tests pin the judge's input and the report byte for byte.

One observation, n = 1: the four-advisor report `3a5cdf42` gave the same recommendation as the five-advisor baseline `eb30bcd6`, and the blind judge preferred it in both orders (21–17 twice). That comparison also carries O2's change, so it says nothing about what the missing seat cost.

### Known issues and follow-ups
- A model that is served but fails every time now costs one seat on every panel job without failing any. It shows in the log, in the monthly review's count of `seat dropped` by model, and in `scripts/ops/daily-model-check.sh`, which emails when a model drops 2 or more seats in 24 hours. That script is not scheduled (the owner declined the crontab lines on 2026-11-29), so today nothing reports this unless someone runs it.
- **The seat lost in `3a5cdf42` was lost to one HTTP 504 that was never retried.** `callModel` retried only empty or short replies. Fixed the same day: a 502, 503, 504 or network error is tried once more after 2 to 5 seconds, within the same limit of two attempts per call. Checked with mocked tests only; a real 504 cannot be forced.
- All Angles is not told separately when one of its children ran a seat short; the child's report says so at its top.

---

## 2026-11-29 — O2: the Consensus Board judge is shown the advisors' sources — live

- **Commits:** `52599cb` / merge `bff34d5` (one release with P2)
- **Image:** `8a51a11b`, deployed 2026-11-29 15:11Z. **Rollback tag:** `rightmind_app:rollback-20261129-pre-o2p2` → `a864715e`
- **Why:** no benchmark report on any roster cited a source, and the blind judge scored grounding 2 or 3 of 5 on every report but one. The sources existed: OpenRouter returns them with each searching call. The judge, which does not search, never saw them. Plan: `/root/agents/rightmind/handoffs/RESEARCH-O-plan.md`

### What changed
No model pin and no effort or budget changes. **What the Consensus Board judge is given changes**, on both tiers:

| | Was | Now |
|---|---|---|
| Under each advisor's analysis | nothing | "Pages this advisor read:" and a numbered list of page titles, numbered once across the panel. Titles only; no addresses |
| At the end of the judge's input | nothing | A fixed paragraph: mark a claim with its page number in square brackets, use only listed numbers, write no list of sources yourself |
| The report | the judge's text | the judge's text, then "Pages the advisors read": the pages whose numbers the judge used, with their addresses, built by code |

With no sources (no advisor searched), the judge's input and the report are exactly as before. Deep Dive, Stress Tester, Round Table and All Angles are unchanged.

### Evidence before deploy
- Free checks: tsc 0, eslint 0, the full test suite (the handoff has the figures): `/root/agents/rightmind/handoffs/RESEARCH-O2-P2-sources-judge-partial.md`
- Privacy check: not needed; no new model
- Paid checks: none before deploy

### Measured effect
The whole paid check cost $1.14 against a cap of $2: the two runs $1.04, the blind judge $0.09.

| Strategy | Tier | Before: cost, time, job | After: cost, time, job |
|---|---|---|---|
| Consensus Board | premium | $0.93, 176 s, `eb30bcd6` | $0.83, 194 s, `3a5cdf42` (4 of 5 advisors: one seat was lost, see P2) |
| Consensus Board | Dragon | $0.26, 358 s, `90433170` | $0.22, 264 s, `b49ccfcb` |

| | Premium `3a5cdf42` | Dragon `b49ccfcb` |
|---|---|---|
| Pages the advisors' searches returned | 30 | 37 |
| Pages the report cites | 13 | 11 |
| `[n]` markers in the report | 36 | 17 |
| The list at the end holds exactly the numbers used | yes | yes |
| Every listed address is in an advisor's stored sources | yes | yes |
| Added to the judge's input (estimated from the stored titles) | about 700 tokens | about 960 tokens |

Failures and retries: 0 retries and 0 cut-offs in the 12 `[callModel]` lines; 1 seat dropped (premium, HTTP 504).

The cost and time differences are not an effect of this revision. The premium run had one advisor fewer, and Dragon runs on the same code have ranged from $0.19 to $0.26. The judge's measured input tokens are no cleaner: they follow the length of the advisors' answers (premium 10,308 → 9,344 with one advisor fewer; Dragon 15,602 → 21,282, where earlier runs without this change had already reached 22,129).

### Analysis change
**The advice did not change.** The blind judge (`openai/gpt-6.2-sol`, both orders) found the same recommendation in all four comparisons.

**The reports are better grounded, by the blind judge's score.** Every figure is n = 1.

| Pair | Preferred | Scores of 25 | Grounding of 5 |
|---|---|---|---|
| Premium: `3a5cdf42` against `eb30bcd6` | the new report, clearly, in both orders | 21–17, 21–17 | 4 against 2 |
| Dragon: `b49ccfcb` against `90433170` | the new report, slightly then clearly | 18–16, 18–15 | 3 against 2 |

The premium result was reached with four advisors, not five.

**Whether a number points at a page that bears on the claim depends on the judge model.** RELEASE read ten markers against their page titles:

- Premium (Neon judge): 5 of 5 on topic. The 2027 National Living Wage claim cites a page on the Budget's confirmed rate; the business-rates claims cite GOV.UK's multiplier pages.
- Dragon (GLM judge): 1 on topic, 2 loose, 2 weak. "Run a £5–25k pilot first" cites a footfall report; the personal-guarantee risk cites a page on bakery start-up costs.

So on Dragon, a marker shows that an advisor's search returned the page and little more. The section's own wording already says that.

Verdicts: `bakery-compare/judge-out-o2/verdicts.json`. Exports: `bakery-compare/o2-premium-consensus-board-3a5cdf42.md` and `o2-dragon-consensus-board-b49ccfcb.md`.

### Known issues and follow-ups
- A number means an advisor's search returned that page. It is not a check that the page supports the claim. The section's own wording says so.
- **The Dragon judge cites loosely** (2 weak markers of 5 read). Not enough to stop the release; worth a look at the next monthly review, and a reason to read markers again after any change of Dragon judge.
- The premium comparison is confounded: its run lost a seat. A clean five-advisor premium run with sources has not been measured.
- The other four strategies still produce reports with no sources (O3).
- All Angles will need the children's lists renumbered into one before its Meta-Judge can use them.

---

## 2026-11-29 — H-swaps-3: the quality-first roster — live

- **Commits:** `2cb9580` / `d6b7ee4`
- **Image:** `3d3b6491`, deployed 2026-11-29 10:34Z. **Rollback tag:** `rightmind_app:rollback-20261129-pre-swaps3` → `c377da87`
- **Why:** the user asked for the strongest models on the premium tier, and the swaps-2 roster needed more room than 8,192 tokens. Review: `/root/reports/rightmind-model-review-2.md`

### What changed
Against the roster that was live (the July roster with the H1 stopgap). Premium:

| Strategy | Role | Was | Now |
|---|---|---|---|
| Consensus Board | Risk Analyst | `anthropic/claude-opus-5` | `anthropic/claude-opus-5.5` |
| | Growth Strategist | `openai/gpt-5.6-terra` | `openai/gpt-6.2-sol` |
| | Operations Manager | `google/gemini-3.5-flash-lite` | `google/gemini-4-hydrogen` |
| | Technical Feasibility Assessor | `deepseek/deepseek-r1-0528` | `deepseek/deepseek-v4.1-flash-1017` |
| | Second-Order Effects Analyst | `x-ai/grok-4.3` | unchanged |
| | Judge | `anthropic/claude-opus-5` | `google/gemini-4-neon` |
| Deep Dive | Manager | `openai/gpt-5.6-terra` | `openai/gpt-6.2-astra` |
| | Specialist Worker | `google/gemini-3.5-flash-lite` | `google/gemini-4-neon` |
| | Judge | `openai/gpt-5.6-terra` | `anthropic/claude-opus-5.5` |
| Stress Tester | Proposer, Refiner | `anthropic/claude-opus-5` | `anthropic/claude-fable-5.2` |
| | Devil's Advocate | `x-ai/grok-4.3` | `google/gemini-4-neon` |
| | Judge | `openai/gpt-5.6-terra` | `openai/gpt-6.2-astra` |
| Round Table | Market Strategist | `openai/gpt-5.6-terra` | `openai/gpt-6.2-sol` |
| | Financial Analyst | `anthropic/claude-opus-5` | `anthropic/claude-opus-5.5` |
| | Industry Expert | `google/gemini-3.5-flash-lite` | `google/gemini-4-hydrogen` |
| | Human Factors Analyst | `deepseek/deepseek-r1-0528` | `deepseek/deepseek-v4.1-flash-1017` |
| | Contrarian | `x-ai/grok-4.3` | unchanged |
| | Judge | `anthropic/claude-opus-5` | `google/gemini-4-neon` |
| All Angles | Meta-Judge | `anthropic/claude-opus-5` | `anthropic/claude-fable-5.2` |
| Follow-up | | `openai/gpt-5.6-terra` | `google/gemini-4-neon` |
| Refine | | `google/gemini-3.1-flash-lite` | `google/gemini-3.5-flash-lite` |

Dragon: the H-swaps roster (see that entry), with Hy4 thinking off.

Settings:
- Everything in the H-swaps and H-swaps-2 entries: judges do not search; JSON calls require JSON support; the reply check and its one retry.
- Default `max_tokens` 8,192 → 16,384. Stress Tester proposer and refiner 20,480. Deep Dive workers, judges and the Meta-Judge 32,768. DeepSeek V4.1 Flash at least 24,576. Retry ceiling 65,536.
- Thinking effort: `medium` for Fable 5.2, Opus 5.5, Neon, Astra, Sol, Hydrogen and MiniMax M3.1 Flash; `high` for the first four when they judge; `low` for DeepSeek V4.1 Flash and Grok 4.3; off for Hy4.
- Every reply is logged with its thinking tokens and searches.

### Evidence before deploy
- Free checks: tsc 0, eslint 0, tests 185/185, `check:models` 14 models, 0 dead, 1 warning (Grok 4.3, one provider)
- Privacy check: 10/10, $0.0059 (`handoffs/privacy-out/`). Fable 5.2, Neon, Astra and Hydrogen at high are served with `data_collection: "deny"`; JSON mode works for Fable, Astra and Hydrogen
- Paid checks: none before deploy. Fable 5.2 and Neon had written one word each for us

### Measured effect
Benchmark, before (old roster, run on 2026-11-29 before the deploy) and after:

| Strategy | Tier | Before: cost, time, job | After: cost, time, job |
|---|---|---|---|
| Consensus Board | premium | $1.16, 298 s, `7edd7f21` | $0.93, 176 s, `eb30bcd6` |
| Consensus Board | Dragon | $0.11, 140 s, `6e13a93b` | $0.19, 125 s, `48b0c25d` |
| Deep Dive | Dragon | $0.21, 192 s, `25a6a974` (one of four workers empty) | $0.23, 247 s, `2c501a6c` (all four answered, 28k–46k characters) |

Other runs on this roster, with no "before":

| Strategy | Tier | Cost, time, job |
|---|---|---|
| Deep Dive | premium | $1.14, 316 s, `b30a765a` |
| Round Table | premium | $1.02, 283 s, `eb1ef093` |
| Stress Tester | premium | $2.76, 609 s, `8fdeeca3` |
| All Angles | premium | $6.43, 712 s, `66cb53db` |
| Stress Tester | Dragon | $0.39, 791 s, `5529b822` |
| Round Table | Dragon | $0.32, 244 s, `9007ecf5` |
| Consensus Board with an image | Dragon | $0.15, 136 s, `fd158358` |
| Follow-up | premium, Dragon | $0.03, $0.001 |

- **Failures and retries:** no job failed. One retry in eleven jobs and two follow-ups: Grok 4.3 in the premium All Angles, for a reply of 1,343 characters against the 1,500 floor. No answer was cut off at `max_tokens`. On swaps-2, one Dragon All Angles alone needed seven retries.
- **Seats close to their room, all ending `stop`:** DeepSeek as Stress Tester proposer, round 2, used 24,521 of 24,576 tokens; Kimi in the same job thought for 12,356 of 16,384.
- **The dearest single call:** Fable 5.2 as Stress Tester refiner in All Angles, $0.91. No call passed the $2.50 stop rule.
- **Spend on the re-run:** $13.57 ($7.14 for the ten planned runs, $6.43 for All Angles), plus $1.47 for the baselines and $0.61 for the blind judge. Full detail: `/root/agents/rightmind/handoffs/RELEASE-H-swaps-3.md`.
- The premium figures estimated before the deploy were high: Stress Tester was put at about $4.40 and All Angles at $10–12.

### Analysis change
From `/root/reports/rightmind-bakery-compare.md`: twelve reports on the benchmark, compared by reading, and a blind pairwise judge (GPT-6.2 Sol; every pair in both orders).

**Old roster against this one: the advice is the same, argued slightly better.**
- **Consensus Board, premium and Dragon: no change in the advice.** Conditional yes; test demand for a few thousand pounds first; sign no lease next spring; bake in Leeds; protect Leeds and its cash.
- **Dragon Deep Dive reversed**, from "proceed with a shop next spring" to "do not". The old run was written with its financial worker missing (164 characters), so this is mostly a failure repaired, not a model preference. The swaps-2 run, with all four workers, also said no.
- **Against noise:** between rosters, about half the comparable numbers moved by more than 20% (2 of 3 premium Consensus Board, 2 of 4 Dragon Consensus Board, 4 of 5 Deep Dive). Two runs of the same models moved 2 of 3. Only Deep Dive is outside the noise.
- **New in the premium report:** it questions whether Harrogate is the right town, citing a chain competitor's opening and a local closure (unverified), and suggests pricing a Leeds suburb as a fallback. It drops the old report's VAT point.
- **Blind judge:** this roster over the old one, slightly, on premium Consensus Board (19–18, 20–19 of 25) and Dragon Consensus Board (17–16, 17–15); clearly on Dragon Deep Dive (18–15, 19–14). Two runs of the same models also produced a slight win, so slight wins are noise. Against swaps-2: no reliable difference on premium Consensus Board, and slight losses on the two Dragon strategies.
- **Premium All Angles against premium Consensus Board, both on this roster:** the same recommendation, with All Angles clearly better argued (22–17 in both orders). One material difference: if the trial passes, All Angles says take a 6–12 month licence and decide on a lease after six months' trading; Consensus Board says sign a lease. There is no old-roster All Angles to compare with.
- **What this does not show:** which roster is better in general. One challenge, one run per setup.

### Known issues and follow-ups
- Consensus Board and Round Table judges (Neon) share a lab with one panellist (Hydrogen). No judge is a panellist's own model any more.
- Hydrogen and Sol panel seats run at `medium`. `high` scores better on public benchmarks and needs about 30,000 tokens of room on a seat that searches; decide from the log lines.
- No prompt tells the models today's date. All five premium benchmark reports had the right year; four of seven Dragon reports did not, on old and new rosters alike. The Dragon Deep Dive on this roster plans a pilot for April 2026.
- No benchmark report on any roster cites a source. The blind judge scored grounding 2 or 3 of 5 on every report but All Angles (4).
- Two reports on this roster set a pass mark for the trial below their own break-even figure.
- The strategy page's cost and time estimates predate this roster.

---

## 2026-11-28 — H-swaps-2: swaps re-applied with a reply check — rolled back 2026-11-29

- **Commits:** `1cb47be` / `6f0a27d`; reverted in `0c757c4`
- **Image:** `560cfd30`, deployed 2026-11-28 23:52Z, rolled back 2026-11-29 09:20Z. Kept as `rightmind_app:swaps2-20261129`. **Rollback tag:** `rightmind_app:rollback-20261128-pre-swaps2` → `55d73b0f`
- **Why:** the H-swaps roster again, with the empty-worker failure fixed. Review: `/root/reports/rightmind-model-review.md`; cause measured in `docs/KNOWLEDGE_BASE.md` §19

### What changed
The H-swaps roster (next entry), plus:

| Setting | Was | Now |
|---|---|---|
| A reply that is empty, ends on a tool call, or is under 1,500 characters | stored as the answer | retried once, then the job fails naming the model |
| Retry after running out of room | none | double `max_tokens` (to 32,768) and the model's least thinking |
| `tencent/hy4` thinking | high | off |
| Deep Dive workers `max_tokens` | 8,192 | 16,384 |

### Evidence before deploy
- Free checks: tsc 0, eslint 0, tests 140/140, `check:models` 0 dead, 1 warning (Grok 4.3, one provider)
- Privacy check: not run
- Paid checks: seven direct calls reproducing the Hy4 failure, $0.69 (`handoffs/repro-out/`)

### Measured effect
| Strategy | Tier | Before (old roster, 2026-11-29) | After |
|---|---|---|---|
| Consensus Board | premium | $1.16, 298 s, `7edd7f21` | $1.00, 182 s, `39cb28a0` |
| Consensus Board | Dragon | $0.11, 140 s, `6e13a93b` | $0.22, 190 s, `736eb000` |
| Deep Dive | Dragon | $0.21, 192 s, `25a6a974` (one of four workers empty) | $0.27, 214 s, `94c2671e` (all four answered, 17k–34k characters) |
| All Angles | Dragon | not run | $1.61, 589 s, `4d35332b` |

Failures and retries: no job failed. In the Dragon All Angles, DeepSeek V4.1 Flash needed the retry three times in one Stress Tester and Kimi K2.6 twice in one Round Table. Answers from Opus 5.5, DeepSeek and MiniMax were cut off at 8,192 tokens. Every retry succeeded. **Rolled back under the stop rule** (a model retried twice in one job).

### Analysis change
Against the old roster on the benchmark (`/root/reports/rightmind-bakery-compare.md`):
- Consensus Board, premium and Dragon: the advice did not change. Numbers and action lists moved no more than they do between two runs of the same models.
- Deep Dive: the advice reversed, from "open a shop next spring" to "no full shop; pilot a kiosk". The old run was written with its financial worker missing, so most of the reversal is that failure, not the models.
- Blind judge (GPT-6.2 Sol, both orders): swaps-2 over the old roster, slightly, on premium Consensus Board (19–17, 18–16 of 25) and Dragon Consensus Board (18–16, 17–15); clearly on Dragon Deep Dive (18–15, 19–15). Two runs of the same models also produced a slight win, so only the Deep Dive result is more than noise.

### Known issues and follow-ups
- The roster needs more room than 8,192 tokens: fixed in H-swaps-3.
- Premium Stress Tester, Round Table, Deep Dive and All Angles were never run on this roster.

---

## 2026-11-28 — H-swaps: the model review's recommendations — rolled back after 9 minutes

- **Commits:** `40d516c` / `612f3f2`; reverted in `551cc66`
- **Image:** `0cb4c4f3`, deployed 2026-11-28 22:03Z, rolled back 22:12Z. Kept as `rightmind_app:swaps-20261128`. **Rollback tag:** `rightmind_app:rollback-20261128-pre-swaps` → `55d73b0f`
- **Why:** most premium pins had a better successor and four Dragon models were down to one to three providers. Review: `/root/reports/rightmind-model-review.md`

### What changed
| Tier | Was | Now | Roles |
|---|---|---|---|
| premium | `anthropic/claude-opus-5` | `anthropic/claude-opus-5.5` | Risk Analyst, Proposer, Refiner, Financial Analyst, Consensus Board and Round Table judges, Meta-Judge |
| premium | `openai/gpt-5.6-terra` | `openai/gpt-6.2-sol` | Growth Strategist, Market Strategist, Deep Dive manager, Deep Dive and Stress Tester judges |
| premium | `google/gemini-3.5-flash-lite` | `google/gemini-4-hydrogen` | Operations Manager, Specialist Worker, Industry Expert |
| premium | `deepseek/deepseek-r1-0528` | `deepseek/deepseek-v4.1-flash-1017` | Technical Feasibility Assessor, Human Factors Analyst |
| premium | `x-ai/grok-4.3` | `google/gemini-4-neon` | Stress Tester Devil's Advocate only |
| premium | `google/gemini-3.1-flash-lite` | `google/gemini-3.5-flash-lite` | Refine |
| premium | `openai/gpt-5.6-terra` | `google/gemini-4-hydrogen` | Follow-up |
| Dragon | `deepseek/deepseek-r1-0528` | `deepseek/deepseek-v4.1-flash-1017` | Risk Analyst, Proposer, Refiner, Financial Analyst; follow-up on Dragon jobs |
| Dragon | `minimax/minimax-m3` | `minimax/minimax-m3.1-flash` | Growth Strategist, Market Strategist, Deep Dive manager |
| Dragon | `tencent/hy3` | `tencent/hy4` | Operations Manager, Specialist Worker, Industry Expert |
| Dragon | `bytedance-seed/seed-2.0-mini` | `xiaomi/mimo-v2.6-pro` | Technical Feasibility Assessor, Human Factors Analyst |
| Dragon | `moonshotai/kimi-k2.5` | `moonshotai/kimi-k2.6` | Second-Order Effects Analyst, Devil's Advocate, Contrarian |

Settings: judges stopped searching the web; JSON calls require a provider with JSON support and send no temperature; thinking effort is set per model (`MODEL_EFFORT`), at each model's own default; follow-ups use a Dragon model on Dragon jobs.

### Evidence before deploy
- Free checks: tests 130/130, eslint 0, `check:models` 0 dead, 1 warning
- Privacy check: not run
- Paid checks: none before deploy. No model had been run on a RightMind prompt

### Measured effect
| Run | Result |
|---|---|
| Smart Refine | passed, cents |
| Dragon Consensus Board `16ea0e61` | $0.32, 145 s. All five answered; two answers were short (2,914 and 4,049 characters) |
| Dragon Deep Dive `e4ab1735` | $0.53, 211 s. **All five Hy4 workers returned 85 to 319 characters. The job ended `DONE`** |

Total paid: $0.85. Premium was not run.

### Analysis change
Not compared at the time. `16ea0e61` was later used as the second run of the swaps-2 Dragon models, to measure run-to-run noise.

### Known issues and follow-ups
- A thinking model can spend all of `max_tokens` thinking, and the old `callModel` stored whatever text it had as the answer. Fixed in H-swaps-2.
- This revision changed 33 pins and four call settings at once, with no baseline. The skill's steps 2, 4 and 6 exist because of it.

---

## 2026-11-28 — H1: stopgap for a dead model — superseded

- **Commits:** `d14a051` / `881261a`
- **Image:** `55d73b0f`, deployed 2026-11-28 10:05Z. **Rollback tag:** `rightmind_app:rollback-20261128-pre-r1` → `00e04fdf`
- **Why:** `deepseek/deepseek-r1` lost its last OpenRouter provider on 2026-11-18. Premium Consensus Board, Round Table and All Angles would have failed with no file attached. Found by the model review, ten days later: `/root/agents/rightmind/handoffs/RESEARCH-H-urgent-deepseek-r1.md`

### What changed
| Strategy | Role | Tier | Was | Now |
|---|---|---|---|---|
| Consensus Board | Technical Feasibility Assessor | premium | `deepseek/deepseek-r1` | `deepseek/deepseek-r1-0528` |
| Round Table | Human Factors Analyst | premium | `deepseek/deepseek-r1` | `deepseek/deepseek-r1-0528` |

Settings: the swap applied when a file is attached became tier-aware, so a Dragon job stays on Dragon-priced models.

### Evidence before deploy
- Free checks: tests 88/88, eslint 0. OpenRouter listed 0 endpoints for the old ID and 3 for the new
- Privacy check: not run
- Paid checks: skipped; not approved at the time

### Measured effect
First measured on 2026-11-29, as the "old roster" baseline: premium Consensus Board $1.16, 298 s (`7edd7f21`); Dragon Consensus Board $0.11, 140 s (`6e13a93b`); Dragon Deep Dive $0.21, 192 s (`25a6a974`).

Failures: in `25a6a974` one Hy3 worker returned 164 characters from 8,636 output tokens, and the job ended `DONE`. Hy3 was not changed by this revision; the failure had been possible since July.

### Analysis change
None expected: one model, in one seat of two strategies. Not compared.

### Known issues and follow-ups
- No user job failed: production had no job in the 21 days before the fix.
- `scripts/check-models.mjs` was added the same day (`289f2af`) so the next removal is caught by a free check.

---

## 2026-07-30 — The July roster and the Dragon tier — superseded

- **Commits:** `1d372d5` (roster and Grok as a fifth provider), `78ffc13` (Dragon tier), docs `2407e48`, `ce91b4a`
- **Image and rollback tag:** not recorded
- **Why:** a refresh of every pin, a fifth lab on the panels, and a cheaper open-weight roster. Recorded in `docs/KNOWLEDGE_BASE.md` §14–15

### What changed
Premium after the change:

| Model | Roles |
|---|---|
| `anthropic/claude-opus-5` | Risk Analyst, Proposer, Refiner, Financial Analyst, Consensus Board and Round Table judges, Meta-Judge |
| `openai/gpt-5.6-terra` | Growth Strategist, Market Strategist, Deep Dive manager, Deep Dive and Stress Tester judges, follow-up |
| `google/gemini-3.5-flash-lite` | Operations Manager, Specialist Worker, Industry Expert |
| `deepseek/deepseek-r1` | Technical Feasibility Assessor, Human Factors Analyst |
| `x-ai/grok-4.3` | Second-Order Effects Analyst, Devil's Advocate, Contrarian |
| `google/gemini-3.1-flash-lite` | Refine |

Dragon, new: `deepseek/deepseek-r1-0528`, `minimax/minimax-m3`, `tencent/hy3`, `bytedance-seed/seed-2.0-mini`, `moonshotai/kimi-k2.5`, with `z-ai/glm-5.2` as every judge.

Settings: default `max_tokens` 4,096 → 8,192, because Opus 5 thinks by default.

### Evidence before deploy
Not recorded in the form used here.

### Measured effect
One Consensus Board on each tier, same challenge (not the benchmark): premium $0.90, 503 s, 112,615 tokens; Dragon $0.06. The two Opus 5 calls were 95% of the premium bill.

### Analysis change
"Report quality has not been formally compared" (`KNOWLEDGE_BASE.md` §15).

### Known issues and follow-ups
- No check that pinned IDs stayed served. `deepseek/deepseek-r1` died on 2026-11-18.
- Judges searched the web: the premium judge read 57,580 input tokens for about 17,100 of panel text.
