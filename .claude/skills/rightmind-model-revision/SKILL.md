---
name: rightmind-model-revision
description: The procedure for changing which model a RightMind role uses, or its call settings (thinking effort, output budget, web search). Use it for any model swap, for the monthly model review, and when a pinned model dies. It covers the review, the privacy check, the baseline and re-run of the benchmark set, the comparison against run-to-run noise, the blind judge, and the entry in docs/MODEL_CHANGELOG.md.
---

# RightMind model revision

A **model revision** is any change to a pin in `src/strategies/*.md`, to the follow-up or refine models, or to `MODEL_EFFORT`, the `*_MAX_TOKENS` budgets or `webSearch` in `src/lib/llm.ts` and the orchestrators.

Every revision ends with an entry in `docs/MODEL_CHANGELOG.md`. A revision without one is not finished.

Who does what is in `AGENTS.md`: RESEARCH writes and measures, RELEASE runs anything paid or on production, MAESTRO approves. This skill does not change those rules.

## Rules that apply to every step

- **Paid runs need `APPROVED PAID <what> (~$cost)` from MAESTRO or the user, sent directly.** Report the actual cost afterwards.
- **Paid scripts are capped in code.** Each one stops before a call that could pass its cap, and prints its total.
- **One container at a time on the host**, with `--memory=1500m` and `-v rightmind-npm-cache:/root/.npm`. In a capped container use `NODE_OPTIONS=--max-old-space-size=900 npm ci --no-audit --no-fund --prefer-offline --foreground-scripts`.
- **Only benchmark jobs are ever exported.** A benchmark job is one whose challenge is a file in `benchmarks/`, submitted for this purpose. Never export, read or quote any other job.
- **Never read `.env.prod` or print a key.** Scripts take `OPENROUTER_API_KEY` from the environment.
- **Say what was observed and what was not.** "Tests pass" is not "a real job answered".

## The steps

### 1. Review (free)

1. Inventory every pin: `npm run check:models`. It reads the strategy files, the routes and the file swaps, and checks each ID against OpenRouter's `/endpoints`. Exit 1 means a pinned model is dead: go to "A dead model" below.
2. For each role, compare the pin with current candidates on: providers, JSON support, price, speed, and public benchmarks. Use at least one capability index, one human-preference ranking and one faithfulness measure. Record the date each was read.
3. Check the judge seats first. A judge should not be the same model as a panellist, and ideally not the same lab.
4. Write the review to `/root/reports/`. Label every claim measured, inferred, or needs-a-paid-run. Give the cost per job at list prices on the last measured token counts.

Recommend only what you would deploy. List what you rejected and why.

### 2. Privacy and JSON check (cents)

Every app call sends `provider: { data_collection: "deny" }`. A model whose providers all fail that filter cannot be used, and nothing free reveals it.

```sh
node scripts/model-revision/privacy-check.mjs --dry-run SPEC ...
OPENROUTER_API_KEY=... node scripts/model-revision/privacy-check.mjs <out-dir> SPEC ...
# SPEC is <model-id>[@effort][:json][:budget], for example:
#   anthropic/claude-fable-5.2@medium:json google/gemini-4-neon@high
```

- List every model that is new to the roster, and every model whose effort is changing, with `@effort` set to what `MODEL_EFFORT` will send.
- Add `:json` for seats that call in JSON mode (Deep Dive manager, Round Table rounds 2–3, Meta-Judge, Refine).
- Add `:budget` only to learn whether a model accepts a fixed thinking budget (`reasoning.max_tokens`).
- RELEASE runs it inside the app container, where the key already is.
- Pass: HTTP 200, `finish_reason: "stop"`, a non-empty reply, valid JSON where asked. A 404 about the data policy means the model is unusable; choose another.
- Check the cost of each call against the list price. Twice the price means it was routed to a fast endpoint.

### 3. Build

- Change pins in the strategy files only. Do not change prompt text in the same revision: the comparison in step 6 would not be able to tell the two apart.
- **Every pinned model needs a `MODEL_EFFORT` entry.** A test fails without one.
- **Size the output budget from measured tokens, not from a guess.** `max_tokens` covers thinking and the answer, and applies to each step of a search. OpenRouter gives thinking a share of it by effort (high about 80%, medium 50%, low 20%), so more room also allows more thinking.
  - Take the largest answer measured in that kind of seat, add half, and divide by the share left for the answer.
  - For a model never run here, start at `medium` effort and the seat's existing budget, and read step 5's log lines before raising either.
  - Per-call numbers come from `python3 -I scripts/model-revision/call-tokens.py <backup.db> <job-id> ...`, run by RELEASE on a backup. It prints numbers only. Thinking tokens are in the `[callModel]` log lines, not the database.
- **Keep the reply check on.** `callModel` retries a reply that is empty, ends on a tool call, or is under `minChars`, and throws on a second failure. Never ship a revision that weakens it.
- Add or update the request-shape tests for anything you changed (effort sent, `max_tokens` sent, `deep` on judges).
- Run the free checks in one container: `npm ci`, `prisma generate`, `tsc --noEmit`, `eslint . --max-warnings 0`, `vitest run`, `npm run check:models`.
- Hand off in the usual format. Include the re-run order and the stop rules from step 5.

### 4. Baseline first

**Before the deploy**, RELEASE runs the benchmark set (below) on the roster that is live, takes a database backup (`AGENTS.md`, "Production DB backup"), and exports each report from the backup:

```sh
python3 -I scripts/model-revision/export-report.py --db <backup.db> --benchmarks benchmarks \
    --out /root/agents/rightmind/handoffs/<benchmark>-compare --setup <name> --note "<image, deploy time>" <job-id> ...
```

`<name>` is a short word for the roster, the same for all its jobs (`old`, `swaps3`). The script refuses a job whose challenge is not a benchmark file, and warns when a role's response is under 1,500 characters. An All Angles report, which is stored as JSON, is laid out as the app shows it.

If you change the script, run its tests: `python3 scripts/model-revision/test_export_report.py`, and `npm test` for the check that its layout still matches the app's. Do not skip this because "we have old runs": models and prices drift, and a baseline from another month is a different roster.

If the previous revision's after-runs are less than a week old and nothing has been deployed since, they are the baseline.

### 5. Deploy, then re-run the benchmark set

RELEASE deploys by `AGENTS.md`, then runs the same set, cheapest first, and sends the `[callModel]` log lines for every run:

```sh
docker logs rightmind_app_1 2>&1 | grep '\[callModel\]'
```

**Stop and report at the first of:**
- a job ends `FAILED`;
- one model needs the retry twice in one job;
- one premium call costs more than $2.50, or a job costs more than twice its estimate;
- a first attempt ends `finish_reason "length"` with thinking tokens close to the whole of `max_tokens`. That seat needs less effort, not more room.

A long answer logged as `cut off at max_tokens` is not a stop. Note the seat.

Roll back by `AGENTS.md` if a stop rule fires and the fix is not a one-line setting. A rolled-back revision still gets its changelog entry.

### 6. Compare

Exports are in `/root/agents/rightmind/handoffs/<benchmark>-compare/` as `<setup>-<tier>-<strategy>-<jobid8>.md`. Copy the benchmark file there as `challenge.md`; the judge script will not run without it.

1. **Substance, by reading.** For each report write down: the bottom line and its conditions; the key numbers; the top five risks; the top five actions; the stated assumptions. Then tabulate same, changed, new and dropped between the two setups.
2. **Scale.** Per pair: did the recommendation change; what share of comparable numbers moved by more than 20%; how many of the top five risks and actions are shared.
3. **Noise.** Do the same for the two same-roster runs in the set. **A difference between rosters that is no larger than the difference between two runs of one roster is not a finding.**
4. **Errors you can see without outside checking:** wrong dates, contradictions inside a report, facts the challenge never gave, a section written from a missing input. Check the per-role table of each export for a response of a few hundred characters.
5. **Quality, by blind judge:**

   ```sh
   node scripts/model-revision/blind-judge.mjs <dir> --stats      # free: length and figure counts
   node scripts/model-revision/blind-judge.mjs <dir> --dry-run    # free: the pairs and request sizes
   OPENROUTER_API_KEY=... node scripts/model-revision/blind-judge.mjs <dir>
   ```

   - The judge model must come from a lab that wrote none of the reports being compared. A report is written by its strategy's judge. Set the judge with `JUDGE_MODEL` (default `openai/gpt-6.2-sol`); say in the write-up which and why.
   - If two setups ran the same models, pass `--same-models a,b` so their pair is the noise measure.
   - Only the text under `## Final report` is sent. Model names are scrubbed.
   - Each pair is judged in both orders. A report wins only if it wins both.
   - Cap $2.
6. Write the comparison to `/root/reports/`. Start with a five-line answer. Say plainly what one run per setup cannot show.

### 7. Log

Add an entry at the top of `docs/MODEL_CHANGELOG.md`, using the template in that file. Fill every heading; write "not run" or "not measured" where that is the truth. RELEASE commits it with the revision or in the next docs commit.

### 8. Report

Send MAESTRO a short verdict: what changed, whether the advice changed, cost and time against the previous revision, failures and retries, and what is still unproven.

## The benchmark set

Challenges live in `benchmarks/`. Each file holds the exact challenge text and nothing else is ever submitted from it. Synthetic only: never a real user's challenge.

| File | Run | Tier | About | Why |
|---|---|---|---|---|
| `benchmarks/bakery-second-site.md` | Consensus Board | premium | $1 | The most-used strategy on the roster users pay most for |
| | Consensus Board, **twice** | Dragon | $0.2 each | The second run is the noise measure |
| | Deep Dive | Dragon | $0.3 | The strategy most sensitive to one failed worker |

That is four runs and about $1.70 per side, $3.40 for a revision, plus the judge at up to $2.

**Add a run for any strategy whose pins changed and that the set does not cover**, on the tier that changed: Stress Tester (premium about $3–7), Round Table (about $2), All Angles (premium about $10–12). Name them in the handoff with their cost.

No file, no "include reasoning" tick. The same account for both sides.

## A dead model

When `npm run check:models` exits 1, or a job fails naming a model that is gone:

1. Pin the nearest live model from the same lab, with the same call settings. Add its `MODEL_EFFORT` entry.
2. Free checks, privacy check, deploy. This may ship before the benchmark runs.
3. **Straight after**, run the benchmark set and write the changelog entry, marked "stopgap".
4. The proper replacement is the next full revision.

## What went wrong before, so it is not repeated

| Date | What happened | The rule it produced |
|---|---|---|
| 2026-11-18 | `deepseek/deepseek-r1` lost its last provider. Nothing noticed for ten days | `npm run check:models` before every release and in the monthly review |
| 2026-11-28 | New Hy4 workers spent their whole budget thinking and returned one sentence. The job said `DONE` | The reply check; budgets sized from measured tokens |
| 2026-11-29 | DeepSeek and Kimi needed the retry on most calls at 8,192 tokens | The stop rule on repeated retries; effort below the model's default where the answer needs the room |
| 2026-11-29 | The first comparison had no baseline on the old roster until it was run by hand, hours before the deploy | Step 4: baseline first |
| 2026-11-29 | Export files opened with the setup name and the model table, which would have told the judge which report was which | The judge is sent only the text under `## Final report` |
| 2026-11-29 | An old-roster worker returned 164 characters and the report was written without it | Step 6.4: check every export's per-role table |
