# RightMind — Knowledge Base

> Technical reference for the RightMind multi-agent advisory platform.
> Derived from a full source scan on 2026-07-30. Complements `docs/AGENT_LEARNED.md`
> (conventions & lessons) and `README.md` (product pitch & setup).

---

## 1. What the application does

**One-line:** RightMind takes a user's problem, runs it through a panel of AI agents on *different* models from *different* providers in a structured workflow, and returns a synthesised report where the disagreement has already happened.

The premise is that a single LLM gives you a single, unchallenged perspective. RightMind forces structured adversarial and collaborative processes — parallel analysis, hierarchical decomposition, adversarial debate, multi-round negotiation — before anything reaches the user. Model heterogeneity (Anthropic / OpenAI / Google / DeepSeek / xAI) is deliberate: different training data and architectures produce genuinely independent reasoning, which is what surfaces blind spots.

### The four-stage user pipeline

| Stage | What happens |
|---|---|
| **1. Refine** | A lightweight model (`google/gemini-3.5-flash-lite`) asks 4–6 clarifying questions, then synthesises a sharpened challenge, classifies the problem type, and auto-selects the best strategy ("Smart Refine"). |
| **2. Analyse** | The challenge goes to a panel of agents on different models, executing one of five workflow topologies. Every non-JSON agent call has live web search enabled. |
| **3. Synthesise** | A Judge agent reads everything the panel produced and writes the final markdown report — agreements, disagreements, verdict, next steps. |
| **4. Follow up** | Threaded follow-up Q&A on `google/gemini-4-hydrogen` (`deepseek/deepseek-v4.1-flash-1017` for a Dragon job), replaying the full conversation history (challenge → report → every prior turn) on each turn. |

---

## 2. Tech stack

| Layer | Choice |
|---|---|
| Framework | Next.js **16.2.4** (App Router, Turbopack), React **19.2.4** |
| Auth | Auth.js v5 (`next-auth ^5.0.0-beta.31`) — magic link only, database sessions |
| Database | SQLite + Prisma **^6.19.3** (client generated to `src/generated/prisma/`, gitignored) |
| LLM gateway | **OpenRouter** (sole gateway — Claude, GPT, Gemini, DeepSeek, Grok) |
| Graph UI | `@xyflow/react` **^12.11.1** (ReactFlow) |
| PDF | `puppeteer-core` **^25.1.0** + `marked` **^18.0.4**, system Chromium |
| Email | Resend **^6.12.2** (prod only; dev prints magic link to terminal) |
| Markdown | `react-markdown` + `remark-gfm`; strategy configs via `gray-matter` |
| Styling | Vanilla CSS + CSS variables, mostly inline `style` objects |

**Scripts:** `dev`, `build`, `start`, `lint`, `db:backup`. There is **no test script**.

**`next.config.ts`:** `devIndicators: false`, `allowedDevOrigins: ["192.168.178.58"]`, `serverExternalPackages: ["pdf-parse", "resend"]`.

⚠️ **`AGENTS.md` warns: "This is NOT the Next.js you know."** Next 16 has breaking changes vs. training data — notably **Proxy (`src/proxy.ts`) replaces Middleware**. Read `node_modules/next/dist/docs/` before touching routing/auth.

---

## 3. The five strategies

Strategies are **data, not code**: Markdown files with YAML frontmatter in `src/strategies/`, parsed by `src/lib/strategies.ts` via `gray-matter`. Frontmatter defines agents, models, colours, system prompts, judge, cost/latency estimates and arXiv citations. Cached in production, re-read every call in development (`clearStrategyCache()` to invalidate).

| | 🏛️ Consensus Board | 🔬 Deep Dive | ⚔️ Stress Tester | 🤝 Round Table | 🔮 All Angles |
|---|---|---|---|---|---|
| `id` | `consensus-board` | `deep-dive` | `stress-tester` | `round-table` | `all-angles` |
| `workflow` | `parallel_aggregate` | `manager_worker` | `sequential_debate` | `multi_round_consensus` | `all_angles` |
| Topology | 5 parallel → judge | decompose → K workers → review | proposer→critic→refiner ×2 → judge | 5 agents × up to 3 rounds → judge | all four + meta-judge |
| Rounds / tasks | 1 | `maxSubTasks: 5` | `maxRounds: 2` | `maxRounds: 3`, `consensusThreshold: 0.8` | 1 |
| LLM calls | 6 | 2 + K (K≤5) | 7 | ≤16 (early exit) | ~32–36 + 1 |
| Est. latency | ~15–30 s | ~30–60 s | ~45–90 s | ~60–120 s | ~3–5 min |
| Est. cost | £0.50–£2.00 | £1.00–£3.00 | £1.00–£4.00 | £1.50–£5.00 | £5.00–£15.00 |
| Best for | Open-ended strategy | Complex, many-dimensioned | Pressure-testing a plan | Nuanced negotiation | High-stakes decisions |

### Agent rosters (model diversity is the point)

Refreshed 2026-11-28 — see §18 for the rationale. §14 and §15 describe the July rosters.

**Consensus Board** — Risk Analyst `claude-opus-5.5` · Growth Strategist `gpt-6.2-sol` · Operations Manager `gemini-4-hydrogen` · Technical Feasibility Assessor `deepseek-v4.1-flash-1017` · Second-Order Effects Analyst `grok-4.3` → Judge: Chief Executive Synthesiser `claude-opus-5.5`

**Deep Dive** — Manager `gpt-6.2-sol` (phase `plan`) · Specialist Worker `gemini-4-hydrogen` (phase `execute`) → Judge: Manager — Final Review `gpt-6.2-sol`

**Stress Tester** — Proposer `claude-opus-5.5` (`draft`) · Devil's Advocate `gemini-4-neon` (`critique`) · Refiner `claude-opus-5.5` (`refine`) → Judge: Hardened Solution Synthesiser `gpt-6.2-sol`

**Round Table** — Market Strategist `gpt-6.2-sol` · Financial Analyst `claude-opus-5.5` · Industry Expert `gemini-4-hydrogen` · Human Factors Analyst `deepseek-v4.1-flash-1017` · Contrarian `grok-4.3` → Judge: Consensus Aggregator `claude-opus-5.5`

**All Angles** — no own agents; Meta-Judge `claude-opus-5.5`

---

## 4. Orchestration engine

All five orchestrators live in `src/lib/orchestrators/` and share an identical contract:

```ts
async function orchestrateX({
  jobId, strategy, challenge, promptOverrides?, includeReasoning?, file?
}): Promise<void>
```

They are **fire-and-forget** — never awaited by the route, errors swallowed into DB status. Shared private helpers are *duplicated* in each file (not imported): `updateProgress()`, `getPrompt()`, `getModel()`.

### 4.1 Consensus Board — `parallel-aggregate.ts`
Phase `analyse`: one `Promise.all` over 5 agents (temp 0.6). Phase `synthesise`: 1 judge call (temp 0.5, `max_tokens: 16384`) receiving `# Original Challenge` + each agent's output under `## {role}`. No JSON intermediates. Report = raw judge markdown.

### 4.2 Deep Dive — `manager-worker.ts`
1. **`decompose`** — Manager call with `json: true`, temp 0.4, wrapped in a **2-attempt retry** on `parseJSON` failure. Returns `ManagerDecomposition`:
   ```ts
   { challenge_summary, decomposition_rationale, sub_tasks: SubTask[] }
   SubTask = { id, title, description, expertise_needed, expected_output }
   ```
   Requires 3–5 MECE sub-tasks; throws if zero; sliced to `maxSubTasks`.
2. **`execute`** — `Promise.all` over K workers. **Workers deliberately do NOT see the original challenge** — only their own sub-task spec. This is intentional isolation, the inverse of the drift-prevention pattern used elsewhere.
3. **`review`** — judge gets challenge + decomposition summary/rationale + all worker outputs.

Progress steps are rebuilt after decomposition so the UI grows worker nodes dynamically.

### 4.3 Stress Tester — `sequential-debate.ts`
Fully sequential, no parallelism. Per round: Proposer (`draft`) → Devil's Advocate (`critique`) → Refiner (`refine`). Round 2's Proposer revises against the **Refiner's** output, not its own round-1 draft. Judge receives the *entire* debate history (every turn of every round), not just the last.

Capped at 2 rounds by design — debates beyond 2–3 rounds drift (arXiv 2502.19559).

### 4.4 Round Table — `multi-round-consensus.ts`
The most elaborate. Rounds are sequential; within a round all 5 agents run via `Promise.all`.
- Round 1: bare challenge, plain markdown.
- Rounds 2+: `json: true`, returning `RoundTableResponse`:
  ```ts
  { agree_with: string[], disagree_with: string[], revised_answer: string, confidence: number }
  ```
- **Early exit:** after each round >1, if mean confidence ≥ `consensusThreshold` (0.8), remaining steps are marked done and the loop breaks.
- **Confidence-weighted debate rules** are injected into every round-2+ prompt (ConfMAD-style): resist changing position if prior confidence ≥0.8; be more open if <0.6; high-confidence disagreement deserves engagement; agents must state whether they agree for the *same or different reasons* — *"Same-answer-different-reasoning is a flag, not a consensus."*
- **Role anchoring** lives in the system prompts themselves: *"YOUR ROLE IS FIXED. Even if other agents disagree with you… Do not abandon your expertise to agree with others."* (RADAR, arXiv 2604.19005)
- Peer analyses are shown with confidence scores attached, self excluded.
- Parse failures degrade gracefully (`confidence = 0.5`, raw text retained).

### 4.5 All Angles — `all-angles.ts`
Meta-strategy. Phases `launching` → `running` → `meta-synthesis` → `done`.

1. Creates 4 child `AdvisorJob` rows with `parentJobId` set to the parent.
2. All 4 parent steps flip to `running` at once so the UI shows them active.
3. `Promise.all` calling the four child orchestrator functions **directly, in-process**. (The file's header comment says "polls for completion" — it doesn't. The `sleep()` helper at line 60 is dead code.)
4. Per-child try/catch: one failure marks that step failed, doesn't abort the run.
5. **Quorum gate:** needs ≥3 of 4 successful, else throws.
6. **Meta-Judge** — the only call in the codebase using `reasoning.effort: "high"`, and the only judge with `json: true`. Temp 0.4.

**Meta-Judge output schema** (the decision alignment matrix):
```ts
{
  alignment_score: number,           // 0.0–1.0
  alignment_label: "Strong" | "Moderate" | "Weak" | "Divided",
  strategy_verdicts: [{ strategy_id, strategy_name, icon, verdict, one_liner }],
  key_dimensions:   [{ question, positions: { <strategy_id>: { stance, reason } } }],
  convergence_points: string[],
  divergence_points:  string[],
  blind_spots:        string[],
  meta_verdict: "GO" | "MODIFY" | "HOLD" | "NO-GO",
  meta_verdict_rationale: string,
  meta_recommendation: string        // 3–5 paragraph narrative — the main output
}
```
Alignment bands are prescriptive: 4/4 same verdict → 0.85–1.0 Strong; 3/4 → 0.60–0.84 Moderate; 2/2 split → 0.30–0.59 Weak; all different → 0.0–0.29 Divided. Stance vocabulary: `for | against | modify | defer`. The prompt explicitly forbids the word "conditional" and states `meta_verdict` is the judge's own conclusion, *"not a popularity vote"*.

**Report is a JSON envelope** — unique among the five:
```ts
JSON.stringify({ _type: "all-angles", childJobIds, metaSynthesis: {...} })
```

**Cost rollup:** parent totals = Meta-Judge usage + `prisma.advisorJob.aggregate` sum over child jobs.

### 4.6 Cross-cutting orchestrator facts

| | Consensus Board | Deep Dive | Stress Tester | Round Table | All Angles |
|---|---|---|---|---|---|
| Parallelism | 1 × `Promise.all` | 1 × `Promise.all` | none | per round | over 4 children |
| `json: true` | never | manager only | never | rounds ≥2 | meta-judge only |
| Judge temp / max_tokens | 0.5 / 16384 | 0.5 / 16384 | 0.5 / 16384 | 0.5 / 16384 | none (JSON) / 16384 |
| Judge web search | off | off | off | off | off (JSON) |
| Cancel checks | 1 | 2 | per round + 1 | per round + 1 | 2 |
| Report format | markdown | markdown | markdown | markdown | JSON envelope |
| Calls `onJobFailed` | ❌ **no** | ✅ | ❌ **no** | ✅ | ✅ |

**Drift prevention** — the original challenge is re-injected under an explicit `# Original Challenge` header at the top of nearly every downstream prompt. Exceptions: round-1 openers (which *are* the challenge) and Deep Dive workers (deliberate isolation).

**Reasoning** — `callModel()` sends each pinned model a fixed effort from `MODEL_EFFORT` in `llm.ts` (§6). `includeReasoning` no longer changes how hard a model thinks; it decides only whether the trace is returned (`exclude`) and persisted to `AgentResponse.reasoning`.

---

## 5. Data model (`prisma/schema.prisma`)

**Auth.js models:** `User`, `Account`, `Session`, `VerificationToken`.

**`User`** — adds `openRouterKey` (BYOK) and `emailOnComplete`.

**`AdvisorJob`** — the central entity:
`id`, `userId`, `challenge`, `fileName`, `strategyId`, `executionMode`, `status`, `progress` (JSON string), `report`, `error`, **`parentJobId`** (All Angles children), `webhookUrl`, `webhookSecret`, `totalCostUsd`, `totalTokens`, timestamps.

**`AgentResponse`** — one row per LLM call: `agentRole`, `agentModel`, `round`, `phase`, `prompt`, `response`, `reasoning`, token counts, `costUsd`, `durationMs`. This is the transparency/debug backbone. Since 2026-11-29 also: `sources` (JSON array of `{ url, title }`: the pages the call's web search returned; null when it read none), `attempts` (2 when the call was retried, default 1) and `finishReason` (`"length"` means the stored answer was cut short). Rows from before that date have null, 1 and null.

**`JobFollowUp`** — `turnNumber`, `prompt`, `response`, `model`, tokens, cost, duration.

**`ApiKey`** — `keyHash` (unique), `prefix`, `lastUsedAt`, and since 2026-12-06 `scope` (`"full"` or `"read"`, default `"full"`; see §23).

**Job statuses:** `PENDING → RUNNING → DONE | FAILED | CANCELLED`.
⚠️ `CANCELLED` is written by the cancel route but is **not** in the `JobStatus` union in `src/lib/types.ts`, and is not a terminal case in the SSE switch.

**Progress JSON shape:**
```ts
{ currentPhase, currentRound?, totalRounds?,
  steps: [{ agentRole, agentModel, status, startedAt?, completedAt?, error? }] }
```

---

## 6. LLM layer — `src/lib/llm.ts`

**Every model call goes through `callModel()`.** Never fetch OpenRouter directly.

- Endpoint `https://openrouter.ai/api/v1/chat/completions`; headers `HTTP-Referer: https://rightmind.app`, `X-Title: RightMind Advisory Platform`.
- **Privacy:** `provider: { data_collection: "deny" }` on every request.
- Defaults: `temperature 0.7`, `max_tokens 16384` (`DEFAULT_MAX_TOKENS`). Stress Tester proposer and refiner pass 20,480; Deep Dive workers, judges and the Meta-Judge pass 32,768. DeepSeek V4.1 Flash gets at least 24,576 on any call that asks for the default or more (`MODEL_MIN_TOKENS`). Sizing: §20.
- **JSON calls** add `provider.require_parameters: true` and send no `temperature`. OpenRouter then routes only to endpoints that list every parameter in the request, and no Anthropic or OpenAI endpoint lists `temperature`. What a JSON call sends is `JSON_CALL_PARAMS` in `scripts/check-models.mjs`; a test keeps the two in step.
- **Thinking effort** comes from `MODEL_EFFORT`, one entry per pinned model: `normal`, `least` and, for models that sit on a judge seat, `deep`. Normal is `medium` for the premium thinking models and for MiniMax M3.1 Flash, `low` for DeepSeek V4.1 Flash and Grok 4.3, `none` for Hy4 (§19) and `high` for GLM-5.2. Judges and the Meta-Judge pass `deep: true`, which sends `high` to Fable 5.2, Opus 5.5, Neon and Astra. Least is the lowest level the model accepts, used for the retry below. `null` means the model offers no levels (Kimi K2.6, MiMo V2.6 Pro) and no `reasoning` field is sent. A test fails if a pinned model has no entry. Unless `includeReasoning` is set, `exclude: true` goes with it.
- **Every call is told today's date.** `callModel()` appends one line to the end of the system prompt (`todayLine()`): `Today's date is 29 November 2026 (2026-11-29, UTC). Work out "this year", "next spring" and any other relative date from it.` UTC, the day only, so the text changes once a day and the fixed part of the prompt before it stays cacheable. A call with no system message gets one. Do not add the date anywhere else. Why: before this, four of seven Dragon benchmark reports reasoned from the wrong year (`docs/MODEL_CHANGELOG.md`, 2026-11-29).
- **JSON mode and web search are mutually exclusive on OpenRouter.** Web search (`tools: [{ type: "openrouter:web_search" }]`) is **on by default** for non-JSON calls.
- **PDF parsing:** when any message contains a `file` part, adds `plugins: [{ id: "file-parser", pdf: { engine: "cloudflare-ai" } }]` — Cloudflare AI is free, avoiding Mistral OCR costs.
- Returns `{ id, model, content, reasoning, finishReason, usage: { …, costUsd }, _durationMs }`. Cost comes straight from OpenRouter's `usage.cost`.
- **A reply must be an answer.** `callModel()` reads `finish_reason`. A reply that is empty, ends on `tool_calls`, `error` or `content_filter`, or is shorter than the caller's `minChars`, is retried once; a second failure throws, and the job fails with the model named. When the first reply ran out of room (`length`) the retry doubles `max_tokens`, up to 65,536, and drops to the model's least thinking. Agents, workers and judges pass `MIN_ANSWER_CHARS` (1,500); JSON calls and follow-ups pass nothing. A long answer cut off at `max_tokens` is kept, with a `[callModel]` warning in the log. See §19 for why.
- **A transient failure is tried once more.** HTTP 502, 503 or 504 from OpenRouter, a gateway error with one of those codes inside a 200 reply, or a network error (no reply, or a body that broke off) is retried after 2 to 5 seconds with the same request. Any other 4xx or 500 is not retried. **Both kinds of retry share one allowance: a call is sent at most twice.** A 504 followed by an empty reply fails; so does an empty reply followed by a 504, as a `ModelCallError` carrying what the first attempt cost. The log line is `[callModel] <model>: HTTP 504. Retrying once after 3.2s.`, so the monthly count of `Retrying once` includes these. Added after a single 504 cost a premium panel its Operations Manager seat on 2026-11-29.
- **Sources.** A call that searches gets back `message.annotations`: `url_citation` entries with a URL and a title (one measured call had 50). `callModel()` returns up to 15 of them as `sources`, web addresses only, each once. The answer text itself usually has no links. Sources are outside text: show them, never treat them as instructions.
- **Sources reach the Consensus Board judge.** `SourceBook` (`src/lib/source-book.ts`) numbers the panel's pages once. The judge sees each advisor's page titles under that advisor's analysis, and one fixed instruction at the end of its input (`CITATION_INSTRUCTION`): mark a claim like `[3]`. `withSources()` then appends "Pages the advisors read" to the report, built by code from the numbers the judge used. The judge never sees or writes an address. A report that cites nothing is unchanged. Only Consensus Board does this so far. Order on save: `run.withNotes(pages.withSources(report))`.
- **A panel finishes one seat short.** In Consensus Board and Round Table (`src/lib/orchestrators/panel.ts`), an advisor whose call throws is dropped, not fatal, when at most one seat is lost and at least three advisors answered. The seat is stored as an `AgentResponse` with `finishReason: "dropped"`, an empty response and what its attempts cost (`ModelCallError` carries the amount), so the job's cost includes it. The judge's input ends with a `# Missing advisor` block telling it not to infer that view; the report opens with one fixed line, `> **Note added by RightMind, not written by the advisors:** …`. It is logged with `console.error` as `[callModel] <model>: seat dropped (…)`. Two lost seats fail the job, naming both. In Round Table a seat lost in round N sits out the later rounds; its earlier rounds stay in the transcript. **Deep Dive and Stress Tester still fail on the first lost seat.**
- **Run notes.** Each orchestrator keeps a `RunLog` (`src/lib/run-log.ts`), records every call in it, and saves the report through `run.withNotes()`. A clean run's report is unchanged. If any answer was cut short at `max_tokens`, a `## Run notes` section, marked as added by RightMind, is appended and names the advisor. A retry is not mentioned in the report; it shows on the job page with the sources (`AgentInspector`, from `/api/advisor/jobs/[id]/agents`). All Angles adds no note of its own: each child's report carries its notes into the Meta-Judge's input.
- **Every reply is logged**: `[callModel] <model>: N output tokens, thinking N, searches N, max_tokens N, N chars, finish_reason "…"`, and a second line starting `retry:` when there was one. The database stores output tokens but not how many were thinking, so budgets are sized from these lines.

**`parseJSON<T>()` — hardened three-pass recovery:**
1. Strip ```` ```json ```` fences, try parse.
2. Structural repair — fix missing colons (`"key""value"` → `"key": "value"`).
3. Truncation recovery — close unterminated strings, balance open braces/brackets, strip trailing commas. Handles models hitting `max_tokens` mid-object.

**`FILE_MODEL_SWAPS`** — when a file is attached, text-only models are swapped for vision-capable ones:
```ts
{
  premium: {},  // every premium pin reads images
  dragon: { "z-ai/glm-5.2": "minimax/minimax-m3.1-flash" },
}
```
Applied via `resolveModel(model, hasFile, tier)`. ⚠️ `AgentResponse.agentModel` records the **unresolved** configured model, not the swapped one.

**`src/lib/file-content.ts` — `buildUserContent(text, file?)`:**
- no file → plain string
- `image/*` → `[{type:"text"}, {type:"image_url"}]`
- `application/pdf` → extracted locally via `pdf-parse` (module-level cache), appended as `# Attached Document: {name}`
- else → `{ type: "file", file: { filename, file_data } }` content part

---

## 7. API surface

### 7.1 Session API — `/api/advisor/*`
Cookie session via `auth()`, then per-job ownership check (`job.userId !== session.user.id → 403`). camelCase contract.

| Method | Path | Purpose |
|---|---|---|
| POST | `/submit` | Create job + fire orchestrator. 403 if user has no `openRouterKey`. |
| GET | `/jobs` | List top-level jobs (`parentJobId: null`) |
| GET / DELETE | `/jobs/[id]` | Job detail (+ follow-ups) / delete job + children |
| GET | `/jobs/[id]/stream` | **SSE** progress stream |
| GET | `/jobs/[id]/agents` | Agent responses for the graph inspector |
| GET | `/jobs/[id]/reasoning` | Reasoning traces only |
| GET | `/jobs/[id]/transcript` | Full transcript |
| POST | `/jobs/[id]/cancel` | Cancel (propagates parent ↔ children) |
| GET | `/jobs/[id]/pdf` | PDF export |
| POST | `/jobs/[id]/follow-up` | Threaded follow-up |
| POST | `/jobs/[id]/follow-up/refine` | Context-aware follow-up refinement |
| POST | `/refine` | Challenge refinement + strategy classification |
| GET | `/strategies`, `/strategies/[id]` | Strategy cards / detail — ⚠️ **no auth check** |
| GET/POST | `/settings` | BYOK key, email pref, OpenRouter balance |
| GET/POST | `/apikeys`, DELETE `/apikeys/[id]` | Developer API key management |
| POST | `/demo` | Resolve a pre-seeded demo job id |

### 7.2 Public API — `/api/v1/*`
Bearer API key via `authenticateApiRequest()`. **snake_case** contract, returns **202** on submit.

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/jobs` | `{strategy_id, challenge, include_reasoning?, webhook_url?, webhook_secret?, file?}` → 202 `{job_id, status}` |
| GET | `/v1/jobs/[id]` | Poll status; parses `report` to JSON |
| GET | `/v1/strategies` | Bare array `[{id, name, description, best_for}]` |
| POST | `/v1/refine` | Two-step refinement (built for OpenClaw integration) |

**v1-only capability: webhooks.** On completion `sendJobWebhook()` POSTs `{job_id, status, report}` (or `{…, error}`), with header `x-rightmind-signature` = HMAC-SHA256 of the exact body keyed by `webhookSecret`. No retries, no backoff, no timeout — failures are logged only.

No SSE, follow-up, PDF, cancel or delete under `/v1`.

### 7.3 API keys — `src/lib/api-keys.ts` / `api-auth.ts`
- Format: `rm_live_` + 32 random bytes hex = **72 chars**.
- `prefix` stored for display = `plainKey.slice(0, 16)` (schema comment says 8 — the code says 16).
- Hash: **unsalted single-round SHA-256**, unique-indexed, so lookup is a direct `findUnique`.
- Plaintext returned exactly once, from `POST /api/advisor/apikeys`.
- `lastUsedAt` updated fire-and-forget. **No expiry, no rate limiting.** Since 2026-12-06 a key has a scope, full or read-only (§23).

### 7.4 Job submission flow
1. `auth()` → 401.
2. BYOK gate → 403 if no `openRouterKey`.
3. Validate challenge / strategyId / strategy resolves, with `checkJobInput()` from `src/lib/jobs/create-job.ts`, the same check `/api/v1` and MCP use. It also refuses a question over the length limit (§23).
4. Create `AdvisorJob` (`PENDING`). ⚠️ `executionMode` is **hard-coded `"instant"`** — an `"overnight"` request is silently downgraded.
5. `switch (strategy.workflow)` → call orchestrator, **not awaited**, only `.catch(console.error)`. No queue, no worker process.
6. Respond immediately; client opens SSE.

### 7.5 SSE stream
- Format `event: <name>\ndata: <JSON>\n\n`.
- Recursive `setTimeout(poll, 1500)` — **1.5 s DB poll**, deduped on `` `${status}:${progress}` ``.
- Events: `progress`, `done`, `failed`, `error`. `controller.close()` on terminal; `cancel()` stops polling on client disconnect.
- ⚠️ No heartbeat frame, no max duration, and `CANCELLED` isn't terminal — a cancelled job's stream polls until the client closes it.

### 7.6 Refine (Smart Refine)
Model **`google/gemini-3.5-flash-lite`**, two steps:
- `"questions"` — 4–6 clarifying questions, types `multi | yesno | scale`, with pre-defined options.
- `"synthesise"` — returns `{ refined, category, recommended_strategy, rationale }`. Newly-inferred detail is wrapped in `[[double brackets]]` so the UI can highlight it.

**Classification map:**

| Category | → Strategy |
|---|---|
| Decision | `stress-tester` |
| Strategy | `deep-dive` |
| Diagnosis | `round-table` |
| Exploration | `all-angles` (or `consensus-board` if simpler) |

`callAndParse()` retries once on parse failure.

### 7.7 Follow-ups
Model **`google/gemini-4-hydrogen`**, or **`deepseek/deepseek-v4.1-flash-1017`** when the job ran on Dragon (`AdvisorJob.modelTier`); temp 0.5, `max_tokens: 16384`. Message array replays the entire history every turn:
`system` → `user: challenge` → `assistant: report` → each prior `{user prompt, assistant response}` → new prompt. **Nothing is summarised or truncated.**

⚠️ Attachment handling here is weaker than the main pipeline: PDFs/text are base64-decoded as UTF-8 (mojibake for real binary PDFs), and images become a `[Attached image: name]` placeholder only.

### 7.8 PDF export
`puppeteer-core` + `marked`. Branches on report type: All Angles JSON → verdict badge, strategy-verdicts table, decision alignment matrix, convergence/divergence/blind-spot blocks; otherwise markdown. Appends the follow-up conversation. A4, `@page` margins, print CSS. Chromium resolved from `PUPPETEER_EXECUTABLE_PATH` → Windows Chrome path → `/usr/bin/chromium`.

---

## 8. Auth & access

**`src/auth.ts`** — `PrismaAdapter`, session strategy `"database"`, `maxAge` **30 days**. One provider: an inline email/magic-link provider with **10-minute** link validity, delegating to `sendMagicLinkEmail()`. No OAuth. The `signIn` callback fire-and-forgets `seedDemoJobs(user.id)`. The `session` callback copies `user.id` onto `session.user.id` — every advisor route depends on this.

**`src/proxy.ts`** (Next 16 Proxy, replaces Middleware) — `matcher: ["/advisor/:path*"]`. Checks only for *presence* of the `authjs.session-token` / `__Secure-authjs.session-token` cookie; redirects to `/login?callbackUrl=…`. It **never runs for `/api/*`** — API protection is entirely per-route.

**BYOK** — each user stores their own `openRouterKey`; `callModel` falls back to `process.env.OPENROUTER_API_KEY`. Users pay for their own usage; no billing proxy or markup.

**Demo mode** — `POST /api/auth/demo` deliberately bypasses Auth.js: find-or-create `demo@demo.com`, back-fill the server's OpenRouter key, write a real `Session` row (`crypto.randomUUID()`, **24 h**), set the cookie manually, seed fixtures. Because it's a real session row, `auth()` / adapter / proxy all treat it as a normal login.
⚠️ **Any visitor can call this endpoint and land in the shared `demo@demo.com` account, which holds the server's OpenRouter key.**

**Demo fixtures** — `src/lib/demo-fixtures.json` (~491 KB, 2 entries: a Deep Dive "Bristol bakery" job and an All Angles "London family housing" job with 4 children). `seedDemoJobs()` no-ops if the user already has jobs, and rewrites `childJobIds` in the parent's report to point at freshly-created child rows. Selecting a built-in example on the submit page sets `demoMode`, which routes to `/api/advisor/demo` instead of `/submit` — **no LLM call, no tokens used**.

---

## 9. Frontend

### Routes

| Route | Purpose |
|---|---|
| `/` | Server redirect → `/advisor` |
| `/login`, `/login/check-email` | Magic link + demo button |
| `/advisor` | **Submit page** — challenge, Refine, strategy pick, file attach |
| `/advisor/jobs` | Job history; All Angles rows expand to children |
| `/advisor/jobs/[id]` | **Job detail** — live SSE progress, report, follow-ups |
| `/advisor/strategy/[id]` | Strategy detail — diagram, agents, cost, arXiv papers |
| `/advisor/settings` | BYOK, balance, API keys, email toggle, privacy |
| `/advisor/why` | Static explainer + research bibliography |

`advisor/layout.tsx` is an async server component computing `hasKey`, rendering the masthead and a `KeyBanner` nag when no key is set.

### Submit page (`advisor/page.tsx`, ~1147 lines)
- **Refine state machine:** `idle → loading → questions → synthesising → preview → done`. Answer pills + optional free-text detail; preview highlights `[[inferred]]` spans in teal; accepting strips brackets and applies the recommendation (auto-selecting the strategy + showing "Why we picked this").
- Challenge persisted to `sessionStorage["rightmind_challenge"]`; `?strategy=` deep-link supported.
- **File upload:** 10 MB max; PDF, PNG/JPEG/WebP/GIF, TXT/CSV/MD. Read as data-URL. Warns the file goes to *every* agent and that DeepSeek R1 will be swapped for Gemini 3.1 Pro.
- **Advanced:** per-agent system-prompt override textareas (with Modified marker + Reset) and a `includeReasoning` checkbox.
- 10 rotating fable-themed placeholders (tortoise/hare, Solomon's baby, Trojan horse, Ship of Theseus…).

### Job detail page (`advisor/jobs/[id]/page.tsx`, ~2107 lines)
- **SSE** via `EventSource` with `progress` / `done` / `failed` / `error` listeners; on `done` it closes and re-fetches the job for follow-ups and final totals.
- **Progress** with a Graph ⇄ List toggle, progress bar (`done/total · %`, `Round n/m`), live elapsed seconds, phase labels.
- Actions: Cancel, Re-run, Delete, PDF download, **"💬 Copy for discussion"** (builds a paste-ready prompt containing challenge + strategy description + report + follow-ups + optional reasoning, ending with 4 review questions).
- **All Angles report view:** alignment score % with colour thresholds, verdict chip, 4-column verdict strip, **clickable decision alignment matrix** (rows = key dimensions, columns = the four strategies, stance pills expanding to show each strategy's reason), convergence/divergence side-by-side, blind spots, then collapsible child strategy reports.
- **Follow-up thread** with its own Refine flow and file attach.

### ReactFlow live visualizer (`src/components/flow/`)
Built and wired in; `plans/reactflow-live-visualizer.md` is the forward-looking plan (Phases 1–6, now implemented).

`buildStrategyGraph(strategy, steps, jobFinished, childJobIds)` switches on `workflow`:
- **Consensus Board** — agents column → judge at x=420.
- **Stress Tester** — Proposer/Advocate/Refiner chain per row, dashed loop edge labelled `Round N`, → judge.
- **Round Table** — round columns, dashed cross-connections between every agent pair within a round, same-agent arrows across rounds.
- **Deep Dive** — Manager → workers (derived dynamically from live steps) → judge; canvas re-runs `fitView` whenever node count changes, which is how worker expansion is handled.
- **All Angles** — fixed 2×2 strategy grid → meta-judge; strategy nodes carry `jobId` so clicking navigates to the child job.

Edge states: idle `#CCC1B7` @0.4 → active `#0D7680` @1.0 → done `#333333` @0.85, 0.4 s transition. Canvas is non-interactive (no drag/connect/select) except node clicks on completed nodes, which open the **`AgentInspector`** — a 440 px slide-out with a metadata strip and Response/Reasoning tabs. Its `matchResponse()` has five fallbacks (exact role → round-suffix → Deep Dive sub-task title mapped via the Manager's decomposition JSON → emoji-stripped → substring).

---

## 10. Operations

**Docker** — `node:20-bookworm`, apt-installs `chromium` + Liberation/Noto-emoji fonts for PDF rendering, `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium`, `npm ci` → `prisma generate` → `npm run build`. `start.sh` runs `prisma db push --skip-generate` then `npm start`.

**docker-compose** — single service, ports **3001:3000**, `shm_size: 512m` (Chromium), named volume `sqlite_data:/app/data`.

**Hosting** — a Linux VPS running Docker, fronted by Caddy as a reverse proxy with automatic Let's Encrypt HTTPS → `localhost:3001`. Port 3000 is taken by a sibling app. Host details, credentials and the deployment runbook are kept out of this repo; see the private `deploy` skill.

⚠️ **Two recorded gotchas:**
1. `docker-compose` v1.29.2 on Ubuntu 24.04 fails to recreate containers (`KeyError: 'ContainerConfig'`). Workaround: `docker rm -f $(docker ps -q -f name=rightmind)` before `up`.
2. The auth cookie is `Secure`-flagged — reaching the app over plain HTTP by IP and port will **never** log you in. Must go through HTTPS on the real domain.

**Scripts** — `scripts/backup-db.js` (timestamped copy to `prisma/backups/`), `scripts/export-demo.mjs` (rebuilds `demo-fixtures.json` from live DB via `better-sqlite3`), `prisma/seed.ts` (upserts the owner user with the env OpenRouter key).

---

## 11. Project conventions (from `AGENTS.md` / `docs/AGENT_LEARNED.md`)

1. **Read `node_modules/next/dist/docs/` before writing code.** Next.js 16 differs from training data. Proxy ≠ Middleware.
2. **All LLM calls go through `callModel()`.** Never fetch OpenRouter directly.
3. **Strategy config is Markdown + YAML frontmatter**, not code. Add a strategy by adding a file.
4. **No code comments unless explicitly asked.**
5. TypeScript strict. Run `npx prisma generate` after schema changes (client is gitignored).
6. Models are **pinned per agent role** deliberately — architectural diversity is the product, not an accident.

---

## 12. Known issues, dead code & gaps

**Correctness / robustness**
- `parallel-aggregate.ts` and `sequential-debate.ts` **do not call `onJobFailed()`** in their catch blocks — no failure email or webhook for Consensus Board / Stress Tester failures.
- **Cancellation is an in-memory `Set`** (`src/lib/cancellation.ts`) — does not survive a process restart and does not work across multiple instances.
- `CANCELLED` is missing from the `JobStatus` union and from the SSE terminal switch.
- `executionMode: "overnight"` is accepted by the API but hard-coded to `"instant"` in both submit routes; there is no UI picker. The overnight cost/latency estimates are surfaced but unreachable.
- `/api/advisor/strategies` and `/strategies/[id]` have **no auth check** and the summary endpoint returns full agent + judge system prompts.
- `/api/v1/refine` verifies the user has an `openRouterKey` but then calls the model **without passing it** — those calls run on the server env key.
- Deep Dive's failure path persists the original 3-step array rather than the expanded worker steps, losing per-worker detail.
- Follow-up PDF/text attachments are base64-decoded as UTF-8 (mojibake for binary PDFs); images are placeholder-only.
- `AgentResponse.agentModel` records the configured model, not the `FILE_MODEL_SWAPS`-resolved one.
- API keys have no expiry, no scopes and no rate limiting; SHA-256 is unsalted.
- Demo login is unauthenticated and shares one account holding the server's OpenRouter key.
- SSE has no heartbeat and no max duration.

- ⚠️ **`demo-fixtures.json` has an inconsistent `progress` type**: fixture 0 stores it as a JSON *string*, fixture 1 and all four children store it as a parsed *object*. `AdvisorJob.progress` is a `String` column, so seeding crashed with `PrismaClientValidationError` and demo login returned 500. Fixed 2026-07-30 by normalising via `toProgressString()` in `seed-demo.ts` — but `scripts/export-demo.mjs` can regenerate the mixed shape, and the `DemoFixture` interface's `as` cast hides it from the compiler. Because seeding is not transactional, a mid-loop failure leaves the user partially seeded and `existingCount > 0` then makes it no-op forever.

**Dead / orphaned code**
- `AllAnglesVisualView.tsx` (935 lines — radar chart, similarity matrix, stance heatmap) is fully built but **imported nowhere**; it survived the revert commit `d46e41f`.
- `AnimatedEdge.tsx` and `JudgeNode.tsx` are built but never registered (`nodeTypes = { agent: AgentNode }` only; edges use built-in `smoothstep`).
- `sleep()` in `all-angles.ts`; unused `StrategyDiagram` import and `WORKFLOW_LABELS` in `advisor/page.tsx`.
- All-angles header comment claims polling; it calls orchestrators in-process.

**Missing**
- No test suite, no test script.
- No job queue — orchestration is fire-and-forget in the web process, so a restart mid-job orphans it in `RUNNING`.
- Error UX is `alert()` / `window.confirm()` throughout; no toast system.

---

## 13. Research foundations

Every design decision maps to published work. Load-bearing ones:

| Paper | What it drives |
|---|---|
| [SMoA: Sparse Mixture-of-Agents](https://arxiv.org/abs/2411.03284) | Consensus Board topology |
| [X-MAS: Heterogeneous LLMs](https://arxiv.org/abs/2505.16997) | Why models are pinned per role across five providers |
| [ReConcile](https://arxiv.org/abs/2309.13007) | Round Table multi-round agree/disagree |
| [RADAR](https://arxiv.org/abs/2604.19005) | Role anchoring — "YOUR ROLE IS FIXED" |
| [Problem Drift in Debate](https://arxiv.org/abs/2502.19559) | 2-round cap + challenge re-injection |
| [Conformal Social Choice](https://arxiv.org/abs/2604.07667) | All Angles cross-strategy alignment; minority dissent flagged not buried |
| [Tutor-Student Interaction](https://arxiv.org/abs/2604.08931) | Deep Dive hierarchical decomposition |
| [Topologies of Reasoning](https://arxiv.org/abs/2401.14295) | Why five strategies exist rather than one |
| Confidence-Modulated Debate | Round Table confidence-weighted update rules |

Full bibliography in `README.md` and `/advisor/why`.

---

## 14. Model roster refresh — 2026-07-30

The per-role model pins had drifted one to three generations behind what OpenRouter serves. This refresh optimised for **balanced value** (upgrade where free or cheaper) and added **xAI Grok as a fifth provider**, strengthening the X-MAS architectural-diversity argument.

### Previous roster (for reference)

| Strategy | Was |
|---|---|
| Consensus Board | Risk `claude-opus-4-7` · Growth `gpt-5.4` · Ops `gemini-2.5-flash` · TechFeas `deepseek-r1` → Judge `claude-opus-4-8` |
| Deep Dive | Manager `gpt-5.4` · Worker `gemini-2.5-flash` → Judge `gpt-5.4` |
| Stress Tester | Proposer `claude-opus-4-7` · Devil `gpt-5.4` · Refiner `claude-opus-4-7` → Judge `gemini-2.5-flash` |
| Round Table | Market `gpt-5.4` · Financial `claude-opus-4-7` · Industry `gemini-2.5-flash` · Human `deepseek-r1` → Judge `claude-opus-4-7` |
| All Angles | Meta-Judge `claude-opus-4-8` |

### Why each change

| Change | Rationale |
|---|---|
| `claude-opus-4-7` / `-4-8` → `claude-opus-5` | Current-generation Opus at **identical** $5/$25 per M. A free capability upgrade. |
| `gemini-2.5-flash` → `gemini-3.5-flash-lite` | Three generations newer at **identical** $0.30/$2.50 per M. |
| `gpt-5.4` → `gpt-5.6-terra` | Newer and **half the price** ($1.25/$7.50 vs $2.50/$15). Funds the fifth agent. |
| Stress Tester judge `gemini-2.5-flash` → `gpt-5.6-terra` | The worst mismatch in the old roster: the user-facing final synthesis was done by the cheapest model in the config while every other strategy judged with a frontier model. |
| **New** Consensus Board "Second-Order Effects Analyst" (`grok-4.3`) | Fifth independent architecture; covers the knock-on consequence layer the other four specialisms are too close to see. |
| **New** Round Table "Contrarian" (`grok-4.3`) | Fifth voice explicitly tasked with resisting premature convergence. Role-anchored per RADAR, since this is the role most vulnerable to social pressure. |
| Stress Tester Devil's Advocate `gpt-5.4` → `grok-4.3` | Adversarial role, and Grok's output pricing ($2.50/M) is unusually cheap for the volume this role generates. |
| `gemini-3.1-flash-lite-preview` → `gemini-3.1-flash-lite` | Same price, non-preview channel. |
| `max_tokens` default 4096 → 8192 (`llm.ts`) | **Required by the Opus 5 move.** Opus 5 runs adaptive thinking by default and `max_tokens` caps thinking + response *together*. `parseJSON`'s three-pass truncation recovery already existed because models were hitting the old ceiling; Opus 5 would have made that worse. Judges were unaffected (they set 16384 explicitly). |

### Measured result — Consensus Board, 2026-07-30

A live run (job `7b65a1d9`, 12-person B2B SaaS pricing challenge) on the new roster. **All five agents plus the judge succeeded; the report was 14,433 chars and correctly synthesised "five advisory analyses".**

| Role | Model | in/out tokens | Cost | Secs |
|---|---|---:|---:|---:|
| Operations Manager | `gemini-3.5-flash-lite` | 321 / 1,689 | $0.0043 | 8 |
| Second-Order Effects Analyst | `grok-4.3` | 2,437 / 1,251 | $0.0059 | 17 |
| Growth Strategist | `gpt-5.6-terra` | 4,751 / 3,606 | $0.0341 | 47 |
| Technical Feasibility | `deepseek-r1` | 624 / 1,948 | $0.0053 | 106 |
| Risk Analyst | `claude-opus-5` | 21,633 / 8,610 | **$0.3400** | 137 |
| Judge | `claude-opus-5` | 57,580 / 8,165 | **$0.5069** | 366 |
| **Total** | | **112,615** | **$0.8964** | **503** |

**The "roughly cost-neutral" projection in the refresh plan was wrong.** Against the one available pre-change baseline ($0.3904 / 60,326 tokens / 170s), the new roster cost **2.3×**, used **1.9×** the tokens, and took **3×** the wall-clock. Note n=1 on both sides, so treat the ratio as directional.

Cause: **the two Opus 5 calls are 95% of the bill** ($0.85 of $0.90). Two compounding effects the original estimate missed —
1. **Adaptive thinking is on by default**, so output tokens are far higher than a non-thinking model (8,610 and 8,165 vs ~1,200–1,900 for the others).
2. **Opus 5 searches the web far more aggressively.** Input tokens ranged from 321 (Gemini) to 21,633 (Opus 5) on the *same* prompt — that spread is retrieved search results entering context. The judge then reads five agent outputs, hence 57,580 input tokens.

The fifth agent itself is cheap (Grok, $0.0059 — the second-cheapest call). It is Opus 5, not Grok, that moved the numbers.

**Levers if cost matters more than depth:** drop the Risk Analyst to `claude-sonnet-5` ($2/$10 vs $5/$25); pass `reasoning: { effort: "low" }` on agent calls; or set `webSearch: false` on roles that don't need live data (the flag exists in `callModel` but no caller currently passes it).

### ⚠️ Latency estimates were already wrong before this change

The old frontmatter claimed Consensus Board runs in **~15–30 s**. The pre-change baseline actually took **170 s**, and the new roster takes **503 s** — so the shipped estimate was off by ~6× *before* the refresh and ~20× after. `estimatedLatency` has now been corrected across all five strategies.

Only **Consensus Board is measured**. The other four are scaled extrapolations from its per-model data and remain unverified — Stress Tester (4 Opus 5 calls) and Round Table (Opus 5 × 3 rounds + judge) are the likeliest to be under-estimated.

### ⚠️ Verify after the next live run

- **`deepseek-r1` is now the only non-multimodal model in the roster** — confirmed via OpenRouter `architecture.input_modalities`. The `FILE_MODEL_SWAPS` hack in `llm.ts` remains necessary and correctly targeted at exactly one model.
- **Round Table convergence maths shifted.** `consensusThreshold: 0.8` was tuned against 4 agents; with 5 (one of them a deliberate contrarian) rounds may now always run to `maxRounds: 3` instead of early-exiting. Watch this before assuming the cost estimate holds.
- **`estimatedCost` frontmatter is unverified** against the new roster. The arithmetic suggests roughly cost-neutral for Consensus Board despite the extra agent, but this has not been measured against real `totalCostUsd`.
- **`demo-fixtures.json` still contains the old model names** in its stored agent responses, so demo transcripts will show a stale roster until regenerated via `scripts/export-demo.mjs`.

### Note on OpenRouter model IDs

OpenRouter's canonical Anthropic IDs use **dot** notation (`anthropic/claude-opus-4.7`), but it **aliases the hyphen form** (`anthropic/claude-opus-4-7`) to the same model. The old config was therefore working, not broken — a hyphenated ID missing from the `/models` listing is not evidence of an outage. Verify with `GET /api/v1/models/{id}/endpoints` and compare the returned canonical `id`.

---

## 15. Dragon tier — cheaper open-weight roster (2026-07-30)

Every agent role now carries an optional `dragonModel:` pin alongside its premium `model:`. A job runs on one roster or the other via `AdvisorJob.modelTier` (`"premium"` | `"dragon"`).

### Measured A/B — identical challenge, Consensus Board

| | Premium | Dragon |
|---|---:|---:|
| Cost | $0.8964 | **$0.0632** |
| Tokens | 112,615 | 41,426 |
| Wall clock | 502s | **273s** |
| Report | 14,433 chars | 11,468 chars |

**14.2× cheaper and 1.8× faster.** Better than the 7.1× projection, because the Dragon models also consumed far fewer tokens — Opus 5's aggressive web-searching is what inflated the premium run.

**All Angles on Dragon: $0.5321, 1,101s, 19,187-char report.** The Meta-Judge — the hardest call in the system (JSON mode, reads four full reports) — returned valid structured output: alignment 0.88 "Strong", 4 strategy verdicts, 6 key dimensions, 5 convergence / 3 divergence / 3 blind-spot entries. Tier correctly propagated to all four child jobs.

### The roster (one model per independent lab)

| Role | Premium | Dragon | Lab |
|---|---|---|---|
| Risk / Proposer / Financial | `claude-opus-5` | `deepseek/deepseek-r1-0528` | DeepSeek |
| Growth / Manager / Market | `gpt-5.6-terra` | `minimax/minimax-m3` | MiniMax |
| Operations / Worker / Industry | `gemini-3.5-flash-lite` | `tencent/hy3` | Tencent |
| Technical / Human Factors | `deepseek-r1` | `bytedance-seed/seed-2.0-mini` | ByteDance |
| Second-Order / Contrarian / Devil's Advocate | `grok-4.3` | `moonshotai/kimi-k2.5` | Moonshot |
| All judges | `claude-opus-5` / `gpt-5.6-terra` | `z-ai/glm-5.2` | Zhipu |

Six labs — the same architectural-diversity structure as premium, not a compromise of it.

### Hard constraint: JSON mode

Round Table rounds 2+, the Deep Dive manager decomposition, and the All Angles Meta-Judge all send `response_format`. **Several tempting cheap models do not support it** — `minimax-m1`, `stepfun/step-3.5-flash`, and `tencent/hy3-preview` (the $0.06 one; `hy3` at $0.13 does). There is no runtime guard, so an unsupported pin fails mid-job. Every pin above was verified against `supported_parameters` for `response_format` + `tools` + `reasoning` before being committed. **Verify any future pin the same way.**

### Related fixes shipped with this

- **`AgentResponse.agentModel` now stores the *resolved* model** (tier applied, file-swap applied) rather than the configured default. This was cosmetic before; under Dragon it would have made transcripts actively misleading. Fixes the KB §12 item.
- **`getModel()` deduplicated.** It was copy-pasted into all five orchestrators; all now delegate to `src/lib/model-tier.ts`.
- **`FILE_MODEL_SWAPS` is tier-aware.** Three Dragon pins are text-only (`deepseek-r1-0528`, `tencent/hy3`, `glm-5.2`); they swap to `minimax/minimax-m3` (vision, 1M context) rather than falling back to a premium-priced Google model.
- **`modelTier` surfaces in the UI** — a 🐉 DRAGON badge on the jobs list, child rows, and job detail header. Note it had to be threaded through *four* separate paths: the list API, the detail API, the SSE `progress` event, and two `setJob` merges on the detail page that cherry-pick fields.

### Positioning note

"Dragon" names the origin of the models. RightMind's own demo challenge is UK compliance software, and users in regulated sectors may have procurement or data-residency constraints on which jurisdiction serves inference. `provider.data_collection: "deny"` covers training-on-your-data; it says nothing about routing. The submit-page toggle names the labs in its tooltip for that reason.

### Not yet measured

Only Consensus Board has a like-for-like A/B. Stress Tester and Round Table on Dragon ran only as All Angles children ($0.09 and $0.11 respectively within that run). **Report quality has not been formally compared** — Dragon's report was ~20% shorter; whether it is materially worse is an open question.

---

## 16. Cost accounting audit (2026-07-30)

Full verification of the cost pipeline, prompted by "is the cost calculator working correctly". Answer: **the happy path was exact; the failure path silently discarded real spend.**

### What was verified correct

- **Per-call `costUsd` is OpenRouter's billed `usage.cost`** — authoritative, not computed locally. Cross-checked against tokens × list price: most calls within ±5%.
- **Job totals reconcile exactly** — `AdvisorJob.totalCostUsd` = Σ `AgentResponse.costUsd` for every DONE single-strategy job, to the cent.
- **All Angles parent = children + meta-judge**, no double counting ($0.5321 = 0.0435+0.1666+0.1363+0.1104 + 0.0753, tokens likewise).
- **Follow-ups** `increment` the job total correctly.
- **Two explainable outliers** (kimi-k2.5 at 1.86× list, glm-5.2 at 1.29×): per-endpoint pricing varies widely (glm-5.2 spans $0.60–$2.31/M input) and `provider.data_collection: "deny"` routes to the pricier privacy-respecting endpoints; web-search fees add the rest. Stored cost = billed cost; the "outlier" is routing, not arithmetic.

### The bug: FAILED/CANCELLED jobs showed $0 while money was spent

`totalCostUsd` was only written in the success path. The in-memory accumulator died with the job, so every failed or cancelled run displayed **Cost: $0.0000** despite real spend — **26 production jobs totalling $17.34 unrecorded** (worst single job $1.57). A handful of FAILED rows showed correct costs: those failed *after* the DONE write, inside `onJobComplete`.

### Fix

`recordedSpend(jobId)` in `src/lib/job-complete.ts` recovers the truth from the persisted `AgentResponse` rows (written per call as each returns) plus child-job totals, and every orchestrator's CANCELLED and FAILED update now spreads it in. Verified live: a Dragon job cancelled mid-run recorded $0.0150/15,873 tok, exactly matching its 5 agent calls.

Historical rows were backfilled (own sums, then + children for All Angles parents) in both dev and production DBs.

### Still true

- Totals only land at terminal status — a RUNNING job shows $0 until it finishes or dies. Cosmetic; the SSE UI shows progress, not spend.
- `JobFollowUp` costs increment the job total but are not included in `recordedSpend` (follow-ups only exist on DONE jobs, so the failure path never sees them).

---

## 17. `deepseek/deepseek-r1` removed from OpenRouter — stopgap (2026-11-28)

Superseded the same day by §18; kept for the record.

`GET /api/v1/models/deepseek/deepseek-r1/endpoints` returned `"endpoints": []` on 2026-11-28, and the ID is gone from `/api/v1/models`. Both premium pins (Consensus Board Technical Feasibility Assessor, Round Table Human Factors Analyst) now use `deepseek/deepseek-r1-0528`, the same lab's later R1.

- **Why it mattered:** agents run under `Promise.all` with no per-agent catch, so one unserved model fails the whole job. With a file attached the role was swapped to Gemini, which hid the problem.
- **`FILE_MODEL_SWAPS` is now keyed by tier**, because `deepseek-r1-0528` is pinned in both rosters: premium still swaps to `google/gemini-3.1-pro-preview`, Dragon to `minimax/minimax-m3`.
- **This is a stopgap, not a model choice.** §14–15 above describe the roster as it was on 2026-07-30.
- **`npm run check:models`** (`scripts/check-models.mjs`) now checks every pinned ID against `/api/v1/models/{id}/endpoints`: free, no key, no completion call. It reads the IDs from the strategy frontmatter, `FILE_MODEL_SWAPS` and the `callModel()` constants in the routes. Exit 0 ok, 1 dead ID (since §18 this includes an ID with no endpoint able to serve its JSON calls), 2 warnings only (single provider), 3 could not check. Nothing runs it automatically yet. With no Node on the host: `docker run --rm -v "$PWD":/app:ro -w /app node:20-bookworm node scripts/check-models.mjs`.

---

## 18. Model roster refresh — 2026-11-28

Supersedes the rosters in §14 and §15. The evidence for each swap is in `/root/reports/rightmind-model-review.md` (prices, providers and parameter support measured from OpenRouter's public API on 2026-11-28; quality from public benchmarks). **No model was run on a RightMind prompt before this change.** Every swap below is unproven until a paid run.

### Premium

| Was | Now | Roles |
|---|---|---|
| `anthropic/claude-opus-5` | `anthropic/claude-opus-5.5` | 7: Risk Analyst, Proposer, Refiner, Financial Analyst, judges of Consensus Board and Round Table, Meta-Judge |
| `openai/gpt-5.6-terra` | `openai/gpt-6.2-sol` | 5: Growth Strategist, Market Strategist, Deep Dive Manager, judges of Deep Dive and Stress Tester |
| `google/gemini-3.5-flash-lite` | `google/gemini-4-hydrogen` | 3: Operations Manager, Specialist Worker, Industry Expert |
| `deepseek/deepseek-r1-0528` | `deepseek/deepseek-v4.1-flash-1017` | 2: Technical Feasibility Assessor, Human Factors Analyst |
| `x-ai/grok-4.3` | `google/gemini-4-neon` | 1: Stress Tester Devil's Advocate. Grok stays on Consensus Board and Round Table |
| `google/gemini-3.1-flash-lite` | `google/gemini-3.5-flash-lite` | Refine (3 routes) |
| `openai/gpt-5.6-terra` | `google/gemini-4-hydrogen` | Follow-up |

### Dragon

| Was | Now | Roles |
|---|---|---|
| `deepseek/deepseek-r1-0528` | `deepseek/deepseek-v4.1-flash-1017` | 4: Risk Analyst, Proposer, Refiner, Financial Analyst |
| `minimax/minimax-m3` | `minimax/minimax-m3.1-flash` | 3: Growth Strategist, Deep Dive Manager, Market Strategist; also the file swap for GLM-5.2 |
| `tencent/hy3` | `tencent/hy4`, thinking off | 3: Operations Manager, Specialist Worker, Industry Expert. With thinking on, neither model answered; see §19 |
| `bytedance-seed/seed-2.0-mini` | `xiaomi/mimo-v2.6-pro` | 2: Technical Feasibility Assessor, Human Factors Analyst |
| `moonshotai/kimi-k2.5` | `moonshotai/kimi-k2.6` | 3: Second-Order Effects Analyst, Devil's Advocate, Contrarian |
| `z-ai/glm-5.2` | unchanged | all judges and the Meta-Judge |
| (premium model) | `deepseek/deepseek-v4.1-flash-1017` | Follow-up on a Dragon job, which used to run on the premium model |

### Call settings changed with it

- **Judges do not search the web** (`webSearch: false` in the four judge calls). The July judge read 57,580 input tokens for about 17,100 tokens of panel text and took 366 of the job's 503 seconds (§14).
- **JSON calls require JSON support** (`provider.require_parameters: true`) and send no `temperature`; see §6.
- **Thinking effort is explicit**, per model; see §6. Every model is sent the default it had on 2026-11-28, with two exceptions. Hy4 runs with thinking off (§19). MiniMax M3.1 Flash is sent `high` (about 80% of `max_tokens`): its default is `max`, which OpenRouter sizes at about 95%.
- **`includeReasoning` now only controls whether traces are returned.** Before, it raised or lowered effort to `medium`, and models that think by default returned traces whether or not it was set.
- **File swap:** every pin except GLM-5.2 reads images, so the premium swap is empty and Dragon swaps only GLM-5.2.

### Not measured

- Cost, latency and output quality of every swapped role. The estimates on the strategy page and the measured figures in §14–15 are from the July rosters.
- Whether each model's effort leaves enough of the 8,192-token budget for a full answer. Opus 5 managed at `high` in July; the others are untested.
- Whether each new model's providers pass `data_collection: "deny"`.

---

## 19. Thinking that uses up the answer's room (2026-11-28)

The first deploy of §18 was rolled back after nine minutes. In a Dragon Deep Dive (job `e4ab1735`) all five `tencent/hy4` workers returned 85 to 319 characters: the sentence a model writes before it searches. The job still ended `DONE`, and the judge wrote a report on top of nothing.

### Cause, measured

Seven direct calls with the worker prompt, web search on and a made-up financial-modelling sub-task. Raw responses: `/root/agents/rightmind/handoffs/repro-out/`. Total cost $0.69.

| Model | Thinking sent | `max_tokens` | `finish_reason` | Answer | Thinking / all output tokens | Searches | Cost | Time |
|---|---|---|---|---|---|---|---|---|
| hy4 | high (as deployed) | 8,192 | length | 0 chars | 11,355 / 12,063 | 16 | $0.133 | 142 s |
| hy4 | nothing sent | 8,192 | length | 0 chars | 8,192 / 8,192 | 0 | $0.021 | 68 s |
| hy4 | high | 32,768 | length | 441 chars | 40,062 / 40,932 | 17 | $0.137 | 469 s |
| hy4 | low | 8,192 | length | 0 chars | 12,683 / 13,352 | 18 | $0.138 | 144 s |
| hy4 | high, trace returned | 8,192 | length | 0 chars | 17,598 / 18,302 | 17 | $0.111 | 220 s |
| hy4 | **none** | 8,192 | length | **22,815 chars** | 0 / 8,819 | 16 | $0.095 | 105 s |
| hy3 | nothing sent (production today) | 8,192 | length | 333 chars | 13,034 / 13,343 | 7 | $0.056 | 86 s |

- With thinking on, both Tencent models think until `max_tokens` is gone. The level makes no difference, and four times the room bought four times the thinking.
- What comes back is only the text written between searches. `callModel` accepted any non-empty content, so a preamble was stored as an answer. Only an empty reply raised an error.
- With thinking off, hy4 wrote the full deliverable and was cut off near its end at 8,192 tokens.
- **`tencent/hy3`, which production ran before this, fails the same way on this task.** In July its workers returned 14,000 to 15,000 characters on other sub-tasks, so it depends on the task.

### What changed

- `callModel` reads `finish_reason` and refuses a reply that is not an answer (§6). This covers every model and role.
- The three Tencent seats run `tencent/hy4` with thinking off, the only setting that answered.
- Deep Dive workers get 16,384 tokens.
- The retry after running out of room uses the model's least thinking as well as more room, because more room alone did not help.

### Other seats

Output tokens and answer length from the Dragon Consensus Board run of the same evening (job `16ea0e61`, thinking levels as in §18):

| Role | Model | Output tokens | Answer |
|---|---|---|---|
| Growth Strategist | `minimax-m3.1-flash` | 9,028 | 2,914 chars |
| Risk Analyst | `deepseek-v4.1-flash-1017` | 10,136 | 4,049 chars |
| Operations Manager | `hy4`, thinking high | 10,495 | 7,390 chars |
| Technical Feasibility | `mimo-v2.6-pro` | 6,079 | 7,549 chars |
| Second-Order Effects | `kimi-k2.6` | 6,021 | 9,016 chars |

MiniMax M3.1 Flash and DeepSeek V4.1 Flash produced more than 8,192 output tokens for a short answer, the same shape as the failure. Their `finish_reason` was not recorded, so whether they were cut off is not known. From now on a cut-off answer is logged (`[callModel] … answer cut off at max_tokens`).

Not applied, and worth a measured test: more room for every agent that searches, and a cap on searches per call. The hy4 calls that searched made 16 to 18 searches each, and search fees were half or more of each call's cost.

---

## 20. Quality-first premium roster and output budgets (2026-11-29)

Supersedes the premium table in §18. Evidence: `/root/reports/rightmind-model-review-2.md` (H2). The user asked for the strongest models; the Dragon roster is unchanged.

### Premium roster

| Strategy | Agents | Judge |
|---|---|---|
| Consensus Board | Opus 5.5, GPT-6.2 Sol, Gemini 4 Hydrogen, DeepSeek V4.1 Flash, Grok 4.3 (unchanged) | `google/gemini-4-neon` (was Opus 5.5) |
| Deep Dive | Manager `openai/gpt-6.2-astra` (was Sol); workers `google/gemini-4-neon` (was Hydrogen) | `anthropic/claude-opus-5.5` (was Sol) |
| Stress Tester | Proposer and Refiner `anthropic/claude-fable-5.2` (was Opus 5.5); Devil's Advocate Neon (unchanged) | `openai/gpt-6.2-astra` (was Sol) |
| Round Table | unchanged | `google/gemini-4-neon` (was Opus 5.5) |
| All Angles | | Meta-Judge `anthropic/claude-fable-5.2` (was Opus 5.5) |
| Follow-up | `google/gemini-4-neon` (was Hydrogen); Dragon unchanged | |

- No judge is the same model as a panellist any more. On Consensus Board and Round Table the judge (Neon) still shares a lab with one panellist (Hydrogen). All three frontier labs sit on those panels, so only a change to the panel removes that.
- **Neither Fable 5.2 nor Neon had been run on a RightMind prompt when this was written.** Premium Stress Tester, Round Table, Deep Dive and All Angles have never been measured on any recent roster.

### Why the budgets changed

The second deploy of §18 (2026-11-28 23:52Z) fixed Deep Dive and every job ended `DONE`, but it was rolled back on 2026-11-29 09:20Z. In one Dragon All Angles, DeepSeek V4.1 Flash needed the retry three times and Kimi K2.6 twice, and answers from Opus 5.5, DeepSeek and MiniMax were cut off at 8,192 tokens. Per-call numbers: `/root/agents/rightmind/handoffs/RESEARCH-H-swaps-3-tokens.tsv`.

- **`max_tokens` applies to each step of a search, and usage is the sum of the steps.** Stored output tokens above `max_tokens` are normal on a call that searched (24,510 for one MiniMax call at 8,192).
- **OpenRouter sizes thinking as a share of `max_tokens`**: high about 80%, medium 50%, low 20%. More room therefore allows more thinking, and at high an 8,192-token call guarantees the answer only 1,638 tokens.
- **DeepSeek V4.1 Flash at high, 8,192:** of 11 calls, 4 answered in full, 4 were cut off and 3 returned almost nothing. On the retry, with thinking off, it answered 3 of 3.
- **Kimi K2.6** has no effort levels but does not fill its room: on retries at 16,384 it used 10,113 and 6,945 tokens.
- **MiniMax M3.1 Flash under search** is the least predictable seat: cut off, cut off again on the retry at 1,771 characters, and once 24,510 tokens for a full answer.

### The budgets

Rule: the largest answer measured in that kind of seat, plus half, doubled because `normal` effort may give half the room to thinking.

| Seat | `max_tokens` | Effort | Largest answer measured |
|---|---|---|---|
| Panel analyses, Round Table rounds, Devil's Advocate, Deep Dive manager, follow-up | 16,384 | normal | about 4,800 tokens |
| Stress Tester proposer and refiner | 20,480 | normal | about 5,700 tokens |
| Deep Dive workers | 32,768 | normal | 13,927 tokens (Hy4) |
| Judges and the Meta-Judge | 32,768 | deep | 7,980 tokens |
| Any DeepSeek V4.1 Flash call at the default or above | at least 24,576 | low | 7,658 tokens |

- A call is billed for the tokens it produces, not for its room. A model that fills its thinking share is the cost risk: for a Fable seat at medium and 20,480 tokens that is up to $0.41 per search step.
- Not applied: high effort on the Hydrogen and Sol panel seats (41.1 → 51.0 and 52.4 → 54.8 on the Artificial Analysis index). A search seat at high needs about 30,000 tokens to be safe. Raise it where the log lines show room.
- Not applied: a cap on searches per call (`max_uses` on the web search tool). Searches drive input tokens: 99,355 for the Opus 5.5 Risk Analyst, $0.61 of a $1.00 job.

---

## 21. Changing models: the procedure and the log (2026-11-29)

- **Every model change follows the `rightmind-model-revision` skill**: `.claude/skills/rightmind-model-revision/SKILL.md`. It covers the review, the privacy check, a baseline and a re-run of the benchmark set, the comparison against run-to-run noise, the blind judge, and the log entry. `monthly-review.md` beside it is the monthly review procedure.
- **Every revision is logged in `docs/MODEL_CHANGELOG.md`**, newest first, including the ones that were rolled back. Read it before proposing a change: it records what each roster cost, what failed, and whether the advice on the benchmark moved.
- **`benchmarks/`** holds the fixed, synthetic challenges that are run before and after each revision. A challenge file is never edited.
- **`scripts/model-revision/`**: `privacy-check.mjs` (are these models served to us), `export-report.py` (one benchmark job's report, from a database backup; refuses any non-benchmark job), `call-tokens.py` (per-call numbers for sizing budgets), `blind-judge.mjs` (pairwise judging in both orders, capped at $2). The paid ones are capped in code and are run by RELEASE.

---

## 22. Scheduled checks (2026-11-29)

`scripts/ops/` holds two jobs written for the host's crontab. **Not scheduled as of 2026-11-29:** the owner declined to install the crontab lines, so neither job runs by itself. Each can be run by hand. The times below are the intended ones; `scripts/ops/README.md` has the crontab lines and the checks to run after installing.

- **`daily-model-check.sh`**, 06:00 UTC: runs `scripts/check-models.mjs` inside `rightmind_app_1`, appends one line to `/root/reports/model-check.log`, and emails the owner when a pinned model is dead ("No action taken"). Warnings are logged only. A check that cannot run emails from the third day. The same run counts `seat dropped` lines in the last 24 hours of the app log, per model, and emails when a model dropped 2 or more seats (or seats in 2 or more jobs); one dropped seat is logged only. This is what reports a model that is served but failing, since those jobs still finish.
- **`monthly-model-review.sh`**, 07:00 UTC on the 1st: runs the monthly review headless with `claude -p`, with no shell tool and write access only to `/root/reports`, and emails its short answer. It recommends and changes nothing.
- **`send-alert.mjs`** sends the email from inside the container with `AUTH_RESEND_KEY`. The recipient is `OPS_ALERT_EMAIL`, set in the crontab and never in the repository. With either blank, nothing is sent.
- ⚠️ The app's Resend key is **`AUTH_RESEND_KEY`**. There is no `RESEND_API_KEY`: setting that name blank on a smoke container does nothing. A smoke container started with `docker run` has no key anyway, because only the variables passed with `-e` exist in it.

---

## 23. Read-only API keys, question length and job time limits (2026-12-06)

Three guards added together. Each setting is an environment variable with a default in `docker-compose.yml`; a value that is not a whole number of 1 or more is ignored and the default applies.

| Setting | Default | What it limits |
|---|---|---|
| `MAX_CHALLENGE_CHARS` | 200,000 | The question typed into the website's form |
| `MAX_API_CHALLENGE_CHARS` | 20,000 | The `challenge` sent through MCP or `POST /api/v1/jobs` |
| `JOB_MAX_MINUTES` | 60 | How long a job may stay PENDING or RUNNING |

### API key scope
- `ApiKey.scope` is `"full"` or `"read"`. Keys made before the column are full. `keyScopeOf()` in `src/lib/api-auth.ts` treats **anything that is not exactly `"full"` as read**, so an unknown value can never start a job.
- The scope is chosen when the key is created (Settings → Developer API Keys → "Read only") and never changed. To change it, revoke the key and create a new one. There is no route that updates a key.
- **MCP:** `createRightmindMcpServer()` does not register `rightmind_start_job` for a read key, so `tools/list` shows three tools and a direct call is an unknown tool. `startJob()` also refuses with `error_type` `read_only_key`, as a second lock.
- **/api/v1:** `POST /jobs` and `POST /refine` answer 403 `{"error":"read_only_key"}` before the body is read. Refine is refused because it runs paid model calls. The GETs are unchanged.
- ⚠️ **Rollback hazard, like the `AgentResponse` columns:** an image from before this column sees it as drift, `prisma db push` refuses, and the container crash-loops. A plain image rollback is not safe. The forward fix is to revert the code and keep the `scope` line in `schema.prisma`.

### Question length
- One check, `checkJobInput(strategyId, challenge, maxChars)`. Each door passes its own limit: the website `maxChallengeChars()`, v1 and MCP `maxApiChallengeChars()` (through `createJob()`).
- The length is counted after trimming, in JavaScript string units, which is what is stored. An attached file is not counted.
- A longer question gives reason `challenge_too_long` and starts nothing: MCP returns `error_type` `challenge_too_long` with `max_chars` and `received_chars`; v1 returns 400 with the same fields; the website's form shows a sentence with both numbers.
- Why two limits: when the limit was added, four past website jobs were over 20,000 characters (the longest 165,457), and none had come through the API. An agent should send a distilled question.
- All Angles children, follow-ups and refine are not checked: a child gets its parent's question, which was.

### Challenging an earlier job (MCP only)
- `rightmind_start_job` takes an optional `challenge_job_id`: the id of a job that belongs to the caller and is DONE. The new job is asked to prove or disprove that job's findings. Added 2026-12-12 so that intent.dev, which keeps no question or report text, can ask for a second opinion by job id alone.
- `src/lib/mcp/challenge-job.ts` builds the question from a **fixed template**: four instruction lines, `## Original question` (the earlier job's challenge), `## Initial report (RightMind job <id>, <strategy name>, <tier>, <YYYY-MM-DD>)` (the earlier report through `reportAsMarkdown`, so All Angles is markdown, not JSON), and, when the caller also sent `challenge`, `## Additional instruction from the user`. The wording is a decision and callers are told it: do not edit it in passing. The date is the day the earlier report was finished, UTC.
- With `challenge_job_id`, `challenge` is optional. With neither: `invalid_input`.
- **Two limits apply.** The caller's own `challenge` is held to `MAX_API_CHALLENGE_CHARS`; the built question to `MAX_CHALLENGE_CHARS`, passed to `createJob()` as `maxChars`. Both failures are `challenge_too_long`.
- Errors, none of which starts a job: `job_not_found` (unknown id, or another account's job: the two answers are identical by design), `job_not_done` (gives the status; also a DONE job with no stored report).
- **Nothing is stored about the link.** The new job is an ordinary top-level job: no `parentJobId` (that would hide it from lists and caps), no new column. `challenged_job_id` is in the reply to that start call only; `rightmind_get_job` does not repeat it. The link survives only as the job id inside the stored question.
- **Repeats cost nothing:** the built text is identical each time, so the existing guard (same strategy, tier and text within 10 minutes, or while running) returns the same job.
- The strategy and tier are the ones passed in the call, not the earlier job's. Caps count it like any other start.
- `/api/v1` and the website have no such option.

### Job time limit
- `src/lib/jobs/time-limit.ts`. `startTimeLimitSweep()` is called from `src/instrumentation.ts` after the restart sweep and runs `stopOverdueJobs()` every 5 minutes inside the server process. It must run there: `cancelJob()` only reaches orchestrators in the same process.
- A job PENDING or RUNNING more than `JOB_MAX_MINUTES` after `createdAt` is cancelled (`cancelJob`), set to FAILED with error `Stopped: ran longer than N minutes.`, its progress frozen as the restart sweep does, its spend recorded with `recordedSpend()`, and logged with `console.error` as `[time-limit] Job <id> (<strategy>) stopped: …`. `onJobFailed()` then sends the webhook and failure email, as for any failed job.
- An All Angles parent takes its running children with it, children first.
- So a job can be stopped up to 5 minutes after its limit, and the first sweep is 5 minutes after the server starts.
- **The orchestrator is asked to stop, not interrupted.** It notices at its next check (§4.6: once before the judge in Consensus Board; once per round in Stress Tester and Round Table), so calls already running, and in Stress Tester the rest of the round, still finish and are billed. A call that never returns is never interrupted: the job is FAILED for the user, and the promise stays in the process until a restart.
- **FAILED is final.** Orchestrators write their job row only through `src/lib/jobs/job-state.ts`: `saveProgress()` writes only while the job is PENDING or RUNNING, and `settleJob()` (DONE, FAILED, CANCELLED) writes only if the job is not FAILED. A late result from a stopped job is dropped; its spend is brought up to date. Before this, `updateProgress` set RUNNING on every step and would have revived a stopped job.
- A side effect: a job the user cancelled no longer flips back to RUNNING between the cancel and the orchestrator's stop.
- The orchestrator's own log line for a job stopped this way still says "cancelled by user". The `[time-limit]` line is the true one.

### Request body size
Measured 2026-12-06 on this branch with `next dev` and a throwaway database, sending an over-long `challenge` and reading back `received_chars`:

| Route | Result |
|---|---|
| `/api/mcp` | **4 MiB (4,194,304 bytes).** A larger request gets HTTP 413 with a JSON-RPC error, "Payload Too Large", from the MCP SDK's handler. 1 MiB was read in full |
| `/api/v1/jobs` | **No limit found.** 1, 4, 8, 11, 16, 32 and 64 MiB were all read in full and then refused as `challenge_too_long` |

- So on v1 the length limit is applied only after the whole body has been read into memory. Nothing in the app caps it. `src/proxy.ts` matches `/advisor/*` only, so Next.js does not buffer or cap API requests.
- v1 accepts a base64 `file` in the same body, so a cap there has to leave room for attachments.
- Not measured: production's own front (Caddy), which may set a lower limit than the app.


