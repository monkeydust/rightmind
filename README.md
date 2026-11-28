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

**4. Follow up** - Read the report, then ask follow-up questions. Want to drill into something specific? Challenge a conclusion? Follow-ups are answered by a single model (`google/gemini-4-hydrogen`, or `deepseek/deepseek-v4.1-flash-1017` on a Dragon job) that sees your original challenge, the report and every earlier follow-up. They don't re-run the multi-agent panel.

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

Models are pinned per role in `src/strategies/*.md` — change them there, no code required. Current roster (refreshed 2026-11-28; run `npm run check:models` to confirm every ID is still served):

| Strategy | Agents | Judge |
|---|---|---|
| 🏛️ Consensus Board | Risk `claude-opus-5.5` · Growth `gpt-6.2-sol` · Ops `gemini-4-hydrogen` · Technical `deepseek-v4.1-flash-1017` · Second-Order Effects `grok-4.3` | `claude-opus-5.5` |
| 🔬 Deep Dive | Manager `gpt-6.2-sol` · Workers `gemini-4-hydrogen` | `gpt-6.2-sol` |
| ⚔️ Stress Tester | Proposer `claude-opus-5.5` · Devil's Advocate `gemini-4-neon` · Refiner `claude-opus-5.5` | `gpt-6.2-sol` |
| 🤝 Round Table | Market `gpt-6.2-sol` · Financial `claude-opus-5.5` · Industry `gemini-4-hydrogen` · Human Factors `deepseek-v4.1-flash-1017` · Contrarian `grok-4.3` | `claude-opus-5.5` |
| 🔮 All Angles | *(runs the four above)* | Meta-Judge `claude-opus-5.5` |

### 🐉 Dragon mode — the same panel, ~14× cheaper

Tick **Dragon** on the submit bar and the whole panel switches to a cheaper roster of open-weight models. Same strategies, same prompts, same structure — different labs.

| | Premium | Dragon |
|---|---:|---:|
| Consensus Board | $0.90 / 8 min | **$0.06 / 4.5 min** |
| All Angles | ~$3.60 | **$0.53** |

Measured on the identical challenge on 2026-07-30, not estimated. Both rosters were refreshed on 2026-11-28 and have not been re-measured. Dragon came out **14× cheaper and nearly 2× faster** — the cheaper models also think and search less, so they burn far fewer tokens.

Dragon keeps the same kind of diversity, because it is still six independent labs: **DeepSeek**, **MiniMax**, **Tencent**, **Xiaomi**, **Moonshot**, and **Zhipu**. It's arguably the sharper test of the whole premise — if a heterogeneous panel of cheap models beats one expensive model, that's the strongest version of the claim. That test hasn't been run yet: the cost and speed above are measured, but Dragon's report quality hasn't been formally compared with the premium roster.

Jobs are labelled with a 🐉 DRAGON badge so you always know which roster produced a report. Worth knowing: these models are served by their respective labs' providers, which may matter if you have data-residency or procurement constraints.

### What it actually costs

A measured Consensus Board run on the previous roster (2026-07-30; 5 agents + judge, a real strategy question) came to **$0.90 and 8 minutes** — 112k tokens. Worth knowing where that goes: the two Claude Opus 5 calls were **95% of the bill**. Opus 5 thinks by default and searches the web hard, so on the same prompt it pulled 21k input tokens where Gemini pulled 321. The current roster has not been measured: Opus 5.5 lists 20% cheaper, and judges no longer search the web.

If that's too rich, the levers are in `src/strategies/*.md` and `src/lib/llm.ts`: swap Opus 5.5 for `claude-sonnet-5.5`, lower a model's thinking effort (`MODEL_EFFORT` in `llm.ts`), or set `webSearch: false` on roles that don't need live data. Cost and latency estimates shown in the UI are measured for Consensus Board and extrapolated for the rest — treat the others as rough.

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
- Falls back to the server's `OPENROUTER_API_KEY` if no user key is set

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
│   │   └── advisor/
│   │       ├── submit/     # POST - create a new analysis job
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
│   ├── llm.ts              # OpenRouter API client (BYOK)
│   ├── db.ts               # Prisma client singleton
│   ├── strategies.ts       # Strategy loader (markdown configs)
│   ├── types.ts            # Shared TypeScript types
│   ├── seed-demo.ts        # Demo fixture seeder
│   ├── demo-fixtures.json  # Pre-computed demo job results
│   └── orchestrators/      # Strategy execution engines
│       ├── multi-round-consensus.ts  # Consensus Board
│       ├── manager-worker.ts         # Deep Dive
│       ├── parallel-aggregate.ts     # Round Table
│       ├── sequential-debate.ts      # Stress Tester
│       └── all-angles.ts            # All Angles (meta)
├── components/
│   └── StrategyDiagram.tsx  # Visual strategy workflow diagrams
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
| `npm run db:backup` | Backup SQLite database |
| `npm run check:models` | Check that every pinned model ID is still served on OpenRouter (free, no key) |

## Tech stack

- **Framework**: Next.js 16 (App Router, Turbopack)
- **Auth**: Auth.js v5 (magic link + demo login)
- **Database**: SQLite + Prisma ORM
- **LLM Gateway**: OpenRouter (Claude, GPT, Gemini, DeepSeek, Grok)
- **PDF**: Puppeteer + Chromium (server-side)
- **Email**: Resend (production only)
- **Styling**: Vanilla CSS
