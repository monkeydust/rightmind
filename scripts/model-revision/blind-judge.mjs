#!/usr/bin/env node
/**
 * Blind pairwise judging of benchmark reports from two or more model setups.
 * Step 6 of the rightmind-model-revision skill.
 *
 * Reads   <dir>/<setup>-<strategy>-<jobid8>.md   as written by export-report.py
 * (<setup>: letters and digits, no hyphen) and <dir>/challenge.md, and asks one
 * judge model which of two reports of the same strategy is better on a fixed
 * rubric. Each pair is judged twice with the order swapped; a report "wins" a
 * pair only if it wins in both orders.
 *
 * Usage:   OPENROUTER_API_KEY=... node blind-judge.mjs <dir> [--same-models a,b]
 * Free:    node blind-judge.mjs <dir> --stats      (no key, no network)
 * Dry run: node blind-judge.mjs <dir> --dry-run    (no key, no network)
 *
 * --same-models a,b   setup a ran the same models as setup b (say, before a
 *                     code-only change). a is then paired only with b, and
 *                     that pair measures run-to-run noise. Two files with the
 *                     same setup name are always treated this way.
 *
 * JUDGE_MODEL (default below) must come from a lab that wrote none of the
 * reports being compared. Say in the write-up which model judged and why.
 *
 * Node 20, no dependencies. The key is read from the environment and is never
 * printed or written to a file. Results go to <dir>/judge-out/.
 *
 * Blinding: only the text under each file's "## Final report" heading is sent.
 * The judge sees "Report A" and "Report B"; file names, setup names and job ids
 * are not sent, and model and lab names in the text become "[model]".
 *
 * Spend: stops before a call when the money spent so far plus RESERVE_USD would
 * pass the cap (default $1.90; JUDGE_CAP_USD lowers it, never above $2.00).
 * A call already in flight cannot be stopped.
 */

import fs from "node:fs";
import path from "node:path";

const URL = "https://openrouter.ai/api/v1/chat/completions";
const JUDGE_MODEL = process.env.JUDGE_MODEL || "openai/gpt-6.2-sol";
const CAP_USD = Math.min(Number(process.env.JUDGE_CAP_USD) || 1.9, 2.0);
// Dearest call on the default judge: 12,288 output tokens at $10 per million,
// plus about 20,000 input at $2. Raise JUDGE_RESERVE_USD for a dearer judge.
const RESERVE_USD = Number(process.env.JUDGE_RESERVE_USD) || 0.17;
const MAX_TOKENS = 12288;
const TIMEOUT_MS = 10 * 60 * 1000;

const CRITERIA = ["specificity", "grounding", "consistency", "actionability", "blind_spots"];

const RUBRIC = `You are comparing two advisory reports written for the same client question. Judge only what is on the page.

Score each report from 1 (poor) to 5 (excellent) on:
- specificity: concrete figures, dates, thresholds and named options, as opposed to generalities.
- grounding: claims tied to the client's stated facts or to a cited source; no invented facts presented as known.
- consistency: the numbers, the reasoning and the final recommendation agree with each other.
- actionability: the client could act on it on Monday; steps are ordered, owned and have decision points.
- blind_spots: how few important issues it misses (5 means it misses nothing important).

Rules:
- Length is not quality. Do not reward a report for being longer or more confident.
- Formatting is not quality. Ignore headings, tables and emoji.
- If the two are equally good on a criterion, give equal scores. A tie overall is an acceptable answer.

Reply with one JSON object and nothing else:
{
  "scores": { "A": { "specificity": n, "grounding": n, "consistency": n, "actionability": n, "blind_spots": n },
              "B": { "specificity": n, "grounding": n, "consistency": n, "actionability": n, "blind_spots": n } },
  "better": "A" | "B" | "tie",
  "margin": "none" | "slight" | "clear",
  "recommendation": { "A": "go" | "no-go" | "conditional", "B": "go" | "no-go" | "conditional" },
  "same_recommendation": true | false,
  "why": "two or three sentences",
  "missed_by_A": ["issue", ...],
  "missed_by_B": ["issue", ...]
}`;

// Unambiguous brand and model names only. Ordinary words that are also model
// names (google, sol, neon, opus) are left alone: scrubbing "Google reviews"
// would change the report.
const MODEL_WORDS =
  /\b(anthropic|claude(?:[-\s](?:opus|sonnet|haiku|fable))?(?:[-\s][\d.]+)?|openai|chatgpt|gpt[-\s]?[\d.]+(?:[-\s](?:sol|terra|astra|luna))?(?:[-\s]pro)?|gemini(?:[-\s][\d.]+)?(?:[-\s](?:neon|hydrogen|carbon|argon|flash|pro))?(?:[-\s]lite)?|deepseek(?:[-\s][vr][\d.]+)?(?:[-\s](?:flash|pro))?(?:-\d+)?|grok(?:[-\s][\d.]+)?|kimi(?:[-\s]k[\d.]+)?|moonshot\w*|minimax(?:[-\s]m[\d.]+)?(?:[-\s]flash)?|tencent|hunyuan|hy[34]|xiaomi|mimo(?:[-\s]v[\d.]+)?(?:[-\s]pro)?|glm[-\s]?[\d.]*|zhipu|qwen[\w.-]*)\b/gi;

function scrub(text) {
  return text.replace(MODEL_WORDS, "[model]");
}

/** <setup>-<strategy>-<jobid8>.md */
function parseName(file) {
  const m = /^([a-z0-9]+)-(.+)-([0-9a-f]{8})\.md$/.exec(file);
  return m ? { file, setup: m[1], strategy: m[2], job: m[3] } : null;
}

/**
 * The exports open with the setup name, the job id and a table of the models
 * used. Only the text under "## Final report" is the report; the rest would
 * unblind the judge and is never sent or counted.
 */
function reportOnly(text) {
  const marker = "\n## Final report\n";
  const at = text.indexOf(marker);
  if (at === -1) throw new Error('an export has no "## Final report" heading; refusing to send its header to the judge');
  return text.slice(at + marker.length).trim();
}

function loadReports(dir) {
  return fs
    .readdirSync(dir)
    .map(parseName)
    .filter(Boolean)
    .map((r) => ({ ...r, text: reportOnly(fs.readFileSync(path.join(dir, r.file), "utf8")) }))
    .sort((a, b) => a.file.localeCompare(b.file));
}

/** Free measures of each report. A "source" is a link or a bracketed citation. */
function stats(report) {
  const t = report.text;
  const words = (t.match(/\S+/g) || []).length;
  const links = (t.match(/https?:\/\/[^\s)\]]+/g) || []).length;
  const cites = (t.match(/\[\d+\]/g) || []).length;
  const money = (t.match(/[£$€]\s?\d[\d,.]*\s?(k|m|bn|million|thousand)?/gi) || []).length;
  const percents = (t.match(/\d+(\.\d+)?\s?%/g) || []).length;
  return { file: report.file, chars: t.length, words, links, bracket_citations: cites, money_figures: money, percentages: percents };
}

/**
 * Pairs per strategy. Pairs of the same models go first: they measure
 * run-to-run noise, and a cap that stops early should lose them last.
 */
function makePairs(reports, sameModelSetups) {
  const byStrategy = new Map();
  for (const r of reports) byStrategy.set(r.strategy, [...(byStrategy.get(r.strategy) || []), r]);
  const [twin, twinOf] = sameModelSetups;
  const sameModels = (a, b) => a.setup === b.setup || (twin && [a.setup, b.setup].sort().join() === [twin, twinOf].sort().join());
  const pairs = [];
  for (const [strategy, list] of byStrategy) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const involvesTwin = twin && (list[i].setup === twin || list[j].setup === twin);
        if (involvesTwin && !sameModels(list[i], list[j])) continue;
        pairs.push({ strategy, x: list[i], y: list[j], rank: sameModels(list[i], list[j]) ? 0 : 1 });
      }
    }
  }
  return pairs.sort((p, q) => p.rank - q.rank || p.strategy.localeCompare(q.strategy));
}

function requestBody(challenge, first, second) {
  return {
    model: JUDGE_MODEL,
    messages: [
      { role: "system", content: RUBRIC },
      {
        role: "user",
        content:
          `# Client question\n${challenge}\n\n` +
          `# Report A\n${scrub(first.text)}\n\n# End of Report A\n\n` +
          `# Report B\n${scrub(second.text)}\n\n# End of Report B`,
      },
    ],
    max_tokens: MAX_TOKENS,
    provider: { data_collection: "deny", require_parameters: true },
    response_format: { type: "json_object" },
    reasoning: { effort: "high", exclude: true },
  };
}

function parseVerdict(content) {
  try {
    const v = JSON.parse(content.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, ""));
    return ["A", "B", "tie"].includes(v.better) ? v : null;
  } catch {
    return null;
  }
}

const total = (scores) => CRITERIA.reduce((sum, c) => sum + (Number(scores?.[c]) || 0), 0);

async function judge(key, body) {
  const started = Date.now();
  const res = await fetch(URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { unparsed: text.slice(0, 5000) };
  }
  return { status: res.status, data, seconds: Math.round((Date.now() - started) / 1000) };
}

async function main() {
  const args = process.argv.slice(2);
  const sameAt = args.indexOf("--same-models");
  const sameModelSetups = sameAt === -1 ? [] : (args[sameAt + 1] || "").split(",");
  if (sameAt !== -1 && sameModelSetups.length !== 2) {
    console.error("--same-models takes two setup names: a,b");
    return 2;
  }
  const dir = args.find((a, i) => !a.startsWith("--") && (sameAt === -1 || i !== sameAt + 1));
  if (!dir) {
    console.error("Usage: node blind-judge.mjs <dir> [--stats | --dry-run] [--same-models a,b]");
    return 2;
  }
  const reports = loadReports(dir);
  if (reports.length === 0) {
    console.error(`No <setup>-<strategy>-<jobid8>.md files in ${dir}`);
    return 2;
  }
  const challengeFile = path.join(dir, "challenge.md");
  if (!fs.existsSync(challengeFile)) {
    console.error(`${challengeFile} is missing: copy the benchmark file there, so the judge sees the question that was asked.`);
    return 2;
  }
  const challenge = fs.readFileSync(challengeFile, "utf8").trim();
  const pairs = makePairs(reports, sameModelSetups);

  if (args.includes("--stats")) {
    console.log(JSON.stringify(reports.map(stats), null, 2));
    return 0;
  }
  if (args.includes("--dry-run")) {
    console.log(`judge ${JUDGE_MODEL}; cap $${CAP_USD.toFixed(2)}; reserve per call $${RESERVE_USD.toFixed(2)}`);
    console.log(`challenge: challenge.md (${challenge.length} chars)`);
    for (const p of pairs) {
      const body = requestBody(challenge, p.x, p.y);
      const hits = (p.x.text.match(MODEL_WORDS) || []).length + (p.y.text.match(MODEL_WORDS) || []).length;
      console.log(`${p.strategy}: ${p.x.file} vs ${p.y.file}  (2 calls, about ${body.messages[1].content.length} chars each, ${hits} model words scrubbed)`);
    }
    console.log(`${pairs.length} pairs, ${pairs.length * 2} calls`);
    return 0;
  }

  const key = process.env.OPENROUTER_API_KEY;
  if (!key) {
    console.error("OPENROUTER_API_KEY is not set.");
    return 2;
  }
  const outDir = path.join(dir, "judge-out");
  fs.mkdirSync(outDir, { recursive: true });

  let spent = 0;
  let calls = 0;
  let stopped = "all pairs judged";
  const summary = [];

  outer: for (const p of pairs) {
    const rounds = [];
    // Order 1 shows x as A; order 2 shows y as A.
    for (const [first, second] of [[p.x, p.y], [p.y, p.x]]) {
      if (spent + RESERVE_USD > CAP_USD) {
        stopped = `stopped before ${p.strategy} ${p.x.file} vs ${p.y.file}: $${spent.toFixed(4)} spent, cap $${CAP_USD.toFixed(2)}`;
        break outer;
      }
      const body = requestBody(challenge, first, second);
      let result;
      try {
        result = await judge(key, body);
      } catch (err) {
        result = { status: 0, data: { error: err instanceof Error ? err.message : String(err) }, seconds: 0 };
      }
      calls++;
      const choice = result.data?.choices?.[0];
      const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
      const verdict = parseVerdict(content);
      const cost = result.data?.usage?.cost;
      // Translate the judge's A/B back to the files.
      const winner = !verdict ? null : verdict.better === "tie" ? "tie" : verdict.better === "A" ? first.file : second.file;
      rounds.push({
        shown_as_A: first.file,
        shown_as_B: second.file,
        status: result.status,
        finish_reason: choice?.finish_reason,
        provider: result.data?.provider,
        cost,
        seconds: result.seconds,
        winner,
        margin: verdict?.margin,
        totals: verdict ? { [first.file]: total(verdict.scores?.A), [second.file]: total(verdict.scores?.B) } : null,
        verdict,
        raw: verdict ? undefined : result.data,
      });
      console.log(
        `${p.strategy}  A=${first.file}  B=${second.file}  -> ${winner ?? "NO VERDICT"}` +
          `${verdict ? ` (${verdict.margin}; A ${total(verdict.scores?.A)}, B ${total(verdict.scores?.B)} of 25; same recommendation: ${verdict.same_recommendation})` : ` http=${result.status} finish=${choice?.finish_reason ?? "-"}`}` +
          `  ${typeof cost === "number" ? "$" + cost.toFixed(4) : "no cost"}  ${result.seconds}s`
      );
      if (result.status === 200 && typeof cost !== "number") {
        stopped = "stopped: a response carried no usage.cost, so spend cannot be tracked";
        summary.push({ strategy: p.strategy, x: p.x.file, y: p.y.file, rounds });
        break outer;
      }
      if (typeof cost === "number") spent += cost;
    }
    const winners = rounds.map((r) => r.winner);
    const agreed =
      winners.length === 2 && winners[0] && winners[0] === winners[1]
        ? winners[0]
        : winners.length === 2 && winners.every(Boolean)
          ? "no reliable difference (the verdict changed with the order)"
          : "incomplete";
    summary.push({ strategy: p.strategy, x: p.x.file, y: p.y.file, same_models: p.rank === 0, result: agreed, rounds });
    console.log(`  => ${p.x.file} vs ${p.y.file}: ${agreed}`);
  }

  fs.writeFileSync(
    path.join(outDir, "verdicts.json"),
    JSON.stringify({ judge: JUDGE_MODEL, spent, calls, stopped, pairs: summary }, null, 2)
  );
  console.log(`TOTAL $${spent.toFixed(4)} over ${calls} calls; ${stopped}`);
  return 0;
}

process.exit(await main());
