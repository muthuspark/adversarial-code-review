// Local changes: parsing, snapshots against a real git repo, and a whole review with a fake `claude` on PATH.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-local-out-"));
process.env.ADVREVIEW_OUT = OUT;
const { parseLocal, parseRef, parseGroups, localLine, prForFinding } = await import("../src/parse.js");
const { describeLocal, resolveRepoDir, checkScope, previewLocal } = await import("../src/local.js");
const { reviewGroup, buildContext, loadSession, listSessions } = await import("../src/review.js");
after(() => fs.rmSync(OUT, { recursive: true, force: true }));

/** main: a.js = "a". feat: one commit adds "b", then "x" is added unstaged, new.js untracked, staged.js staged. */
function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-local-"));
  const dir = path.join(root, "api");
  fs.mkdirSync(dir);
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@github.com:acme/api.git");
  fs.writeFileSync(path.join(dir, "a.js"), "a\n");
  git("add", "."); git("commit", "-qm", "init");
  git("checkout", "-qb", "feat");
  fs.appendFileSync(path.join(dir, "a.js"), "b\n");
  git("commit", "-qam", "feat: add b", "-m", "Tested on staging.");
  fs.writeFileSync(path.join(dir, "staged.js"), "s\n");
  git("add", "staged.js");
  fs.appendFileSync(path.join(dir, "a.js"), "x\n");
  fs.writeFileSync(path.join(dir, "new.js"), "n\n");
  fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.log\n");
  fs.writeFileSync(path.join(dir, "ignored.log"), "secret\n");
  return { root, dir, git };
}

const state = (r) => ({
  status: r.git("status", "--porcelain"),
  index: fs.readFileSync(path.join(r.dir, ".git", "index")).toString("base64"),
  refs: r.git("for-each-ref"),
  worktrees: r.git("worktree", "list"),
});

test("parseLocal reads a path with scope= and base=; parseGroups mixes local lines with PRs", () => {
  assert.deepEqual(parseLocal("local:~/code/api"), { kind: "local", path: "~/code/api", scope: null, base: null });
  assert.deepEqual(parseLocal("local: api scope=staged base=origin/develop"), { kind: "local", path: "api", scope: "staged", base: "origin/develop" });
  assert.throws(() => parseLocal("local:api colour=red"), /unknown option "colour=red"/);
  assert.equal(parseRef("acme/api#5").kind, "pr");
  assert.equal(parseRef("LOCAL:/x").kind, "local");
  assert.equal(localLine("/x", "staged", "main"), "local:/x scope=staged base=main");
  const [g] = parseGroups("My feature\nacme/web#9\n\nlocal:api scope=all\n");
  assert.equal(g.label, "My feature");
  assert.deepEqual(g.prs, ["acme/web#9", "local:api scope=all"]);
  assert.deepEqual(parseGroups("local:api"), [{ label: "", prs: ["local:api"] }]);
  assert.equal(checkScope(undefined), "all");
  assert.throws(() => checkScope("everything"), /unknown scope "everything": use all, tracked, staged, committed/);
});

test("prForFinding lands a finding with any PR number on the one local change of its repo", () => {
  const prs = [{ owner: "acme", repo: "api", number: 0, local: { path: "/x" } }, { owner: "acme", repo: "web", number: 9 }];
  assert.equal(prForFinding(prs, { repo: "acme/api", pr_number: 0 }), prs[0]);
  assert.equal(prForFinding(prs, { repo: "api", pr_number: 12 }), prs[0]);
  assert.equal(prForFinding(prs, { repo: "web", pr_number: 9 }), prs[1]);
  assert.equal(prForFinding(prs, { repo: "other", pr_number: 0 }), null);
});

test("describeLocal snapshots each scope without touching the index, working tree, refs or worktrees", () => {
  const r = repo();
  const before = state(r);
  const files = (scope) => describeLocal({ path: r.dir, scope }, r.root).files.sort();
  assert.deepEqual(files("all"), [".gitignore", "a.js", "new.js", "staged.js"]);
  assert.deepEqual(files("tracked"), ["a.js", "staged.js"]);
  assert.deepEqual(files("staged"), ["a.js", "staged.js"]);
  assert.deepEqual(files("committed"), ["a.js"]);
  const d = describeLocal({ path: r.dir }, r.root);
  assert.equal(d.owner, "acme");
  assert.equal(d.repo, "api");
  assert.equal(d.branch, "feat");
  assert.equal(d.base.ref, "main");
  assert.equal(d.base.sha, r.git("rev-parse", "main"));
  assert.equal(d.head, r.git("rev-parse", "HEAD"));
  assert.notEqual(d.sha, d.head, "uncommitted work becomes a snapshot commit");
  assert.equal(d.dirty, true);
  assert.equal(d.untracked, 2, "new.js and .gitignore are untracked; ignored.log is not reviewed");
  assert.equal(d.commits.length, 1);
  assert.match(d.body, /feat: add b\n\n {2}Tested on staging\./);
  assert.equal(d.title, "feat: 1 commit + 4 uncommitted files");
  assert.match(d.diff, /\+x/);
  assert.doesNotMatch(d.diff, /secret/);
  assert.deepEqual(state(r), before);
  fs.rmSync(r.root, { recursive: true, force: true });
});

test("describeLocal finds a bare repo name under the codebase root, takes --base, and falls back to HEAD", () => {
  const r = repo();
  assert.equal(resolveRepoDir("api", r.root), fs.realpathSync(r.dir));
  assert.throws(() => resolveRepoDir("nope", r.root), /no directory nope/);
  const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-norepo-"));
  assert.throws(() => resolveRepoDir(nonRepo, r.root), /is not inside a git repository/);
  assert.equal(describeLocal({ path: "api", base: "HEAD" }, r.root).files.length, 4, "base=HEAD reviews only uncommitted work");
  assert.throws(() => describeLocal({ path: "api", base: "nope" }, r.root), /base "nope" is not a commit/);
  r.git("branch", "-m", "main", "trunk");
  const d = describeLocal({ path: "api" }, r.root);
  assert.equal(d.base.fallback, true);
  assert.equal(d.base.ref, "HEAD");
  assert.throws(() => describeLocal({ path: "api", scope: "committed" }, r.root), /nothing to review in api: scope committed on feat matches HEAD/);
  fs.rmSync(r.root, { recursive: true, force: true });
  fs.rmSync(nonRepo, { recursive: true, force: true });
});

test("previewLocal summarises what a local line would review", () => {
  const r = repo();
  const p = previewLocal({ path: "api", scope: "tracked" }, r.root);
  assert.deepEqual({ repo: p.repo, branch: p.branch, scope: p.scope, base: p.base, files: p.files, commits: p.commits, untracked: p.untracked },
    { repo: "api", branch: "feat", scope: "tracked", base: "main", files: 2, commits: 1, untracked: 0 });
  fs.rmSync(r.root, { recursive: true, force: true });
});

test("buildContext labels a local change, its snapshot, and its commit messages as claims", () => {
  const r = repo();
  const d = describeLocal({ path: r.dir }, r.root);
  const session = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-lctx-"));
  const ctx = buildContext([{ owner: "acme", repo: "api", worktree: "/wt", diffFile: "/d.diff", stats: d.stats,
    pr: { number: 0, title: d.title, body: d.body, headRefOid: d.sha, files: d.files.map((p) => ({ path: p })) },
    local: { path: d.top, branch: "feat", scope: "all", base_ref: "main", base_sha: d.base.sha, base_fallback: false,
      head_commit: d.head, snapshot: true, commits: 1, uncommitted: 4, untracked: 2 } }], session, "", r.root);
  const text = fs.readFileSync(ctx, "utf8");
  assert.match(text, /Group of 1 change\(s\): 0 PR\(s\), 1 local change\(s\)/);
  assert.match(text, /## Local change acme\/api \(pr_number 0\): feat: 1 commit \+ 4 uncommitted files/);
  assert.match(text, /snapshot commit [0-9a-f]{10} of the working tree on top of HEAD/);
  assert.match(text, /### Commit messages \(the author's claims, not evidence\)\n\n- [0-9a-f]+ feat: add b/);
  fs.rmSync(r.root, { recursive: true, force: true });
  fs.rmSync(session, { recursive: true, force: true });
});

/**
 * A fake `claude` that answers the hunt with one finding (with a wrong PR number, which the tool must fix to 0)
 * and the verify pass with CONFIRMED. It also records whether the worktree it reads holds the uncommitted file.
 */
function fakeClaude(root, title) {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "claude"), `#!/usr/bin/env node
const fs = require("fs");
const prompt = process.argv[process.argv.indexOf("-p") + 1];
const sawSnapshot = fs.existsSync("api/new.js") && fs.readFileSync("api/a.js", "utf8").includes("x");
let out;
if (/^# Adversarial PR review: verify pass/.test(prompt)) {
  out = { verdict: "CONFIRMED", confidence: 80, reasoning: "traced", evidence: "a.js:3", severity: "high", failure_scenario: "x breaks" };
} else {
  out = { summary: "saw snapshot: " + sawSnapshot, cross_pr_notes: "", spec: { found: false, source: "", requirements: [] }, notes: [],
    findings: [{ id: "x", repo: "acme/api", pr_number: 7, file: "a.js", line: 3, severity: "medium", category: "behavior",
      title: ${JSON.stringify(title)}, problem: "p", failure_scenario: "f", evidence: "e", confidence: 70,
      cross_pr: false, spec_gap: false, affected_repos: [], suggested_fix: "drop x" }] };
}
console.log(JSON.stringify({ type: "result", structured_output: out, total_cost_usd: 0.01, num_turns: 1, session_id: "s" }));
`, { mode: 0o755 });
  return bin;
}

async function withPath(bin, fn) {
  const old = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${old}`;
  try { return await fn(); } finally { process.env.PATH = old; }
}

test("reviewGroup reviews a local change end to end, then marks the next review's findings against it", async () => {
  const r = repo();
  const before = state(r);
  const opts = { codebase: r.root, quiet: true, lanes: ["single"] };

  const s1 = await withPath(fakeClaude(r.root, "x line breaks the parser"), () => reviewGroup("", [`local:${r.dir}`], opts));
  const f1 = JSON.parse(fs.readFileSync(path.join(s1, "findings.json"), "utf8"));
  assert.match(path.basename(s1), /-api-feat$/, "an unlabeled local review is named after the repo and branch");
  assert.equal(f1.label, "api feat");
  assert.equal(f1.summary, "saw snapshot: true", "the reviewer read a worktree holding the uncommitted and untracked files");
  assert.equal(f1.prs[0].kind, "local");
  assert.equal(f1.prs[0].number, 0);
  assert.equal(f1.prs[0].local.branch, "feat");
  assert.equal(f1.prs[0].local.scope, "all");
  assert.equal(f1.findings[0].pr_number, 0, "the model's wrong PR number is corrected to the local change");
  assert.equal(f1.delta, undefined, "first review: nothing to compare with");
  assert.ok(fs.existsSync(path.join(s1, "acme__api__local.diff")));
  const fixes = fs.readFileSync(path.join(s1, "fixes.md"), "utf8");
  assert.match(fixes, /# Fix the findings of an adversarial review/);
  assert.match(fixes, /### F1 HIGH: x line breaks the parser\n\nFile: `a\.js:3` in `.*api`/);
  assert.match(fs.readFileSync(path.join(s1, "report.md"), "utf8"), /- acme\/api \(local\) {2}feat: 1 commit \+ 4 uncommitted files/);
  assert.deepEqual(state(r), before, "index, working tree, refs and worktrees are as they were");

  const loaded = loadSession(path.basename(s1));
  assert.match(loaded.fix_prompts.F1, /Suggested fix: drop x/);
  assert.match(loaded.fixes_md, /F1 HIGH/);
  assert.deepEqual(listSessions().find((s) => s.session === path.basename(s1)).prs, ["api (local)"]);

  // Second review of the same change: the same defect is still open.
  const s2 = await withPath(fakeClaude(r.root, "x line breaks the parser"), () => reviewGroup("", [`local:${r.dir}`], opts));
  const f2 = JSON.parse(fs.readFileSync(path.join(s2, "findings.json"), "utf8"));
  assert.deepEqual(f2.findings[0].delta, { status: "still-open", previous_id: "F1" });
  assert.equal(f2.delta.previous, path.basename(s1));
  assert.equal(f2.delta.still_open, 1);

  // Third review with --since the first and a different defect far away: new, and F1 not reported again.
  fs.writeFileSync(path.join(r.root, "bin", "claude"), fs.readFileSync(path.join(r.root, "bin", "claude"), "utf8")
    .replace('file: "a.js", line: 3', 'file: "new.js", line: 1'));
  const s3 = await withPath(path.join(r.root, "bin"), () => reviewGroup("", [`local:${r.dir}`], { ...opts, since: s1 }));
  const f3 = JSON.parse(fs.readFileSync(path.join(s3, "findings.json"), "utf8"));
  assert.deepEqual(f3.findings[0].delta, { status: "new" });
  assert.equal(f3.delta.previous, path.basename(s1));
  assert.deepEqual(f3.delta.not_reported_again.map((g) => g.id), ["F1"]);
  assert.match(fs.readFileSync(path.join(s3, "report.md"), "utf8"), /## Since the last review .*\n\n1 new · 0 still open · 1 not reported again/);
  assert.deepEqual(state(r), before);
  fs.rmSync(r.root, { recursive: true, force: true });
});

test("reviewGroup refuses a clean repo before creating a session", async () => {
  const r = repo();
  const n = fs.readdirSync(OUT).length;
  await assert.rejects(reviewGroup("", [`local:${r.dir} scope=committed base=HEAD`], { codebase: r.root, quiet: true }),
    /nothing to review in api: scope committed on feat matches HEAD/);
  await assert.rejects(reviewGroup("", [`local:${r.dir}`, `local:${r.dir}/.`], { codebase: r.root, quiet: true }), /listed twice/);
  assert.equal(fs.readdirSync(OUT).length, n);
  fs.rmSync(r.root, { recursive: true, force: true });
});
