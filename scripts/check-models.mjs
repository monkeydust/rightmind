/**
 * Checks that every model ID the app can call is still served on OpenRouter.
 *
 * Reads the IDs from the source (strategy frontmatter, FILE_MODEL_SWAPS, and
 * callModel() call sites), then asks OpenRouter's public endpoints API about
 * each one. No API key, no completion calls.
 *
 * Run: npm run check:models
 * Without Node on the host:
 *   docker run --rm -v "$PWD":/app:ro -w /app node:20-bookworm node scripts/check-models.mjs
 *
 * Prints one line per model ID. Exit code:
 *   0  every ID is served
 *   1  at least one ID is dead (not found, no endpoints, or no endpoint can serve its JSON calls)
 *   2  warnings only (single provider)
 *   3  could not check (OpenRouter unreachable, or an ID could not be read from source)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const API = "https://openrouter.ai/api/v1/models";
const MODEL_ID = /^~?[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._:-]*$/i;
const RETRY_DELAYS_MS = [500, 1500];

export const EXIT = { OK: 0, DEAD: 1, WARN: 2, UNCHECKED: 3 };

/**
 * The parameters callModel() sends on a JSON call. It also sets
 * provider.require_parameters there, so OpenRouter only routes to an endpoint
 * that lists all of them. A test compares this list with the real request.
 */
export const JSON_CALL_PARAMS = ["response_format", "max_tokens", "reasoning"];

// ─── Collect IDs from source ────────────────────────────────────────────────

/**
 * Which strategy roles send response_format. Mirrors the orchestrators:
 * Round Table agents from round 2, the Deep Dive manager, the All Angles judge.
 */
function roleNeedsJson(workflow, maxRounds, section, role) {
  if (workflow === "multi_round_consensus") return section === "agents" && maxRounds > 1;
  if (workflow === "manager_worker") return role === "Manager";
  if (workflow === "all_angles") return section === "judge";
  return false;
}

function unquote(value) {
  return value.trim().replace(/^["']|["']$/g, "");
}

function collectStrategies(root, uses) {
  const dir = path.join(root, "src", "strategies");
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const file = path.posix.join("src/strategies", name);
    const lines = fs.readFileSync(path.join(dir, name), "utf-8").split("\n");
    if (lines[0].trim() !== "---") continue;
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
    const front = lines.slice(1, end === -1 ? lines.length : end);

    let id = name.replace(/\.md$/, "");
    let workflow = "";
    let maxRounds = 3;
    let section = "";
    let role = "";
    const found = [];

    front.forEach((text, idx) => {
      const top = text.match(/^(\w+):\s*(.*)$/);
      if (top) {
        const [, key, value] = top;
        if (key === "id") id = unquote(value);
        else if (key === "workflow") workflow = unquote(value);
        else if (key === "maxRounds") maxRounds = Number(value) || maxRounds;
        section = key === "agents" || key === "judge" ? key : "";
        return;
      }
      if (!section) return;
      const pair = text.match(/^\s+(?:-\s+)?(role|model|dragonModel):\s*(\S.*)$/);
      if (!pair) return;
      const value = unquote(pair[2]);
      if (pair[1] === "role") role = value;
      else if (MODEL_ID.test(value)) {
        const tier = pair[1] === "model" ? "premium" : "dragon";
        found.push({ id: value, file, line: idx + 2, section, role, tier });
      }
    });

    for (const f of found) {
      uses.push({
        id: f.id,
        file: f.file,
        line: f.line,
        where: `${id}: ${f.role} (${f.tier})`,
        needsJson: roleNeedsJson(workflow, maxRounds, f.section, f.role),
      });
    }
  }
}

function collectFileSwaps(root, uses, problems) {
  const file = "src/lib/llm.ts";
  const lines = fs.readFileSync(path.join(root, file), "utf-8").split("\n");
  const start = lines.findIndex((l) => /\bFILE_MODEL_SWAPS\b.*=/.test(l));
  if (start === -1) {
    problems.push({ file, line: 1, message: "FILE_MODEL_SWAPS not found" });
    return;
  }
  const pinned = new Map();
  for (const u of uses) pinned.set(u.id, pinned.get(u.id) || u.needsJson);

  for (let i = start; i < lines.length; i++) {
    if (i > start && /^\};?\s*$/.test(lines[i])) break;
    const pair = lines[i].match(/["']([^"']+)["']\s*:\s*["']([^"']+)["']/);
    if (!pair || !MODEL_ID.test(pair[1]) || !MODEL_ID.test(pair[2])) continue;
    const [, from, to] = pair;
    // A swap whose source model is pinned nowhere can never run.
    if (!pinned.has(from)) continue;
    uses.push({
      id: to,
      file,
      line: i + 1,
      where: `file swap for ${from}`,
      needsJson: pinned.get(from),
    });
  }
}

function sourceFiles(root) {
  const src = path.join(root, "src");
  return fs
    .readdirSync(src, { recursive: true })
    .map((f) => String(f).split(path.sep).join("/"))
    .filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__/") && !/\.test\.tsx?$/.test(f))
    .sort()
    .map((f) => `src/${f}`);
}

/** The first argument of a call, given the index just past its opening parenthesis. */
function firstArgument(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) {
      if (depth === 0) return text.slice(open, i);
      depth--;
    } else if (ch === "," && depth === 0) return text.slice(open, i);
  }
  return text.slice(open);
}

/**
 * Models passed to callModel() as a literal, or through upper-case constants
 * declared in the same file (alone, or inside a call such as pickTierModel).
 */
function collectCallSites(root, uses, problems) {
  for (const file of sourceFiles(root)) {
    const text = fs.readFileSync(path.join(root, file), "utf-8");
    if (!text.includes("callModel(")) continue;

    for (const call of text.matchAll(/(function\s+)?\bcallModel\(/g)) {
      if (call[1]) continue;
      const arg = firstArgument(text, call.index + call[0].length).trim();
      const line = text.slice(0, call.index).split("\n").length;
      const callText = text.slice(call.index, text.indexOf(");", call.index) + 1 || undefined);
      const needsJson = /\bjson:\s*true\b/.test(callText);
      const where = file.replace(/^src\/app\/api\//, "").replace(/\/route\.ts$/, "");

      const found = [];
      const literal = arg.match(/^["'`]([^"'`]+)["'`]$/);
      if (literal) found.push({ name: arg, id: literal[1] });
      else {
        for (const [name] of arg.matchAll(/\b[A-Z][A-Z0-9_]+\b/g)) {
          const decl = text.match(new RegExp(`\\bconst\\s+${name}\\s*(?::\\s*string\\s*)?=\\s*["'\`]([^"'\`]+)["'\`]`));
          if (decl) found.push({ name, id: decl[1] });
          else problems.push({ file, line, message: `callModel(${name}): no string constant ${name} in this file` });
        }
      }
      // Neither a literal nor a constant: resolved at run time from strategy config.

      for (const { name, id } of found) {
        if (!MODEL_ID.test(id)) {
          problems.push({ file, line, message: `callModel(${name}): "${id}" is not a model ID` });
          continue;
        }
        uses.push({ id, file, line, where, needsJson });
      }
    }
  }
}

/**
 * Every model ID in use, with where it is pinned.
 * @returns {{ models: { id: string, needsJson: boolean, uses: { file: string, line: number, where: string, needsJson: boolean }[] }[], problems: { file: string, line: number, message: string }[] }}
 */
export function collectModelIds(root) {
  const uses = [];
  const problems = [];
  collectStrategies(root, uses);
  collectFileSwaps(root, uses, problems);
  collectCallSites(root, uses, problems);

  const byId = new Map();
  for (const { id, ...use } of uses) {
    const model = byId.get(id) || { id, needsJson: false, uses: [] };
    model.uses.push(use);
    model.needsJson = model.needsJson || use.needsJson;
    byId.set(id, model);
  }
  const models = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  return { models, problems };
}

// ─── Ask OpenRouter ─────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @returns {Promise<{ status: "found", endpoints: { provider_name?: string, supported_parameters?: string[] }[] } | { status: "missing" } | { status: "error", detail: string }>}
 */
export async function fetchEndpoints(id, { fetchImpl = fetch, delaysMs = RETRY_DELAYS_MS, timeoutMs = 15000 } = {}) {
  let detail = "";
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    if (attempt > 0) await sleep(delaysMs[attempt - 1]);
    try {
      const res = await fetchImpl(`${API}/${encodeURI(id)}/endpoints`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) return { status: "missing" };
      if (!res.ok) {
        detail = `HTTP ${res.status}`;
        continue;
      }
      const body = await res.json();
      const endpoints = body?.data?.endpoints;
      if (!Array.isArray(endpoints)) {
        detail = "unexpected response shape";
        continue;
      }
      return { status: "found", endpoints };
    } catch (err) {
      detail = err instanceof Error ? err.message : String(err);
    }
  }
  return { status: "error", detail: `${detail} (${delaysMs.length + 1} attempts)` };
}

// ─── Judge and report ───────────────────────────────────────────────────────

/** @returns {{ level: "OK" | "WARN" | "DEAD" | "ERROR", line: string }} */
export function assess(model, result, width = 0) {
  const places = model.uses.map((u) => `${u.file}:${u.line}`).join(", ");
  const uses = `${model.uses.length} ${model.uses.length === 1 ? "use" : "uses"}`;
  const row = (level, text) => ({ level, line: `${level.padEnd(5)} ${model.id.padEnd(width)}  ${text}` });

  if (result.status === "error") return row("ERROR", `could not check: ${result.detail}; ${uses}`);
  if (result.status === "missing") return row("DEAD", `not found on OpenRouter; ${uses}: ${places}`);
  if (result.endpoints.length === 0) return row("DEAD", `0 endpoints; ${uses}: ${places}`);

  const endpoints = result.endpoints;
  const providersOf = (list) => [...new Set(list.map((e) => e.provider_name || "unknown"))];
  const providers = providersOf(endpoints);
  const jsonEndpoints = endpoints.filter((e) =>
    JSON_CALL_PARAMS.every((p) => (e.supported_parameters || []).includes(p))
  );
  const json = jsonEndpoints.length;
  const facts =
    `${endpoints.length} ${endpoints.length === 1 ? "endpoint" : "endpoints"}, ` +
    `${providers.length} ${providers.length === 1 ? "provider" : "providers"}, ` +
    `json ${json}/${endpoints.length}${model.needsJson ? " (needed)" : ""}, ${uses}`;

  if (model.needsJson && json === 0) {
    return row("DEAD", `${facts}; no endpoint can serve a JSON call (${JSON_CALL_PARAMS.join(", ")}): ${places}`);
  }

  const warnings = [];
  if (providers.length === 1) warnings.push(`single provider (${providers[0]})`);
  else if (model.needsJson && providersOf(jsonEndpoints).length === 1) {
    warnings.push(`single provider for JSON calls (${providersOf(jsonEndpoints)[0]})`);
  }
  if (warnings.length === 0) return row("OK", facts);
  return row("WARN", `${facts}; ${warnings.join("; ")}: ${places}`);
}

export function exitCode(levels, problemCount = 0) {
  if (levels.includes("DEAD")) return EXIT.DEAD;
  if (levels.includes("ERROR") || problemCount > 0) return EXIT.UNCHECKED;
  if (levels.includes("WARN")) return EXIT.WARN;
  return EXIT.OK;
}

/** @returns {Promise<{ lines: string[], code: number, summary: string }>} */
export async function run(root, options = {}) {
  const { models, problems } = collectModelIds(root);
  const width = Math.max(0, ...models.map((m) => m.id.length));
  const lines = [];
  const levels = [];

  for (const model of models) {
    const verdict = assess(model, await fetchEndpoints(model.id, options), width);
    levels.push(verdict.level);
    lines.push(verdict.line);
  }
  const unread = problems.map((p) => `ERROR ${p.file}:${p.line}  ${p.message}`);
  if (models.length === 0 && unread.length === 0) unread.push("ERROR no model IDs found in source");
  lines.push(...unread);

  const count = (level) => levels.filter((l) => l === level).length;
  const summary =
    `${models.length} models: ${count("OK")} ok, ${count("WARN")} warn, ${count("DEAD")} dead, ` +
    `${count("ERROR") + unread.length} not checked`;
  return { lines, code: exitCode(levels, unread.length), summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { lines, code, summary } = await run(root);
  for (const line of lines) console.log(line);
  console.error(summary);
  process.exit(code);
}
