import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "advreview.js");
// Every run starts outside any git repo: `review` with no arguments reviews the repo it runs in, which here
// would start a real review of this project.
const NOWHERE = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-cli-"));
const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", cwd: NOWHERE });
const runIn = (cwd, ...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", cwd });

test("--help prints usage and exits 0", () => {
  const r = run("--help");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /advreview review <change> \[<change> ...\]/);
  assert.match(r.stdout, /--parallel N/);
  assert.match(r.stdout, /--prove {14}after verify, prove each surviving finding by execution/);
  assert.match(r.stdout, /runs PR code\s+and its tests on this machine/);
});

test("non-numeric or zero numeric flags are rejected before any network call", () => {
  for (const [flag, value] of [["--parallel", "abc"], ["--parallel", "0"], ["--max-turns", "1.5"], ["--verify-turns", "x3"], ["--prove-turns", "0"]]) {
    const r = run("review", "o/r#1", flag, value);
    assert.equal(r.status, 1, `${flag} ${value}`);
    assert.match(r.stderr, new RegExp(`error: ${flag} must be a positive integer, got "${value.replace(".", "\\.")}"`));
  }
});

test("an unknown --lanes name is rejected before any network call", () => {
  const r = run("review", "o/r#1", "--lanes", "behaviour");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--lanes: unknown lane "behaviour"/);
  assert.match(run("--help").stdout, /--lanes LIST/);
});

test("review without changes outside a repo, and an unknown command, fail clearly", () => {
  assert.match(run("review").stderr, /no changes given\. Run inside a git repo to review its local changes/);
  assert.match(run("bogus").stderr, /unknown command: bogus/);
  assert.match(run("post").stderr, /post needs a session directory/);
});

test("review in a clean repo, or with a bad --scope or --fail-on, stops before any model run", () => {
  const dir = path.join(NOWHERE, "clean");
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...a]);
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git("add", "."); git("commit", "-qm", "init");
  const clean = runIn(dir, "review", "--codebase", NOWHERE);
  assert.equal(clean.status, 1);
  assert.match(clean.stderr, /nothing to review in clean: scope all on main matches main/);
  assert.match(run("review", dir, "--codebase", NOWHERE).stderr, /nothing to review in clean/, "a directory positional is a local change");
  assert.match(run("review", "o/r#1", "--scope", "everything").stderr, /unknown scope "everything"/);
  assert.match(run("review", "o/r#1", "--fail-on", "low").stderr, /--fail-on must be critical, high, medium or none, got "low"/);
  assert.match(run("--help").stdout, /a local change {4}a directory inside a git repo/);
});
