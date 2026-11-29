# Benchmark challenges

Fixed, synthetic challenges that are run before and after every model revision, so two rosters can be compared on the same question. The procedure is the `rightmind-model-revision` skill in `.claude/skills/`.

- **One challenge per file. The whole file is the challenge**, submitted exactly as it is. No heading, no notes, no trailing commentary: anything in the file is sent to the models.
- **Never edit a challenge.** A changed word makes every earlier run incomparable. Add a new file instead.
- **Synthetic only.** Never copy a real user's challenge here.
- `scripts/model-revision/export-report.py` exports a job only if its challenge matches a file in this folder exactly.

| File | Added | What it exercises |
|---|---|---|
| `bakery-second-site.md` | 2026-11-29 | A small-business go or no-go with numbers: capital, timing, local market facts that need a search, and a risk to the existing business |
