// Prove pass (opt-in, --prove): turn a finding that two model runs read from the code into a test that fails.
//
// The hunt and verify passes only read. A reader can be wrong in a way no second reader catches; a failing test
// cannot. For each finding that survived verify, one model run gets its own throwaway worktree at the PR head
// and writes one test that drives the failure scenario. The model only claims. The tool then re-runs the
// model's command itself, at the PR head and again at the commit the PR branched from, and decides from the
// exit codes:
//
//   fails at head, passes at base  ->  reproduced, regression: true   (the PR introduced the defect, proven)
//   fails at head, fails at base   ->  reproduced, regression: false  (pre-existing, or the test needs PR code)
//   passes at head                 ->  not-reproduced
//   no test, no command, timeout   ->  could-not-run
//
// This is the only pass that executes PR code, which is why it is off unless the reviewer asks for it.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { addWorktree, mergeBase, forceCheckout, removeWorktree } from "./checkout.js";
import { claudeJson, PROVE_TOOLS } from "./claude.js";
import { PROVE_SCHEMA } from "./schemas.js";

/** How long the tool lets one re-run of the prover's command take, at head and again at base. */
export const RERUN_TIMEOUT_MS = 10 * 60 * 1000;
const TAIL_LINES = 60;
const TAIL_CHARS = 6000;
const KEEP_BYTES = 256 * 1024;

/** The last lines of a command's output, without ANSI colour codes, short enough to read and to post. */
export function tail(text, lines = TAIL_LINES, chars = TAIL_CHARS) {
  // eslint-disable-next-line no-control-regex
  const clean = String(text ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r(?!\n)/g, "\n").trimEnd();
  let out = clean.split("\n").slice(-lines).join("\n");
  if (out.length > chars) out = "…" + out.slice(-chars);
  return out;
}

/**
 * Run one shell command in cwd. Never rejects. Kills the whole process group on timeout, so a test runner
 * that forks workers does not outlive it.
 * @returns {Promise<{exit_code: number|null, timed_out: boolean, seconds: number, output: string}>}
 */
export function runShell(command, cwd, timeoutMs = RERUN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const started = Date.now();
    let buf = "";
    let timedOut = false;
    let proc;
    const done = (exit_code, extra = "") => {
      clearTimeout(timer);
      resolve({ exit_code, timed_out: timedOut, seconds: Math.round((Date.now() - started) / 100) / 10, output: tail(buf + extra) });
    };
    const keep = (d) => { buf += d; if (buf.length > KEEP_BYTES) buf = buf.slice(-KEEP_BYTES); };
    try {
      proc = spawn("sh", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } });
    } catch (e) {
      resolve({ exit_code: null, timed_out: false, seconds: 0, output: `cannot start: ${e.message}` });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-proc.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch { /* gone */ } }
    }, timeoutMs);
    proc.stdout.on("data", keep);
    proc.stderr.on("data", keep);
    proc.on("error", (e) => done(null, `\ncannot start: ${e.message}`));
    proc.on("close", (code) => done(timedOut ? null : code, timedOut ? `\n[advreview: killed after ${timeoutMs / 1000}s]` : ""));
  });
}

/**
 * Final status of a proof from the model's claim and the tool's own runs. Pure, so the rules are tested.
 * @param {{status: string}} claim  the prover's PROVE_SCHEMA output
 * @param {boolean} hasTest  the test file the prover named exists in its worktree
 * @param {object|null} head  runShell at the PR head, or null when not run
 * @param {object|null} base  runShell at the merge base, or null when not run
 * @returns {{status: string, regression: boolean|null, note: string}}
 */
export function decideProof(claim, hasTest, head, base) {
  if (claim.status === "could-not-run") return { status: "could-not-run", regression: null, note: "the prover could not run a test" };
  if (claim.status === "not-reproduced") return { status: "not-reproduced", regression: null, note: "the prover's test passed: the defect did not happen" };
  if (!hasTest) return { status: "could-not-run", regression: null, note: "the prover claimed a reproduction but its test file is not in its worktree" };
  if (!head) return { status: "could-not-run", regression: null, note: "the prover claimed a reproduction but gave no command" };
  if (head.timed_out) return { status: "could-not-run", regression: null, note: "the tool's re-run at the PR head timed out" };
  if (head.exit_code === null) return { status: "could-not-run", regression: null, note: "the tool could not start the command" };
  if (head.exit_code === 0) return { status: "not-reproduced", regression: null, note: "the prover claimed a failure but the tool's re-run passed at the PR head" };
  if (!base || base.timed_out || base.exit_code === null) {
    return { status: "reproduced", regression: null, note: "fails at the PR head in the tool's re-run; the base commit could not be checked" };
  }
  if (base.exit_code === 0) return { status: "reproduced", regression: true, note: "fails at the PR head and passes at the base commit: the PR introduced it" };
  return { status: "reproduced", regression: false, note: "fails at the PR head and also at the base commit: pre-existing, or the test needs code the PR adds" };
}

/** Resolve the prover's test path inside its worktree. Refuses a path that escapes it. */
export function testPath(dir, rel) {
  if (!rel || !String(rel).trim()) return null;
  const abs = path.resolve(dir, String(rel).trim());
  const root = path.resolve(dir) + path.sep;
  return abs.startsWith(root) ? abs : null;
}

function writeTest(file, code) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, code);
}

/**
 * Prove one finding. Never throws: any failure becomes a could-not-run proof, so the session completes.
 * @param {object} f  the finding (verified, not refuted)
 * @param {object} g  the group entry of its PR: {owner, repo, pr, clone}
 * @param {object} ctx  {sessionDir, ws, codebase, contextFile, prompt(subs), model, maxTurns, emit, keep}
 * @returns {Promise<{proof: object, cost: number, turns: number}>}
 */
export async function proveFinding(f, g, ctx) {
  const dir = path.join(ctx.ws, "prove", f.id, g.repo);
  const headSha = g.pr.headRefOid;
  let cost = 0;
  let turns = 0;
  let claim = { status: "could-not-run", test_file: "", command: "", reasoning: "" };
  let worktree = false;
  try {
    addWorktree(g.clone, headSha, dir);
    worktree = true;
    // NFR-1a: the prover sees the defect, not which lanes found it or what the verifier concluded.
    const { lanes, verification, proof, ...shown } = f;
    const run = await claudeJson({
      prompt: ctx.prompt({ REPO: `${g.owner}/${g.repo}`, PROVE_DIR: dir, CLONE: g.clone, FINDING: JSON.stringify(shown, null, 2) }),
      schema: PROVE_SCHEMA, tools: PROVE_TOOLS, cwd: dir, addDirs: [ctx.sessionDir, ctx.codebase],
      model: ctx.model, maxTurns: ctx.maxTurns, tag: `prove ${f.id}`, phase: "prove", emit: ctx.emit,
    });
    cost += run.cost;
    turns += run.turns;
    claim = run.data;
  } catch (e) {
    claim = { ...claim, reasoning: `prove run failed: ${e.message || e}` };
  }

  const file = worktree ? testPath(dir, claim.test_file) : null;
  const code = file && fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : "";
  const command = String(claim.command || "").trim();
  let head = null;
  let base = null;
  let baseSha = null;
  if (claim.status === "reproduced" && code && command) {
    // Back to the exact PR head first: whatever else the prover touched is discarded, only its test survives.
    if (forceCheckout(dir, headSha)) {
      writeTest(file, code);
      ctx.emit.emit("info", `prove ${f.id}: tool re-runs \`${command}\` at the PR head`, "prove", { tag: `prove ${f.id}` });
      head = await runShell(command, dir);
      if (!head.timed_out && head.exit_code !== null && head.exit_code !== 0) {
        baseSha = mergeBase(dir, headSha, g.pr.baseRefOid);
        if (forceCheckout(dir, baseSha)) {
          writeTest(file, code);
          ctx.emit.emit("info", `prove ${f.id}: tool re-runs it at the base commit ${baseSha.slice(0, 10)}`, "prove", { tag: `prove ${f.id}` });
          base = await runShell(command, dir);
        }
      }
    }
  }
  const decision = decideProof(claim, Boolean(code), head, base);
  const proof = {
    status: decision.status, regression: decision.regression, note: decision.note,
    test_file: code ? String(claim.test_file).trim() : "", test_code: code, command,
    reasoning: claim.reasoning || "", head, base, base_sha: base ? baseSha : null,
  };

  const out = path.join(ctx.sessionDir, "proofs");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `${f.id}.json`), JSON.stringify(proof, null, 2));
  if (code) fs.writeFileSync(path.join(out, `${f.id}-${path.basename(file)}`), code);
  if (worktree && !ctx.keep) removeWorktree(g.clone, dir);
  return { proof, cost, turns };
}

/** One line for the trace and the terminal. */
export function proofLine(f) {
  const p = f.proof;
  if (p.status === "reproduced") return `${f.id} ${p.regression === true ? "PROVEN REGRESSION" : "REPRODUCED"} · ${p.note} · ${f.title}`;
  return `${f.id} ${p.status.toUpperCase()} · ${p.note} · ${f.title}`;
}
