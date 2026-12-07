// Starts the real server on a random port against a temporary reviews directory.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-out-"));
process.env.ADVREVIEW_OUT = OUT;
const { createServer, UI_HEADER } = await import("../src/server.js");
const { listSessions, loadSession } = await import("../src/review.js");

const good = {
  session: "x", label: "L", codebase: "/nowhere", created: "20260101-000000",
  prs: [{ owner: "o", repo: "r", number: 1, url: "u", title: "t", head_sha: "abc" }],
  summary: "s", spec: { found: false, source: "", requirements: [] }, cross_pr_notes: "",
  findings: [
    { id: "F1", repo: "o/r", pr_number: 1, file: "a", line: 1, severity: "high", category: "c", title: "t", problem: "p",
      failure_scenario: "f", evidence: "e", confidence: 60, cross_pr: false, spec_gap: false, affected_repos: [], suggested_fix: "",
      verification: { verdict: "REFUTED", confidence: 90, reasoning: "r", evidence: "", severity: "high", failure_scenario: "f" } },
    { id: "F2", repo: "o/r", pr_number: 1, file: "a", line: 2, severity: "medium", category: "c", title: "t2", problem: "p",
      failure_scenario: "f", evidence: "e", confidence: 70, cross_pr: false, spec_gap: false, affected_repos: [], suggested_fix: "" },
  ],
};

let srv; let base;
before(async () => {
  fs.mkdirSync(path.join(OUT, "20260101-000000-good"));
  fs.writeFileSync(path.join(OUT, "20260101-000000-good", "findings.json"), JSON.stringify(good));
  fs.writeFileSync(path.join(OUT, "20260101-000000-good", "trace.jsonl"), '{"kind":"ok","msg":"a"}\nnot json\n');
  fs.mkdirSync(path.join(OUT, "20260102-000000-broken"));
  fs.writeFileSync(path.join(OUT, "20260102-000000-broken", "findings.json"), "{ not json");
  fs.mkdirSync(path.join(OUT, "20260103-000000-oldshape"));
  fs.writeFileSync(path.join(OUT, "20260103-000000-oldshape", "findings.json"), JSON.stringify({ label: "no arrays" }));
  srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.close(); fs.rmSync(OUT, { recursive: true, force: true }); });

test("listSessions skips unreadable and old-shaped sessions, counts live findings", () => {
  const s = listSessions();
  assert.deepEqual(s.map((x) => x.session), ["20260101-000000-good"]);
  assert.equal(s[0].findings, 1);
  assert.deepEqual(s[0].prs, ["r#1"]);
});

test("loadSession tolerates a bad trace line and rejects path tricks", () => {
  const s = loadSession("20260101-000000-good");
  assert.equal(s.trace.length, 1);
  assert.equal(s.report_md, "");
  assert.throws(() => loadSession("../etc"), /bad session name/);
  assert.throws(() => loadSession("missing"), /no findings.json/);
});

test("GET endpoints: parse, sessions, session, 404s", async () => {
  const parsed = await (await fetch(`${base}/api/parse?text=${encodeURIComponent("Label\nhttps://github.com/a/b/pull/3")}`)).json();
  assert.deepEqual(parsed, [{ label: "Label", prs: ["https://github.com/a/b/pull/3"] }]);
  const sessions = await (await fetch(`${base}/api/sessions`)).json();
  assert.equal(sessions.length, 1);
  const one = await fetch(`${base}/api/session?name=20260101-000000-good`);
  assert.equal(one.status, 200);
  const data = await one.json();
  assert.equal(data.findings.label, "L");
  assert.match(data.comments.F2, /^\*\*MEDIUM: t2\*\*/, "the server renders each finding's comment for the UI");
  assert.equal((await fetch(`${base}/api/session?name=missing`)).status, 404);
  assert.equal((await fetch(`${base}/api/run?id=nope`)).status, 404);
  assert.equal((await fetch(`${base}/api/nothing`)).status, 404);
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
});

test("POST without the UI header is refused before the body is read", async () => {
  const r = await fetch(`${base}/api/post`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session: "20260101-000000-good", id: "F2", body: "x", confirmed: true }) });
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /x-advreview/);
  const r2 = await fetch(`${base}/api/review`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(r2.status, 403);
});

test("POST /api/post refuses without confirmed:true and names an unknown finding", async () => {
  const h = { "Content-Type": "application/json", [UI_HEADER]: "1" };
  const r = await fetch(`${base}/api/post`, { method: "POST", headers: h,
    body: JSON.stringify({ session: "20260101-000000-good", id: "F2", body: "x" }) });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /confirmation flag missing/);
  const r2 = await fetch(`${base}/api/post`, { method: "POST", headers: h,
    body: JSON.stringify({ session: "20260101-000000-good", id: "F9", body: "x", confirmed: true }) });
  assert.equal(r2.status, 400);
  assert.match((await r2.json()).error, /no finding F9/);
});

test("POST /api/review rejects text without PR links and a missing codebase root", async () => {
  const h = { "Content-Type": "application/json", [UI_HEADER]: "1" };
  const r = await fetch(`${base}/api/review`, { method: "POST", headers: h, body: JSON.stringify({ text: "nothing" }) });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /no PR links/);
  const r2 = await fetch(`${base}/api/review`, { method: "POST", headers: h,
    body: JSON.stringify({ text: "o/r#1", codebase: path.join(OUT, "does-not-exist") }) });
  assert.equal(r2.status, 400);
  assert.match((await r2.json()).error, /codebase root not found/);
});

test("a finding on a local change is never posted; /api/local and /api/repos answer for a codebase", async () => {
  const dir = path.join(OUT, "20260104-000000-local");
  fs.mkdirSync(dir);
  const local = { ...good, prs: [{ owner: "o", repo: "r", number: 0, url: "", title: "t", head_sha: "abc", kind: "local", local: { path: "/x", branch: "b", scope: "all" } }],
    findings: [{ ...good.findings[1], pr_number: 0 }] };
  fs.writeFileSync(path.join(dir, "findings.json"), JSON.stringify(local));
  const r = await fetch(`${base}/api/post`, { method: "POST", headers: { "Content-Type": "application/json", [UI_HEADER]: "1" },
    body: JSON.stringify({ session: "20260104-000000-local", id: "F2", body: "b", confirmed: true }) });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /F2 is on a local change, which has no PR to comment on/);
  const s = await (await fetch(`${base}/api/session?name=20260104-000000-local`)).json();
  assert.match(s.fix_prompts.F2, /### F2 MEDIUM: t2/);
  assert.match(s.fixes_md, /# Fix the findings of an adversarial review/);
  assert.ok(listSessions().find((x) => x.session === "20260104-000000-local").prs.includes("r (local)"));
  const missing = await fetch(`${base}/api/local?ref=${encodeURIComponent("local:/no/such/dir")}&codebase=${encodeURIComponent(OUT)}`);
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /no directory/);
  const bad = await fetch(`${base}/api/local?ref=${encodeURIComponent("local:x scope=wide")}`);
  assert.equal(bad.status, 400);
  assert.deepEqual(await (await fetch(`${base}/api/repos?codebase=${encodeURIComponent(OUT)}`)).json(), []);
});
