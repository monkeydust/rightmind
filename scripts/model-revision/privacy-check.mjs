#!/usr/bin/env node
/**
 * Are these models served to us at all? Step 2 of the rightmind-model-revision
 * skill.
 *
 * The app sends `provider: { data_collection: "deny" }` on every call. A model
 * whose providers all fail that filter cannot be used, and no free check shows
 * it. This makes one tiny call per model ("reply OK"), with the same fields
 * callModel sends, no web search and no user data.
 *
 * Usage:   OPENROUTER_API_KEY=... node privacy-check.mjs <out-dir> SPEC [SPEC ...]
 * Dry run: node privacy-check.mjs --dry-run SPEC [SPEC ...]     (no key, no network)
 *
 * SPEC is  <model-id>[@effort][:json][:budget]
 *   @effort   send reasoning.effort (none, minimal, low, medium, high). Use the
 *             level MODEL_EFFORT will send. Without it no reasoning field is sent.
 *   :json     also call it in JSON mode with require_parameters, as JSON seats do.
 *   :budget   also call it with reasoning.max_tokens 1024, to learn whether a
 *             fixed thinking budget is accepted.
 * Example: anthropic/claude-fable-5.2@high:json google/gemini-4-neon@high:budget
 *
 * Node 20, no dependencies. The key is read from the environment and is never
 * printed or written to a file.
 *
 * Spend: stops before a call when the money spent so far plus RESERVE_USD would
 * pass the cap (default $0.45; CHECK_CAP_USD lowers it, never above $0.50).
 * RESERVE_USD assumes output at no more than $40 per million tokens; raise
 * CHECK_RESERVE_USD for a dearer model. A call in flight cannot be stopped.
 */

import fs from "node:fs";
import path from "node:path";

const URL = "https://openrouter.ai/api/v1/chat/completions";
const CAP_USD = Math.min(Number(process.env.CHECK_CAP_USD) || 0.45, 0.5);
const MAX_TOKENS = 2048;
// 2,048 output tokens at $40 per million is $0.082.
const RESERVE_USD = Number(process.env.CHECK_RESERVE_USD) || 0.09;
const TIMEOUT_MS = 3 * 60 * 1000;
const EFFORTS = ["none", "minimal", "low", "medium", "high"];

const TEXT_PROMPT = "Reply with the single word OK.";
const JSON_PROMPT = 'Reply with the JSON object {"ok": true} and nothing else.';

/** "<model>[@effort][:json][:budget]" -> the calls to make for it. */
function parseSpec(spec) {
  const [head, ...flags] = spec.split(":");
  const [model, effort] = head.split("@");
  if (!/^[\w.-]+\/[\w.-]+$/.test(model)) throw new Error(`"${spec}": "${model}" is not a model id`);
  if (effort !== undefined && !EFFORTS.includes(effort)) {
    throw new Error(`"${spec}": effort must be one of ${EFFORTS.join(", ")}`);
  }
  const unknown = flags.filter((f) => f !== "json" && f !== "budget");
  if (unknown.length) throw new Error(`"${spec}": unknown flag ${unknown.join(", ")}`);

  // With thinking off there is no trace to leave out, as in callModel.
  const reasoning = effort === undefined ? undefined : effort === "none" ? { effort } : { effort, exclude: true };
  const runs = [{ model, kind: "text", reasoning, why: "served through the privacy filter?" }];
  if (flags.includes("json")) runs.push({ model, kind: "json", reasoning, why: "JSON mode with require_parameters" });
  if (flags.includes("budget")) {
    runs.push({
      model,
      kind: "text",
      reasoning: { max_tokens: 1024, exclude: true },
      budget: true,
      why: "is a fixed thinking budget accepted?",
    });
  }
  return runs;
}

/**
 * The plain text calls go first: they answer the main question for every
 * model before a cap can stop the run.
 */
function nameRuns(runs) {
  const ordered = [
    ...runs.filter((r) => r.kind === "text" && !r.budget),
    ...runs.filter((r) => r.kind === "json"),
    ...runs.filter((r) => r.budget),
  ];
  return ordered.map((run, i) => ({
    ...run,
    name: `${String(i + 1).padStart(2, "0")}-${run.model.replace(/[^\w.]+/g, "_")}-${run.budget ? "budget" : run.kind}`,
  }));
}

// The same fields callModel sends, without web search.
function requestBody(run) {
  const json = run.kind === "json";
  return {
    model: run.model,
    messages: [{ role: "user", content: json ? JSON_PROMPT : TEXT_PROMPT }],
    max_tokens: MAX_TOKENS,
    provider: { data_collection: "deny", ...(json ? { require_parameters: true } : {}) },
    ...(json ? { response_format: { type: "json_object" } } : { temperature: 0.7 }),
    ...(run.reasoning ? { reasoning: run.reasoning } : {}),
  };
}

function verdict(run, status, data) {
  const choice = data?.choices?.[0];
  const content = typeof choice?.message?.content === "string" ? choice.message.content.trim() : "";
  if (status !== 200 || data?.error) return "FAIL";
  if (choice?.finish_reason !== "stop" || !content) return "FAIL";
  if (run.kind === "json") {
    try {
      JSON.parse(content.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, ""));
    } catch {
      return "FAIL (not JSON)";
    }
  }
  return "PASS";
}

function summarise(run, status, seconds, data) {
  const choice = data?.choices?.[0];
  const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
  const usage = data?.usage ?? {};
  const fields = [
    verdict(run, status, data),
    `http=${status}`,
    `finish=${choice?.finish_reason ?? "-"}`,
    `provider=${data?.provider ?? "-"}`,
    `served=${data?.model ?? "-"}`,
    `in=${usage.prompt_tokens ?? "-"}`,
    `out=${usage.completion_tokens ?? "-"}`,
    `reasoning=${usage.completion_tokens_details?.reasoning_tokens ?? "-"}`,
    `cost=${typeof usage.cost === "number" ? "$" + usage.cost.toFixed(5) : "-"}`,
    `${seconds}s`,
  ];
  const lines = [`${run.name.padEnd(44)} ${fields.join("  ")}`];
  if (data?.error) lines.push(`  error: ${JSON.stringify(data.error).slice(0, 400)}`);
  if (content) lines.push(`  content: ${JSON.stringify(content.slice(0, 120))}`);
  return lines.join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const rest = args.filter((a) => !a.startsWith("--"));
  const outDir = dryRun ? null : rest.shift();
  if (rest.length === 0 || (!dryRun && !outDir)) {
    console.error(
      "Usage: node privacy-check.mjs <out-dir> SPEC [SPEC ...]   |   node privacy-check.mjs --dry-run SPEC [SPEC ...]"
    );
    return 2;
  }

  let runs;
  try {
    runs = nameRuns(rest.flatMap(parseSpec));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (dryRun) {
    for (const run of runs) console.log(`${run.name}: ${run.why}\n  ${JSON.stringify(requestBody(run))}`);
    console.log(`${runs.length} calls; cap $${CAP_USD.toFixed(2)}, reserve per call $${RESERVE_USD.toFixed(2)}`);
    return 0;
  }

  const key = process.env.OPENROUTER_API_KEY;
  if (!key) {
    console.error("OPENROUTER_API_KEY is not set.");
    return 2;
  }
  fs.mkdirSync(outDir, { recursive: true });

  let spent = 0;
  let done = 0;
  let failed = 0;
  let stopped = "all runs made";

  for (const run of runs) {
    if (spent + RESERVE_USD > CAP_USD) {
      stopped = `stopped before ${run.name}: $${spent.toFixed(4)} spent, cap $${CAP_USD.toFixed(2)}`;
      break;
    }
    const body = requestBody(run);
    const started = Date.now();
    let status = 0;
    let data = null;
    let failure = null;
    try {
      const res = await fetch(URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      const text = await res.text();
      try {
        data = JSON.parse(text);
      } catch {
        data = { unparsed: text.slice(0, 5000) };
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    done++;

    fs.writeFileSync(
      path.join(outDir, `${run.name}.json`),
      JSON.stringify({ run: run.name, why: run.why, request: body, status, seconds, failure, response: data }, null, 2)
    );

    if (failure) {
      failed++;
      console.log(`${run.name.padEnd(44)} request failed: ${failure}  ${seconds}s`);
      continue;
    }
    console.log(summarise(run, status, seconds, data));
    // A refused fixed budget is an answer, not a failure of the model.
    if (!run.budget && verdict(run, status, data) !== "PASS") failed++;

    const cost = data?.usage?.cost;
    if (status === 200 && !data?.error && typeof cost !== "number") {
      stopped = `stopped after ${run.name}: the response carried no usage.cost, so spend cannot be tracked`;
      break;
    }
    if (typeof cost === "number") spent += cost;
  }

  console.log(`TOTAL $${spent.toFixed(4)} over ${done} of ${runs.length} calls; ${failed} failed; ${stopped}`);
  return failed > 0 || done < runs.length ? 1 : 0;
}

process.exit(await main());
