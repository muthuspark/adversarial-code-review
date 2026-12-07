import { test } from "node:test";
import assert from "node:assert/strict";
import { LANES, SINGLE, laneText, parseLanes, sameDefect, mergeHunts } from "../src/lanes.js";

const f = (over) => ({
  id: "x", repo: "acme/api", pr_number: 1, file: "src/a.js", line: 10, severity: "high", category: "c",
  title: "Null user crashes login handler", problem: "p", failure_scenario: "s", evidence: "e", confidence: 70,
  cross_pr: false, spec_gap: false, affected_repos: [], suggested_fix: "", ...over,
});
const hunt = (over) => ({ summary: "", spec: { found: false, source: "", requirements: [] }, cross_pr_notes: "", findings: [], notes: [], ...over });

test("parseLanes accepts all, single and lists, and rejects typos and repeats", () => {
  assert.deepEqual(parseLanes(undefined), Object.keys(LANES));
  assert.deepEqual(parseLanes("all"), Object.keys(LANES));
  assert.deepEqual(parseLanes("single"), [SINGLE]);
  assert.deepEqual(parseLanes("state, contracts"), ["state", "contracts"]);
  assert.throws(() => parseLanes("contract"), /unknown lane "contract"/);
  assert.throws(() => parseLanes("state,state"), /given twice/);
  assert.throws(() => parseLanes(","), /needs lane names/);
});

test("laneText tells non-spec lanes to leave the requirements empty", () => {
  assert.match(laneText("tests-spec"), /You own Process step 7/);
  assert.doesNotMatch(laneText("tests-spec"), /Another lane fills the spec table/);
  assert.match(laneText("state"), /Another lane fills the spec table/);
  assert.match(laneText(SINGLE), /only hunt run/);
  assert.throws(() => laneText("nope"), /unknown lane/);
});

test("sameDefect matches nearby lines or overlapping titles in the same file only", () => {
  assert.ok(sameDefect(f(), f({ line: 13, title: "other words entirely" })));
  assert.ok(sameDefect(f(), f({ line: 80, title: "Login handler crashes on null user" })));
  assert.ok(sameDefect(f({ repo: "Acme/API", file: "./src/a.js" }), f({ repo: "api" })));
  assert.ok(!sameDefect(f(), f({ line: 80, title: "Cache never evicted" })));
  assert.ok(!sameDefect(f(), f({ file: "src/b.js" })));
  assert.ok(!sameDefect(f(), f({ pr_number: 2 })));
});

test("mergeHunts collapses duplicates across lanes, keeps the stronger copy, and records agreement", () => {
  const merged = mergeHunts([
    { lane: "behavior", data: hunt({ summary: "B sum", findings: [f({ confidence: 60 }), f({ line: 200, title: "Leaked handle on retry path" })] }) },
    { lane: "state", data: hunt({ summary: "S sum", findings: [f({ line: 11, severity: "critical", confidence: 55, evidence: "longer evidence" })] }) },
    { lane: "contracts", data: hunt({ findings: [f({ line: 9 })] }) },
  ]);
  assert.equal(merged.findings.length, 2);
  const [dup, solo] = merged.findings;
  assert.deepEqual(dup.lanes, ["behavior", "state", "contracts"]);
  assert.equal(dup.severity, "critical");
  assert.deepEqual(solo.lanes, ["behavior"]);
  assert.equal(merged.summary, "[behavior] B sum\n\n[state] S sum");
});

test("mergeHunts never merges two findings from the same lane", () => {
  const merged = mergeHunts([{ lane: "behavior", data: hunt({ findings: [f(), f({ line: 11 })] }) }]);
  assert.equal(merged.findings.length, 2);
});

test("mergeHunts prefers the tests-spec lane's spec table and dedupes notes by kind and location", () => {
  const req = (id) => ({ id, text: "t", status: "met", evidence: "e" });
  const merged = mergeHunts([
    { lane: "contracts", data: hunt({ spec: { found: true, source: "PR body", requirements: [req("R1"), req("R2"), req("R3")] },
      notes: [{ kind: "unverified-claim", location: "PR body", text: "short" }] }) },
    { lane: "tests-spec", data: hunt({ spec: { found: true, source: "PR body", requirements: [req("R1")] },
      notes: [{ kind: "unverified-claim", location: "pr body", text: "a longer note" }, { kind: "risk", location: "a.js:1", text: "r" }] }) },
  ]);
  assert.equal(merged.spec.requirements.length, 1);
  assert.deepEqual(merged.notes.map((n) => n.text), ["a longer note", "r"]);
  assert.throws(() => mergeHunts([]), /no hunt lane/);
});
