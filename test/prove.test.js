import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { decideProof, runShell, testPath, tail, proveFinding, proofLine } from "../src/prove.js";
import { Emitter } from "../src/emitter.js";
import { baseArgs, PROVE_TOOLS, READ_ONLY_TOOLS } from "../src/claude.js";
import { PROVE_SCHEMA } from "../src/schemas.js";

const run = (exit_code, extra = {}) => ({ exit_code, timed_out: false, seconds: 1, output: "", ...extra });

test("decideProof trusts only the tool's own re-runs", () => {
  const claim = { status: "reproduced" };
  assert.deepEqual(decideProof(claim, true, run(1), run(0)).status, "reproduced");
  assert.equal(decideProof(claim, true, run(1), run(0)).regression, true);
  assert.equal(decideProof(claim, true, run(1), run(1)).regression, false);
  assert.equal(decideProof(claim, true, run(1), null).regression, null);
  assert.equal(decideProof(claim, true, run(1), run(null, { timed_out: true })).regression, null);
  // The model said it failed, the tool saw it pass: the claim loses.
  assert.equal(decideProof(claim, true, run(0), null).status, "not-reproduced");
  assert.equal(decideProof(claim, true, run(null, { timed_out: true }), null).status, "could-not-run");
  assert.equal(decideProof(claim, true, run(null), null).status, "could-not-run");
  assert.equal(decideProof(claim, false, null, null).status, "could-not-run");
  assert.equal(decideProof(claim, true, null, null).status, "could-not-run");
  assert.equal(decideProof({ status: "not-reproduced" }, true, null, null).status, "not-reproduced");
  assert.equal(decideProof({ status: "could-not-run" }, false, null, null).status, "could-not-run");
});

test("runShell reports exit codes and output, and kills a command that runs too long", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-sh-"));
  const ok = await runShell("echo hello; exit 0", dir);
  assert.equal(ok.exit_code, 0);
  assert.equal(ok.output, "hello");
  const bad = await runShell("printf '\\033[31mred\\033[0m\\n' >&2; exit 3", dir);
  assert.equal(bad.exit_code, 3);
  assert.equal(bad.output, "red");
  const slow = await runShell("sleep 5 & sleep 5; echo never", dir, 300);
  assert.equal(slow.timed_out, true);
  assert.equal(slow.exit_code, null);
  assert.match(slow.output, /killed after 0\.3s/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("testPath refuses a path that escapes the worktree; tail keeps the last lines", () => {
  assert.equal(testPath("/w/r", "t/a.test.js"), "/w/r/t/a.test.js");
  assert.equal(testPath("/w/r", "../other/x.js"), null);
  assert.equal(testPath("/w/r", "/etc/passwd"), null);
  assert.equal(testPath("/w/r", ""), null);
  assert.equal(tail(Array.from({ length: 100 }, (_, i) => i).join("\n"), 3), "97\n98\n99");
});

test("the prove run gets write tools; every other run stays read-only", () => {
  const ro = baseArgs({ schema: PROVE_SCHEMA });
  const rw = baseArgs({ schema: PROVE_SCHEMA, tools: PROVE_TOOLS });
  const allowed = (args) => args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--setting-sources"));
  assert.deepEqual(allowed(ro), READ_ONLY_TOOLS);
  assert.deepEqual(allowed(rw), PROVE_TOOLS);
  assert.ok(!READ_ONLY_TOOLS.some((t) => t === "Write" || t === "Edit" || t === "Bash"));
});

/**
 * A repo whose PR changes value.txt from 1 to 2, a fake `claude` on PATH that writes a test into its cwd
 * and claims a reproduction, and the real proveFinding in between.
 */
function fixture(mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-prove-"));
  const clone = path.join(root, "clone");
  fs.mkdirSync(clone);
  const git = (...a) => execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  git("init", "-q");
  fs.writeFileSync(path.join(clone, "value.txt"), "1\n");
  git("add", "."); git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(clone, "value.txt"), "2\n");
  git("commit", "-qam", "pr");
  const headSha = git("rev-parse", "HEAD");

  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  // The fake model: writes repro.sh, also tampers with the code under test (which the tool must discard).
  fs.writeFileSync(path.join(bin, "claude"), `#!/usr/bin/env node
const fs = require("fs");
const mode = process.env.FAKE_PROVE_MODE;
fs.writeFileSync("repro.sh", mode === "fake-fail" ? "exit 1\\n" : 'test "$(cat value.txt)" = 1\\n');
fs.writeFileSync("value.txt", "1\\n");
const claim = mode === "lies" ? { status: "reproduced", test_file: "repro.sh", command: "true", reasoning: "r" }
  : { status: "reproduced", test_file: "repro.sh", command: "sh repro.sh", reasoning: "value should stay 1" };
console.log(JSON.stringify({ type: "result", structured_output: claim, total_cost_usd: 0.25, num_turns: 3, session_id: "s" }));
`, { mode: 0o755 });

  const session = path.join(root, "session");
  const ws = path.join(session, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const g = { owner: "acme", repo: "api", clone, pr: { number: 1, headRefOid: headSha, baseRefOid: baseSha } };
  const f = { id: "F1", repo: "acme/api", pr_number: 1, title: "value changed", lanes: ["behavior"] };
  const events = [];
  const emit = new Emitter(null, (ev) => events.push(ev), true);
  const ctx = { sessionDir: session, ws, codebase: root, model: null, maxTurns: 5, emit, keep: false,
    prompt: (subs) => `prove ${subs.FINDING}` };
  process.env.FAKE_PROVE_MODE = mode;
  return { root, bin, g, f, ctx, events, session, clone, baseSha };
}

async function withFakeClaude(fx, fn) {
  const old = process.env.PATH;
  process.env.PATH = `${fx.bin}${path.delimiter}${old}`;
  try { return await fn(); } finally { process.env.PATH = old; delete process.env.FAKE_PROVE_MODE; }
}

test("proveFinding: a test that fails at head and passes at base is a proven regression", async () => {
  const fx = fixture("honest");
  const { proof, cost, turns } = await withFakeClaude(fx, () => proveFinding(fx.f, fx.g, fx.ctx));
  assert.equal(proof.status, "reproduced");
  assert.equal(proof.regression, true);
  assert.equal(proof.head.exit_code, 1, "the model's edit to value.txt was discarded before the re-run");
  assert.equal(proof.base.exit_code, 0);
  assert.equal(proof.base_sha, fx.baseSha);
  assert.equal(proof.test_file, "repro.sh");
  assert.match(proof.test_code, /cat value.txt/);
  assert.equal(cost, 0.25);
  assert.equal(turns, 3);
  assert.ok(fs.existsSync(path.join(fx.session, "proofs", "F1.json")));
  assert.ok(fs.existsSync(path.join(fx.session, "proofs", "F1-repro.sh")));
  assert.ok(!fs.existsSync(path.join(fx.ctx.ws, "prove", "F1", "api")), "the proof worktree is removed");
  assert.doesNotMatch(execFileSync("git", ["-C", fx.clone, "worktree", "list"], { encoding: "utf8" }), /ws\/prove/);
  assert.match(proofLine({ ...fx.f, proof }), /^F1 PROVEN REGRESSION · fails at the PR head and passes at the base commit/);
  assert.ok(fx.events.some((e) => e.phase === "prove" && /re-runs `sh repro\.sh` at the PR head/.test(e.msg)));
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test("proveFinding: a test that fails everywhere is reproduced but not a regression", async () => {
  const fx = fixture("fake-fail");
  const { proof } = await withFakeClaude(fx, () => proveFinding(fx.f, fx.g, fx.ctx));
  assert.equal(proof.status, "reproduced");
  assert.equal(proof.regression, false);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test("proveFinding: a claimed failure whose command passes is not reproduced", async () => {
  const fx = fixture("lies");
  const { proof } = await withFakeClaude(fx, () => proveFinding(fx.f, fx.g, fx.ctx));
  assert.equal(proof.status, "not-reproduced");
  assert.equal(proof.base, null);
  assert.match(proof.note, /re-run passed at the PR head/);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test("proveFinding never throws: a missing claude becomes could-not-run", async () => {
  const fx = fixture("honest");
  fs.rmSync(path.join(fx.bin, "claude"));
  fs.symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), path.join(fx.bin, "git"));
  const old = process.env.PATH;
  process.env.PATH = fx.bin;
  let proof;
  try { ({ proof } = await proveFinding(fx.f, fx.g, fx.ctx)); } finally { process.env.PATH = old; }
  assert.equal(proof.status, "could-not-run");
  assert.match(proof.reasoning, /prove run failed: cannot start claude/);
  fs.rmSync(fx.root, { recursive: true, force: true });
});
