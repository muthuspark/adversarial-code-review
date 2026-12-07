import { test } from "node:test";
import assert from "node:assert/strict";
import { renderReport, sortKey, findingComment, verdictOf, proofRank, proofFlag, proofComment } from "../src/report.js";

const finding = (over) => ({
  id: "F1", repo: "o/r", pr_number: 1, file: "a.js", line: 3, severity: "high", category: "regression",
  title: "T", problem: "P", failure_scenario: "S", evidence: "E", confidence: 70, cross_pr: false, spec_gap: false,
  affected_repos: [], suggested_fix: "", ...over,
});

const base = () => ({
  label: "L", prs: [{ owner: "o", repo: "r", number: 1, url: "u", title: "t" }],
  summary: "sum", cross_pr_notes: "", spec: { found: false, source: "", requirements: [] }, findings: [],
});

test("sortKey orders by verdict, then severity, then confidence", () => {
  const a = finding({ id: "a", severity: "medium", verification: { verdict: "CONFIRMED" } });
  const b = finding({ id: "b", severity: "critical", verification: { verdict: "UNCERTAIN" } });
  const c = finding({ id: "c", severity: "medium", confidence: 90, verification: { verdict: "CONFIRMED" } });
  const d = finding({ id: "d", verification: { verdict: "REFUTED" } });
  assert.deepEqual([d, b, a, c].sort(sortKey).map((f) => f.id), ["c", "a", "b", "d"]);
  assert.equal(verdictOf(finding()), "CONFIRMED");
});

test("renderReport shows PASS, notes section and cost; omits notes when absent", () => {
  const r = base();
  const plain = renderReport(r, false);
  assert.match(plain, /## PASS · no findings survived verification/);
  assert.match(plain, /0 confirmed · 0 uncertain · 0 unverified · 0 refuted/);
  assert.doesNotMatch(plain, /## Notes/);

  r.notes = [{ kind: "scope", location: "src/x.js:10", text: "also reaches v1" }];
  r.cost_usd = 3.456; r.turns = 42;
  const withNotes = renderReport(r, false);
  assert.match(withNotes, /## Notes \(1, below the reporting bar, not posted\)/);
  assert.match(withNotes, /- SCOPE  src\/x.js:10\n    also reaches v1/);
  assert.match(withNotes, /Model cost \$3\.46 over 42 turns/);
});

test("renderReport lists live findings with flags and refuted ones in the footer", () => {
  const r = base();
  r.findings = [
    finding({ id: "F1", cross_pr: true, affected_repos: ["other"], verification: { verdict: "CONFIRMED", confidence: 80, reasoning: "ok" } }),
    finding({ id: "F2", title: "dead", verification: { verdict: "REFUTED", confidence: 90, reasoning: "guarded" } }),
  ];
  const out = renderReport(r, false);
  assert.match(out, /## Findings \(1 reported, 1 refuted on verify\)/);
  assert.match(out, /HIGH · regression · T  \[CONFIRMED 80%\]  CROSS-PR AFFECTS other/);
  assert.match(out, /F1 · o\/r#1 · a\.js:3/);
  assert.match(out, /Why it matters: P/);
  assert.match(out, /Fails when: S/);
  assert.match(out, /## Refuted \(not reported\)\n- F2 dead: guarded/);
});

test("sortKey breaks a severity tie by lane agreement; renderReport flags it and lists the lanes", () => {
  const one = finding({ id: "one", confidence: 95, verification: { verdict: "CONFIRMED", confidence: 95 } });
  const two = finding({ id: "two", confidence: 60, lanes: ["behavior", "state"], verification: { verdict: "CONFIRMED", confidence: 60 } });
  assert.deepEqual([one, two].sort(sortKey).map((f) => f.id), ["two", "one"]);
  const r = base();
  r.findings = [two];
  r.lanes = { ran: ["behavior", "state", "contracts"], ok: ["behavior", "state"], raw_findings: 3 };
  const out = renderReport(r, false);
  assert.match(out, /\[CONFIRMED 60%\]  2 LANES/);
  assert.match(out, /Hunt lanes: behavior, state \(failed: contracts\) · 3 raw candidates merged into 1\./);
});

test("findingComment uses the verifier's confidence when present", () => {
  const c = findingComment(finding({ suggested_fix: "do x", verification: { verdict: "CONFIRMED", confidence: 95 } }));
  assert.match(c, /confidence 95%/);
  assert.match(c, /\*\*Suggested fix:\*\* do x/);
});

const proof = (over) => ({
  status: "reproduced", regression: true, note: "fails at the PR head and passes at the base commit: the PR introduced it",
  test_file: "test/repro.test.js", test_code: "expect(f()).toBe(1);\n", command: "npx jest test/repro.test.js",
  reasoning: "drives f with an empty list", head: { exit_code: 1, seconds: 2.5, output: "FAIL\nExpected 1, received 2" },
  base: { exit_code: 0, seconds: 2.1, output: "PASS" }, base_sha: "abcdef1234567890", ...over,
});

test("sortKey puts a proven regression first, then other reproductions, refuted always last", () => {
  const plain = finding({ id: "plain", severity: "critical", verification: { verdict: "CONFIRMED", confidence: 99 } });
  const repro = finding({ id: "repro", severity: "medium", verification: { verdict: "CONFIRMED" }, proof: proof({ regression: false }) });
  const proven = finding({ id: "proven", severity: "medium", verification: { verdict: "UNCERTAIN" }, proof: proof() });
  const failed = finding({ id: "failed", verification: { verdict: "CONFIRMED" }, proof: proof({ status: "not-reproduced", regression: null }) });
  const dead = finding({ id: "dead", verification: { verdict: "REFUTED" } });
  assert.deepEqual([dead, failed, plain, repro, proven].sort(sortKey).map((f) => f.id), ["proven", "repro", "plain", "failed", "dead"]);
  assert.deepEqual([proven, repro, plain].map(proofRank), [0, 1, 2]);
  assert.deepEqual([proven, repro, failed, plain].map(proofFlag), ["PROVEN REGRESSION", "REPRODUCED", "NOT REPRODUCED", ""]);
});

test("renderReport shows the proof flag, block, output tail and proof counts", () => {
  const r = base();
  r.findings = [finding({ verification: { verdict: "CONFIRMED", confidence: 80 }, proof: proof() })];
  const out = renderReport(r, false);
  assert.match(out, /\[CONFIRMED 80%\]  PROVEN REGRESSION/);
  assert.match(out, /proofs: 1 proven regression, 0 reproduced, 0 not reproduced or not run/);
  assert.match(out, /Proof: reproduced \(fails at the PR head and passes at the base commit: the PR introduced it\)\.\s+drives f/);
  assert.match(out, /  Run:  npx jest test\/repro\.test\.js/);
  assert.match(out, /At PR head: exit 1 in 2\.5s · at base abcdef1234: exit 0 in 2\.1s/);
  assert.match(out, /    \| Expected 1, received 2/);
  assert.doesNotMatch(renderReport({ ...base(), findings: [finding()] }, false), /proofs:/);
});

test("findingComment appends the reproduction only when the test reproduced", () => {
  const c = findingComment(finding({ proof: proof() }));
  assert.match(c, /\*\*Reproduced:\*\* this test fails at the PR head and passes on the commit the PR branched from\. advreview ran it itself/);
  assert.match(c, /<details><summary>Failing test <code>test\/repro\.test\.js<\/code><\/summary>/);
  assert.match(c, /```javascript\nexpect\(f\(\)\)\.toBe\(1\);\n```/);
  assert.match(c, /```sh\nnpx jest test\/repro\.test\.js\n```/);
  assert.match(c, /Output at the PR head \(exit 1\):/);
  assert.equal(proofComment(proof({ status: "not-reproduced" })), "");
  assert.doesNotMatch(findingComment(finding({ proof: proof({ status: "could-not-run", test_code: "" }) })), /Reproduced/);
  assert.match(findingComment(finding({ proof: proof({ regression: false }) })), /\*\*Reproduced:\*\* this test fails at the PR head\. /);
});
