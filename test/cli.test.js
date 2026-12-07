import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "advreview.js");
const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8" });

test("--help prints usage and exits 0", () => {
  const r = run("--help");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /advreview review <pr>/);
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

test("review without PRs and an unknown command fail clearly", () => {
  assert.match(run("review").stderr, /no PRs given/);
  assert.match(run("bogus").stderr, /unknown command: bogus/);
  assert.match(run("post").stderr, /post needs a session directory/);
});
