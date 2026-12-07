// One headless claude -p run with structured output and a streamed trace.
import { spawn } from "node:child_process";
import readline from "node:readline";
import { toolSummary } from "./emitter.js";

// Exact command names, so a prefix such as "ls" cannot admit "lsof" or "cat" admit "catch".
export const READ_ONLY_TOOLS = [
  "Read", "Grep", "Glob", "Agent",
  "Bash(git log*)", "Bash(git diff*)", "Bash(git show*)",
  "Bash(git blame*)", "Bash(git grep*)", "Bash(git status*)",
  "Bash(ls)", "Bash(ls *)", "Bash(wc *)", "Bash(cat *)", "Bash(head *)", "Bash(tail *)",
];

/**
 * Tools for the opt-in prove pass (--prove) only. The prover writes a test into its own worktree and runs it,
 * so it needs a shell and file writes. Every other run keeps READ_ONLY_TOOLS.
 */
export const PROVE_TOOLS = ["Read", "Grep", "Glob", "Write", "Edit", "Bash"];

/** Turns the model must not exceed when asked to wrap up after hitting the turn cap. */
export const WRAP_UP_TURNS = 8;
const WRAP_UP_PROMPT = "You have used every exploration turn you were given. Stop reading and return the structured result now, " +
  "from what you have already established. Report only what you verified; put anything half-checked in `notes` " +
  "or leave it out.";

/**
 * Translate one stream-json event into trace events. Pure, so it can be tested.
 * @returns {{trace: Array<{kind: string, msg: string}>, result: object|null, sessionId: string|null}}
 */
export function classifyEvent(ev) {
  const out = { trace: [], result: null, sessionId: ev?.session_id || null };
  if (!ev || typeof ev !== "object") return out;
  if (ev.type === "assistant") {
    for (const b of ev.message?.content ?? []) {
      if (b.type === "tool_use") out.trace.push({ kind: "tool", msg: toolSummary(b.name, b.input || {}) });
      else if (b.type === "text" && b.text?.trim()) out.trace.push({ kind: "text", msg: b.text.trim().slice(0, 600) });
    }
  } else if (ev.type === "result") {
    out.result = ev;
  }
  return out;
}

/** The claude -p flags shared by a first run and its wrap-up resume. Exported for tests. */
export function baseArgs(o) {
  const args = [
    "--output-format", "stream-json", "--verbose",
    "--json-schema", JSON.stringify(o.schema),
    "--permission-mode", "dontAsk",
    "--allowedTools", ...(o.tools ?? READ_ONLY_TOOLS),
    "--setting-sources", "project",
  ];
  for (const d of o.addDirs ?? []) args.push("--add-dir", d);
  if (o.model) args.push("--model", o.model);
  return args;
}

/** Spawn claude once. Resolves with the result event (never throws on a result that lacks structured output). */
function runOnce(args, o) {
  const { cwd, emit, phase, tag } = o;
  return new Promise((resolve, reject) => {
    const proc = spawn("claude", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let result = null;
    let sessionId = null;
    let stderr = "";
    proc.stderr.on("data", (d) => { stderr += d; });
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      const c = classifyEvent(ev);
      if (c.sessionId) sessionId = c.sessionId;
      for (const t of c.trace) emit.emit(t.kind, t.msg, phase, { tag });
      if (c.result) result = c.result;
    });
    proc.on("error", (e) => reject(new Error(`cannot start claude: ${e.message}`)));
    proc.on("close", (code) => {
      if (code !== 0 && !result) return reject(new Error(`claude ${tag} failed (exit ${code}):\n${stderr.slice(-2000)}`));
      if (!result) return reject(new Error(`claude ${tag}: no result event`));
      if (result.is_error && result.structured_output == null && result.subtype !== "error_max_turns") {
        return reject(new Error(`claude ${tag}: error result:\n${result.result}`));
      }
      resolve({ result, sessionId: sessionId || result.session_id || null });
    });
  });
}

/**
 * Run claude -p and return {data, cost, turns}. If the run hits its turn cap without a structured result,
 * the same session is resumed once with a short wrap-up prompt so completed work is not lost.
 * @param {object} o  prompt, schema, cwd, addDirs, model, maxTurns, tag, emit (Emitter), phase, and tools
 *   (the allowlist; READ_ONLY_TOOLS unless the caller is the prove pass)
 */
export async function claudeJson(o) {
  const { prompt, maxTurns, tag, emit, phase = "" } = o;
  emit.emit("info", `claude ${tag}: start`, phase);
  let { result, sessionId } = await runOnce(["-p", prompt, ...baseArgs(o), "--max-turns", String(maxTurns)], { ...o, phase });
  let cost = result.total_cost_usd ?? 0;
  let turns = result.num_turns ?? 0;

  const hitCap = result.structured_output == null && (result.subtype === "error_max_turns" || turns >= maxTurns);
  if (hitCap && sessionId) {
    emit.emit("warn", `claude ${tag}: turn cap ${maxTurns} reached without a result, asking it to wrap up`, phase, { tag });
    const again = await runOnce(["-p", WRAP_UP_PROMPT, "--resume", sessionId, ...baseArgs(o), "--max-turns", String(WRAP_UP_TURNS)], { ...o, phase });
    cost += again.result.total_cost_usd ?? 0;
    turns += again.result.num_turns ?? 0;
    result = again.result;
  }

  const data = result.structured_output;
  if (data == null) {
    throw new Error(`claude ${tag}: no structured_output. subtype=${result.subtype} turns=${turns} result=${String(result.result).slice(0, 500)}`);
  }
  emit.emit("ok", `claude ${tag}: done, turns=${turns} cost=$${cost.toFixed(2)} out_tokens=${result.usage?.output_tokens}`,
    phase, { tag, cost, turns });
  return { data, cost, turns };
}
