# RightMind

**One AI gives you one perspective. RightMind makes them argue first.**

You know when you ask ChatGPT something and it gives you a confident, polished answer? It's usually pretty good. But nobody pushed back on it. Nobody said "hang on, what about..." or "you're ignoring the fact that...". You just got one model's take and that was it.

RightMind takes your question and throws it at multiple AI models (Claude, GPT, Gemini, DeepSeek, Grok) running in structured workflows. They debate, stress-test, and synthesise before anything reaches you. The argument already happened. You just get the result.

## See it in action

https://github.com/user-attachments/assets/91ec217e-3f54-434e-bc2f-a0661a6f1a06

🔊 **[Watch with voiceover walkthrough →](https://streamable.com/e49cgt)**

## How it works

**1. Refine** - You describe your problem roughly. A lightweight model asks you targeted questions (budget? timeline? constraints?) and figures out what type of problem you have. It picks the best strategy for you automatically.

**2. Analyse** - Your challenge goes to a panel of AI agents, each on a different model. Depending on the strategy, they might work independently, argue adversarially, negotiate towards consensus, or break the problem into pieces. Every agent can search the web.

**3. Synthesise** - A Judge reads everything the agents produced and writes the final report. Where they agreed, where they disagreed, what the verdict is, and what you should actually do next.

**4. Follow up** - Read the report, then ask follow-up questions. Want to drill into something specific? Challenge a conclusion? Follow-ups are answered by a single model (`google/gemini-4-neon`, or `deepseek/deepseek-v4.1-flash-1017` on a Dragon job) that sees your original challenge, the report and every earlier follow-up. They don't re-run the multi-agent panel.

## Four strategies

Different problems need different approaches.

| Strategy | How it works | Good for |
|---|---|---|
| 🏛️ **Consensus Board** | Five specialists analyse independently, then a judge pulls it together. Based on [Mixture-of-Agents](https://arxiv.org/abs/2406.04692). | Open-ended strategic questions |
| 🔬 **Deep Dive** | A manager breaks your challenge into sub-tasks, specialists tackle each one in depth, then it's all integrated. Informed by [hierarchical decomposition research](https://arxiv.org/abs/2603.11445). | Complex problems with lots of dimensions |
| ⚔️ **Stress Tester** | Someone builds the case, a devil's advocate tears it apart, a refiner strengthens what survives. Capped at 2 rounds so it doesn't [go off the rails](https://arxiv.org/abs/2502.19559). | When you've already got a plan and want it pressure-tested |
| 🤝 **Round Table** | Multi-round discussion where agents score how much they agree or disagree with each other. Confidence scores feed forward into the next round. [Role-anchored](https://arxiv.org/abs/2604.19005) so nobody just caves to peer pressure. | Nuanced stuff that needs genuine negotiation |

**🔮 All Angles** runs all four at once, then a Meta-Judge does cross-strategy analysis. It produces a decision alignment matrix showing where strategies agree (probably right) and where they don't (genuine uncertainty you need to think about).

## Why different models matter

This uses models from **five different providers**: Anthropic Claude, OpenAI GPT, Google Gemini, DeepSeek, and xAI Grok. Each was trained on different data, with different architectures, by different teams with different priorities. [Research shows](https://arxiv.org/abs/2505.16997) that mixing model families improves results over one model with different prompts. It helps, but it isn't full independence: [different models often make the same mistakes](https://arxiv.org/abs/2506.07962), especially the strongest ones. A mixed panel reduces shared blind spots; it doesn't eliminate them.

### Who's on the panel

Models are pinned per role in `src/strategies/*.md` — change them there, no code required. Current roster (live since 2026-11-29; run `npm run check:models` to confirm every ID is still served). Every roster change, with what it cost and what it did to the reports, is written up in [`docs/MODEL_CHANGELOG.md`](docs/MODEL_CHANGELOG.md):

| Strategy | Agents | Judge |
|---|---|---|
| 🏛️ Consensus Board | Risk `claude-opus-5.5` · Growth `gpt-6.2-sol` · Ops `gemini-4-hydrogen` · Technical `deepseek-v4.1-flash-1017` · Second-Order Effects `grok-4.3` | `gemini-4-neon` |
| 🔬 Deep Dive | Manager `gpt-6.2-astra` · Workers `gemini-4-neon` | `claude-opus-5.5` |
| ⚔️ Stress Tester | Proposer `claude-fable-5.2` · Devil's Advocate `gemini-4-neon` · Refiner `claude-fable-5.2` | `gpt-6.2-astra` |
| 🤝 Round Table | Market `gpt-6.2-sol` · Financial `claude-opus-5.5` · Industry `gemini-4-hydrogen` · Human Factors `deepseek-v4.1-flash-1017` · Contrarian `grok-4.3` | `gemini-4-neon` |
| 🔮 All Angles | *(runs the four above)* | Meta-Judge `claude-fable-5.2` |

### 🐉 Dragon mode — the same panel, roughly 4× cheaper

Tick **Dragon** on the submit bar and the whole panel switches to a cheaper roster of open-weight models. Same strategies, same prompts, same structure — different labs.

| Strategy | Agents | Judge |
|---|---|---|
| 🏛️ Consensus Board | Risk `deepseek-v4.1-flash-1017` · Growth `minimax-m3.1-flash` · Ops `hy4` · Technical `mimo-v2.6-pro` · Second-Order Effects `kimi-k2.6` | `glm-5.2` |
| 🔬 Deep Dive | Manager `minimax-m3.1-flash` · Workers `hy4` | `glm-5.2` |
| ⚔️ Stress Tester | Proposer `deepseek-v4.1-flash-1017` · Devil's Advocate `kimi-k2.6` · Refiner `deepseek-v4.1-flash-1017` | `glm-5.2` |
| 🤝 Round Table | Market `minimax-m3.1-flash` · Financial `deepseek-v4.1-flash-1017` · Industry `hy4` · Human Factors `mimo-v2.6-pro` · Contrarian `kimi-k2.6` | `glm-5.2` |
| 🔮 All Angles | *(runs the four above)* | Meta-Judge `glm-5.2` |

Dragon keeps the same kind of diversity, because it is still six independent labs: **DeepSeek**, **MiniMax**, **Tencent**, **Xiaomi**, **Moonshot**, and **Zhipu**. It's arguably the sharper test of the whole premise — if a heterogeneous panel of cheap models beats one expensive model, that's the strongest version of the claim.

So how good is it? It's been compared now, on one benchmark question (should a bakery open a second site), so treat this as a hint and not a result. Read side by side, the Dragon and premium Consensus Boards gave the same bottom-line advice. A blind judge scored the Dragon reports a couple of points lower out of 25 (15–18 against 16–21), but those came from separate pairings, never head to head, and two runs of the *same* models differ by a point or two anyway. One real difference did show up: when the Dragon judge cites a web page, the page is often only loosely about the claim (1 of 5 checked was on topic, against 5 of 5 on premium).

Jobs are labelled with a 🐉 DRAGON badge so you always know which roster produced a report. Worth knowing: these models are served by their respective labs' providers, which may matter if you have data-residency or procurement constraints.

### What it actually costs

Measured on the current roster, on that same benchmark question (2026-11-29, one or two runs each — real numbers, small sample):

| | Premium | Dragon |
|---|---:|---:|
| 🏛️ Consensus Board | $0.83–0.93 / ~3 min | **$0.19–0.26 / 2–6 min** |
| 🔬 Deep Dive | $1.14 / ~5 min | **$0.23–0.27 / 3–4 min** |
| ⚔️ Stress Tester | $2.76 / ~10 min | **$0.39 / ~13 min** |
| 🤝 Round Table | $1.02 / ~5 min | **$0.32 / ~4 min** |
| 🔮 All Angles | $6.43 / ~12 min | not measured on this roster |

A follow-up question costs about 3 cents on premium and a tenth of a cent on Dragon. Dragon comes out roughly 3–7× cheaper depending on the strategy, and it is *not* faster: these models are slower to answer, and Stress Tester actually took longer. (The July roster measured 14× cheaper. Both rosters have changed since, and the gap narrowed.)

Worth knowing where the money goes: the Claude seats are the dear ones. The single most expensive call in the All Angles run was Claude Fable as Stress Tester's refiner, at $0.91 on its own. Judges don't search the web, which keeps their bills down.

If that's too rich, the levers are in `src/strategies/*.md` and `src/lib/llm.ts`: swap Opus 5.5 for `claude-sonnet-5.5`, lower a model's thinking effort (`MODEL_EFFORT` in `llm.ts`), or set `webSearch: false` on roles that don't need live data. The cost and time estimates shown in the UI predate this roster — trust the table above over them.

## Things worth knowing about

- **Smart Refine** classifies your problem type and picks the strategy, so you don't need to know anything about multi-agent AI
- **Follow-up conversations** that chain together, each one seeing the full history (answered by a single model, not the full panel)
- **Live web search** on every agent so you get current data, not stale training knowledge
- **PDF export** for any analysis
- **Reasoning traces** so you can see what each model was actually thinking, not just the polished output
- **Drift prevention** re-injects the original challenge at every debate stage so agents don't wander off topic
- **Role anchoring** so a Financial Analyst stays a Financial Analyst even when three other agents disagree
- **Confidence scoring** in Round Table where agents score their certainty and those scores feed into the next round
- **Minority dissent gets flagged, not buried**. Consensus doesn't equal correctness. Informed by [conformal social choice theory](https://arxiv.org/abs/2604.07667)
- **File attachments** for PDFs, images, documents. Every agent in the strategy sees the file
- **Demo mode** if you just want to poke around. Type `demo@demo.com` on the login page

And a few things that make the reports harder to get wrong:

- **Every model is told today's date.** Sounds silly, but before this the cheaper models kept planning for a year that had already gone
- **Sources you can check.** A Consensus Board report marks claims with numbers and ends with "Pages the advisors read" — the web pages behind those numbers, with links. A number means an advisor's search returned that page, not that anyone verified the claim against it. The other strategies don't cite in the report yet; you can still see each agent's pages by clicking it in the job view
- **A panel can lose a seat and still finish.** If one advisor's model fails on Consensus Board or Round Table, the job carries on with the rest (at least three), and the report opens with a note saying whose view is missing. Two failures, or any failure on Deep Dive or Stress Tester, still fails the job
- **One retry, not zero.** A 502, 503, 504 or network error from the provider gets one more go after a few seconds. So does a reply that isn't really an answer — empty, far too short, or stopped mid-search. If an answer hit its length limit, the report says so at the bottom
- **A 60-minute limit.** A job still running after an hour is marked failed, so nothing hangs forever (`JOB_MAX_MINUTES`). Calls already in flight when that happens still finish and are still billed

## The research behind it

Design decisions draw on published multi-agent AI research. Where an idea isn't implemented yet, the note says so:

- [Mixture-of-Agents](https://arxiv.org/abs/2406.04692) - Several models answer independently and an aggregator synthesises them, beating any single model in the mix
- [SMoA: Sparse Mixture-of-Agents](https://arxiv.org/abs/2411.03284) - Sparse agent selection beats dense all-to-all (not used yet; every agent always runs)
- [X-MAS: Heterogeneous LLMs](https://arxiv.org/abs/2505.16997) - Diverse architectures outperform same model with different prompts
- [Correlated Errors in LLMs](https://arxiv.org/abs/2506.07962) - Different models often make the same mistake, so diversity reduces but doesn't eliminate shared blind spots
- [More Agents Is All You Need](https://arxiv.org/abs/2402.05120) - More agents improves accuracy through majority-vote convergence
- [The Crowd Without People](https://link.springer.com/article/10.1007/s10726-026-09993-w) - Agent heterogeneity and structured collaboration outperform stronger individual models
- [Topologies of Reasoning](https://arxiv.org/abs/2401.14295) - No single topology dominates; different structures suit different tasks
- [ReConcile](https://arxiv.org/abs/2309.13007) - Multi-round agree/disagree produces better outputs than parallel-only
- [RADAR](https://arxiv.org/abs/2604.19005) - Role anchoring prevents conformity under social pressure
- [Tutor-Student Interaction (PETITE)](https://arxiv.org/abs/2604.08931) - A critic's feedback plus a refiner's revision matches or beats debate with fewer tokens (Stress Tester's critique-then-refine loop)
- [Problem Drift in Debate](https://arxiv.org/abs/2502.19559) - Debates beyond 2-3 rounds drift; re-inject the original problem
- [Conformal Social Choice](https://arxiv.org/abs/2604.07667) - Consensus isn't correctness; calibrates when to act on agreement and when to escalate (RightMind doesn't implement the calibration yet)
- [Verified Multi-Agent Orchestration (VMAO)](https://arxiv.org/abs/2603.11445) - Decompose, run sub-questions in parallel, verify and re-plan weak ones (Deep Dive decomposes but doesn't verify yet)
- [Towards a Science of Scaling Agent Systems](https://arxiv.org/abs/2512.08296) - Multi-agent helps on decomposable tasks and can hurt on sequential ones
- [Demystifying Multi-Agent Debate](https://arxiv.org/abs/2601.19921) - Calibrated confidence and diverse starting answers beat both standard debate and majority voting

---

## Getting started

### You'll need

- **Node.js** 20+
- **npm** 9+
- An **OpenRouter API key** from [openrouter.ai](https://openrouter.ai)

### 1. Clone and install

```bash
git clone https://github.com/monkeydust/rightmind.git
cd rightmind
npm install
```

### 2. Environment variables

Create a `.env` file:

```env
# Database (SQLite, default path)
DATABASE_URL="file:./dev.db"

# OpenRouter - your LLM gateway key
OPENROUTER_API_KEY="sk-or-v1-..."

# Auth.js - generate with: npx auth secret
AUTH_SECRET="<random-secret>"
AUTH_URL="http://localhost:3000"

# (Optional) Resend - for production email delivery
# AUTH_RESEND_KEY="re_..."

# (Optional) Email surface of the assistant - needs AUTH_RESEND_KEY and Resend inbound
# RESEND_WEBHOOK_SECRET="whsec_..."                          # signing secret of the email.received webhook
# ASSISTANT_EMAIL_FROM="RightMind <assistant@your-domain>"   # From for replies; domain must be verified in Resend
# ASSISTANT_EMAIL_REPLY_TO="assistant@your-id.resend.app"    # only when replies to From would not reach the assistant

# (Optional) Limits - the defaults are shown
# MAX_CHALLENGE_CHARS=200000      # longest question the website's form accepts
# MAX_API_CHALLENGE_CHARS=20000   # longest question through MCP or the API
# JOB_MAX_MINUTES=60              # a job still running after this is marked failed
# MCP_DAILY_JOB_LIMIT=10          # jobs per account in any 24 hours before MCP stops starting more
# MCP_DAILY_PREMIUM_LIMIT=3       # of those, how many may be premium
```

### 3. Database setup

```bash
npx prisma migrate dev
npx prisma generate
npx tsx --tsconfig tsconfig.json prisma/seed.ts  # edit prisma/seed.ts with your email first
```

### 4. Run it

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Authentication

Magic link login via Auth.js (NextAuth v5):

1. Hit any `/advisor` route and you'll get redirected to `/login`
2. Enter your email, click **Send magic link**
3. **In dev**: the link prints to terminal
4. **In prod**: emailed via [Resend](https://resend.com) (needs `AUTH_RESEND_KEY`)
5. **Demo**: type `demo@demo.com` for instant access, no email needed
6. Sessions last 30 days

### BYOK (Bring Your Own Key)

Each user has their own OpenRouter API key stored against their account:
- You pay for your own usage
- Keys persist across sessions
- A job won't start without one — add it in Settings first. Only Smart Refine and follow-ups on the website fall back to the server's `OPENROUTER_API_KEY`

## Use it from another agent (MCP)

[MCP](https://modelcontextprotocol.io) is a standard way for an AI agent to call tools on another server. RightMind speaks it, so your own agent can ask for a multi-model analysis the same way you would on the website.

The endpoint is `/api/mcp` (Streamable HTTP). It takes one of your RightMind API keys as a Bearer token, and it gives the agent four tools:

| Tool | What it does | Cost |
|---|---|---|
| `rightmind_list_strategies` | The strategies, what each is good for, rough time and cost, the daily limits | Free |
| `rightmind_start_job` | Starts an analysis | **Paid** — runs on your OpenRouter key |
| `rightmind_get_job` | Status and progress, then the report when it's done | Free |
| `rightmind_list_jobs` | Your recent jobs | Free |

A minimal client config looks something like this (the exact shape depends on your client):

```json
{
  "mcpServers": {
    "rightmind": {
      "type": "http",
      "url": "https://your-host/api/mcp",
      "headers": { "Authorization": "Bearer rm_live_..." }
    }
  }
}
```

Things worth knowing:

- **Dragon is the default tier here**, not premium. The agent has to ask for `"premium"` by name
- **Jobs take minutes, tool calls don't get minutes.** `rightmind_start_job` waits up to 85 seconds, then hands back a `job_id`; the agent keeps calling `rightmind_get_job` (free) until the job is DONE or FAILED
- **A repeat doesn't pay twice.** The same strategy, tier and question again within 10 minutes, or while the first is still running, returns the same job. So an agent that timed out can safely ask again
- **Challenge an earlier report.** Pass `challenge_job_id` (one of your own finished jobs) and RightMind builds the question itself: here is the original question and the report, now prove or disprove its findings. Any `challenge` text you add becomes an extra instruction
- **Daily caps**, per account in any 24 hours: 10 jobs in total, at most 3 of them premium (`MCP_DAILY_JOB_LIMIT`, `MCP_DAILY_PREMIUM_LIMIT`). Jobs started on the website count towards both
- **20,000 characters** is the longest question through MCP or the API. An agent should send a distilled question, not a transcript. The website's form allows 200,000

There's also a plain REST API under `/api/v1` (`jobs`, `strategies`, `refine`) that takes the same keys.

### API keys

Create them in **Settings → Developer API Keys**. Each key starts `rm_live_` and is shown once, so copy it then. You choose its access when you create it:

- **Full access** can start jobs
- **Read only** can list strategies and read your jobs, and nothing else. Over MCP it only sees the three free tools; on the REST API anything that starts a job or spends money gets a 403

Access can't be changed afterwards. Revoke the key and make a new one.

## Architecture

```
src/
├── app/
│   ├── login/              # Magic link auth pages
│   ├── advisor/            # Dashboard, strategy pages, job viewer
│   │   ├── jobs/           # Job history (per-user)
│   │   ├── strategy/[id]/  # Strategy detail pages
│   │   └── why/            # Platform explainer & research
│   ├── api/
│   │   ├── auth/
│   │   │   ├── [...nextauth]/  # Auth.js route handler
│   │   │   └── demo/           # Instant demo login endpoint
│   │   ├── mcp/            # POST - MCP endpoint for other agents (API key)
│   │   ├── v1/             # REST API: jobs, strategies, refine (API key)
│   │   ├── assistant/      # Email surface of the assistant
│   │   └── advisor/
│   │       ├── submit/     # POST - create a new analysis job
│   │       ├── apikeys/    # GET, POST, DELETE - developer API keys
│   │       ├── jobs/       # GET - list jobs; GET [id] - job detail + SSE
│   │       ├── jobs/[id]/follow-up/   # POST - follow-up conversations
│   │       ├── jobs/[id]/pdf/         # GET - PDF export
│   │       ├── jobs/[id]/reasoning/   # GET - raw reasoning traces
│   │       ├── jobs/[id]/transcript/  # GET - full agent transcript
│   │       ├── refine/     # POST - AI-powered challenge refinement
│   │       └── strategies/ # GET - list available strategies
│   ├── providers.tsx       # SessionProvider wrapper
│   └── layout.tsx          # Root layout
├── lib/
│   ├── llm.ts              # OpenRouter API client (BYOK), retries, thinking effort
│   ├── model-tier.ts       # Premium or Dragon: which model a role runs on
│   ├── api-auth.ts         # API key check and scope (full / read)
│   ├── source-book.ts      # Numbers the pages advisors read, builds the sources list
│   ├── run-log.ts          # Notes added to a report (missing seat, cut-short answer)
│   ├── jobs/               # Shared job creation, guarded status writes, time limit
│   ├── mcp/                # MCP server: tools, job logic, report layout
│   ├── db.ts               # Prisma client singleton
│   ├── strategies.ts       # Strategy loader (markdown configs)
│   ├── types.ts            # Shared TypeScript types
│   ├── seed-demo.ts        # Demo fixture seeder
│   ├── demo-fixtures.json  # Pre-computed demo job results
│   └── orchestrators/      # Strategy execution engines
│       ├── parallel-aggregate.ts     # Consensus Board
│       ├── manager-worker.ts         # Deep Dive
│       ├── multi-round-consensus.ts  # Round Table
│       ├── sequential-debate.ts      # Stress Tester
│       └── all-angles.ts            # All Angles (meta)
├── components/
│   ├── StrategyDiagram.tsx  # Visual strategy workflow diagrams
│   └── flow/                # Live job view: click an agent to inspect its call
├── strategies/             # Strategy configs (markdown + frontmatter)
├── auth.ts                 # Auth.js config (magic link + Prisma adapter)
├── proxy.ts                # Route protection (Next.js 16 proxy)
└── generated/prisma/       # Prisma generated client (gitignored)
```

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start dev server (port 3000) |
| `npm run build` | Production build |
| `npm run start` | Start production server |
| `npm run lint` | Run ESLint |
| `npm test` | Run the test suite (Vitest; mocked, no network, free) |
| `npm run db:backup` | Backup SQLite database |
| `npm run check:models` | Check that every pinned model ID is still served on OpenRouter (free, no key) |

For looking after the roster (the procedure is in `.claude/skills/rightmind-model-revision/`):

| Script | Description |
|---|---|
| `scripts/ops/daily-model-check.sh` | The model check above, plus a count of panel seats dropped in the last 24 hours; emails if a model is dead or keeps dropping seats. Free |
| `scripts/ops/monthly-model-review.sh` | Runs the monthly roster review headless and emails its short answer. No OpenRouter spend; it does use Claude Code |
| `scripts/ops/send-alert.mjs` | Sends those emails through Resend |
| `scripts/ops/test-daily-model-check.sh` | Tests the daily check against fixtures. Free |
| `scripts/model-revision/privacy-check.mjs` | One tiny call per model to confirm it is served with data collection denied. **Costs money** (well under a cent a model) |
| `scripts/model-revision/blind-judge.mjs` | Blind pairwise judging of benchmark reports, each pair in both orders. **Costs money** (22 calls came to $0.61) |
| `scripts/model-revision/export-report.py` | Exports a benchmark job's report from a database backup. Refuses anything that isn't a benchmark question. Free |
| `scripts/model-revision/call-tokens.py` | Per-call token numbers for given jobs, numbers only. Free |

The two `scripts/ops` jobs are written for cron but nothing schedules them out of the box; `scripts/ops/README.md` has the lines to install.

## Tech stack

- **Framework**: Next.js 16 (App Router, Turbopack)
- **Auth**: Auth.js v5 (magic link + demo login)
- **Database**: SQLite + Prisma ORM
- **LLM Gateway**: OpenRouter (Claude, GPT, Gemini, DeepSeek, Grok)
- **PDF**: Puppeteer + Chromium (server-side)
- **Email**: Resend (production only)
- **Styling**: Vanilla CSS
