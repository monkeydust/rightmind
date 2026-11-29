# Monthly model review

A scheduled pass over the roster. It is free unless it recommends a change; a change then follows `SKILL.md` in this folder, step by step.

**Not scheduled yet.** The user has parked the schedule and where alerts go (BOARD task I). MAESTRO starts a run by assigning it to RESEARCH. When a schedule exists, it only replaces that assignment; nothing below changes.

## What the two cadences are

| Check | How often | Cost | What it catches |
|---|---|---|---|
| `npm run check:models` | Before every release, and weekly once scheduled | Free | A pinned model that has lost its providers, or has only one left |
| This review | Monthly | Free; a change costs what `SKILL.md` says | Better successors, price changes, a roster drifting out of date |

The weekly check exists because a model can vanish between reviews: `deepseek/deepseek-r1` was gone for ten days before anyone looked.

## The monthly run (RESEARCH)

1. **ID check.** `npm run check:models` in a container. Record the line for every model.
   - Exit 1 (a dead model): stop the review, tell MAESTRO, and follow "A dead model" in `SKILL.md`.
   - Exit 2 (warnings): carry on and list them.
2. **What changed since the last entry in `docs/MODEL_CHANGELOG.md`.** For each lab on the roster and each lab considered last time, read the release notes and OpenRouter's model list for: new models, price changes, shutdown dates, changed defaults (thinking effort especially).
3. **Re-run the review** (step 1 of `SKILL.md`) for every role. Reuse last month's report as the starting point and re-read every figure you repeat: benchmark tables change, and a number without this month's date is not evidence.
4. **Read production's health for free.** Ask RELEASE for:
   - the `[callModel]` lines since the last review that contain `Retrying once`, `cut off at max_tokens` or `seat dropped`, counted by model. **A model that drops seats is failing in production while jobs still finish**, so count it as carefully as a failure;
   - the count of stored responses under 1,500 characters with more than 2,000 completion tokens, by model (numbers only).
   A seat that retries or is cut short often is a reason for a settings revision even when no model changes.
5. **Decide.** One of:
   - **No change.** Say why in one paragraph.
   - **Settings only** (effort, budget, search). Still a model revision: follow `SKILL.md` from step 3.
   - **Model change.** Follow `SKILL.md` from step 2.

   Recommend a change only when the evidence would survive the question "is this larger than run-to-run noise, and what does it cost?". A newer version number is not a reason.
6. **Write the monthly report** to `/root/reports/rightmind-model-review-YYYY-MM.md`:
   - a short answer first: change or no change, and the cost effect;
   - the ID check result;
   - what moved in the market, with dates and sources;
   - production health (step 4);
   - **changelog summary:** every `docs/MODEL_CHANGELOG.md` entry since the last monthly report, one line each: date, name, live or rolled back, what it did to cost and to the benchmark advice;
   - the recommendation, the paid checks it needs and their cost;
   - what was not checked.
7. **Report to MAESTRO**, who takes any paid run or roster change to the user as needed.

## What the review must not do

- **Spend money.** The review itself makes no paid call. Paid steps belong to a revision, each with its own approval.
- **Change the roster.** It recommends. A change is a separate task that follows `SKILL.md`.
- **Read production data.** It works from public sources, the repo, and numbers RELEASE provides.

## When the schedule is unparked

Whoever sets it up needs three decisions from the user, which this procedure leaves open:
1. Where an alert goes when the weekly ID check finds a dead model.
2. Whether the monthly run starts automatically or MAESTRO starts it.
3. A monthly budget for benchmark runs, so a revision recommended by the review does not wait on a separate approval each time.
