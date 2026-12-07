import { test } from "node:test";
import assert from "node:assert/strict";
import { changeKey, groupKey, compareFindings, pickPrevious } from "../src/delta.js";
import { failingFindings, fixPrompt, renderFixes, changeLabel, findingRef, deltaFlag, renderReport } from "../src/report.js";

const f = (id, file, line, title, extra = {}) => ({ id, repo: "acme/api", pr_number: 0, file, line, title, severity: "high",
  category: "c", problem: "p", failure_scenario: "fs", evidence: "e", confidence: 70, cross_pr: false, spec_gap: false,
  affected_repos: [], suggested_fix: "", ...extra });
const refuted = { verification: { verdict: "REFUTED", confidence: 90, reasoning: "guarded", evidence: "", severity: "high", failure_scenario: "" } };
const local = { owner: "acme", repo: "api", number: 0, url: "", title: "t", head_sha: "h", kind: "local",
  local: { path: "/code/api", branch: "feat", scope: "all", base_ref: "origin/main", base_sha: "b".repeat(40) } };

test("changeKey and groupKey identify a change set regardless of order", () => {
  assert.equal(changeKey(local), "local:/code/api");
  assert.equal(changeKey({ owner: "Acme", repo: "Web", number: 9 }), "acme/web#9");
  assert.equal(groupKey([local, { owner: "acme", repo: "web", number: 9 }]), groupKey([{ owner: "acme", repo: "web", number: 9 }, local]));
});

test("compareFindings marks new and still-open findings and lists what was not reported again", () => {
  const prev = { session: "/r/reviews/20260101-000000-api", created: "20260101-000000",
    findings: [f("F1", "a.js", 10, "cache key ignores tenant"), f("F2", "b.js", 5, "null user crashes login"), f("F3", "c.js", 1, "dead", refuted)] };
  const cur = [f("F1", "b.js", 40, "login crashes on a null user"), f("F2", "d.js", 3, "new race"), f("F3", "a.js", 12, "unrelated", refuted)];
  const d = compareFindings(prev, cur);
  assert.deepEqual(cur[0].delta, { status: "still-open", previous_id: "F2" }, "title overlap matches across a line shift");
  assert.deepEqual(cur[1].delta, { status: "new" });
  assert.equal(cur[2].delta, undefined, "refuted findings get no delta");
  assert.equal(d.previous, "20260101-000000-api");
  assert.equal(d.new, 1);
  assert.equal(d.still_open, 1);
  assert.deepEqual(d.not_reported_again.map((g) => g.id), ["F1"], "a refuted previous finding is never listed");
});

test("pickPrevious takes the newest earlier session with the same change set", () => {
  const sessions = [
    { name: "3-self", data: { prs: [local], findings: [] } },
    { name: "2-other", data: { prs: [{ owner: "acme", repo: "web", number: 9 }], findings: [] } },
    { name: "1-match", data: { prs: [local], findings: [] } },
    { name: "0-broken", data: { label: "no arrays" } },
  ];
  assert.equal(pickPrevious(sessions, [local], "3-self").name, "1-match");
  assert.equal(pickPrevious(sessions, [{ owner: "x", repo: "y", number: 1 }], "3-self"), null);
});

test("failingFindings counts live findings at or above the threshold", () => {
  const r = { findings: [f("F1", "a", 1, "t", { severity: "critical" }), f("F2", "a", 9, "u", { severity: "medium" }), f("F3", "b", 1, "v", { severity: "critical", ...refuted })] };
  assert.deepEqual(failingFindings(r, "critical").map((x) => x.id), ["F1"]);
  assert.deepEqual(failingFindings(r, "medium").map((x) => x.id), ["F1", "F2"]);
  assert.deepEqual(failingFindings(r, "none"), []);
  assert.throws(() => failingFindings(r, "low"), /--fail-on must be critical, high, medium or none/);
});

test("labels, flags, fix prompts and the report name a local change and the delta", () => {
  assert.equal(changeLabel(local), "api (local)");
  assert.equal(changeLabel({ repo: "web", number: 9 }), "web#9");
  assert.equal(findingRef(f("F1", "a", 1, "t")), "acme/api (local)");
  assert.equal(deltaFlag({ delta: { status: "still-open", previous_id: "F4" } }), "STILL OPEN (was F4)");
  const proof = { status: "reproduced", regression: true, test_file: "t.test.js", command: "node --test t.test.js", test_code: "assert(false)\n" };
  const r = { label: "", prs: [local], summary: "s", spec: { found: false, requirements: [] }, cross_pr_notes: "",
    findings: [f("F1", "a.js", 3, "breaks", { suggested_fix: "guard it", delta: { status: "new" }, proof }), f("F2", "b", 1, "gone", refuted)],
    delta: { previous: "old", new: 1, still_open: 0, not_reported_again: [{ id: "F9", title: "fixed thing", severity: "high", file: "z.js", line: 2 }] } };
  const p = fixPrompt(r.findings[0], r);
  assert.match(p, /^### F1 HIGH: breaks\n\nFile: `a\.js:3` in `\/code\/api`/);
  assert.match(p, /Suggested fix: guard it/);
  assert.match(p, /A failing test already reproduces it \(`t\.test\.js`, run with `node --test t\.test\.js`\)/);
  const all = renderFixes(r);
  assert.match(all, /uncommitted and unpushed work in `\/code\/api` \(branch `feat`\)/);
  assert.doesNotMatch(all, /F2/, "refuted findings are not in the fix prompt");
  assert.equal(renderFixes({ prs: [local], findings: [] }), "");
  const text = renderReport(r, false);
  assert.match(text, /- acme\/api \(local\) {2}t {2}\(\/code\/api · feat · scope all · vs origin\/main @ bbbbbbbbbb\)/);
  assert.match(text, /## Since the last review \(old\)\n\n1 new · 0 still open · 1 not reported again/);
  assert.match(text, /- F9 HIGH fixed thing {2}\(z\.js:2\)/);
  assert.match(text, /PROVEN REGRESSION NEW/);
  assert.match(text, /F1 · acme\/api \(local\) · a\.js:3/);
});
