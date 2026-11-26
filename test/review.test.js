import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildContext } from "../src/review.js";
import { diffStats } from "../src/diffstat.js";
import { listRepos, findLocalRepo } from "../src/checkout.js";

function makeRepo(root, name, origin) {
  const d = path.join(root, name);
  fs.mkdirSync(d);
  execFileSync("git", ["init", "-q", d]);
  if (origin) execFileSync("git", ["-C", d, "remote", "add", "origin", origin]);
  return d;
}

test("listRepos and findLocalRepo match by origin, case-insensitive, with or without .git", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-cb-"));
  makeRepo(root, "api", "git@github.com:Acme/API.git");
  makeRepo(root, "web", "https://github.com/acme/web");
  makeRepo(root, "local-only", null);
  fs.mkdirSync(path.join(root, "not-a-repo"));
  const repos = listRepos(root);
  assert.deepEqual(repos.map((r) => [r.name, r.slug]), [["api", "Acme/API"], ["local-only", ""], ["web", "acme/web"]]);
  assert.equal(findLocalRepo("acme", "api", root), path.join(root, "api"));
  assert.equal(findLocalRepo("ACME", "web", root), path.join(root, "web"));
  assert.equal(findLocalRepo("acme", "nope", root), null);
  assert.deepEqual(listRepos(path.join(root, "missing")), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test("buildContext writes the diff facts, marks PR repos, and labels the PR body as a claim", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-ctx-"));
  const codebase = path.join(root, "cb"); fs.mkdirSync(codebase);
  makeRepo(codebase, "api", "git@github.com:acme/api.git");
  makeRepo(codebase, "web", "git@github.com:acme/web.git");
  const session = path.join(root, "session"); fs.mkdirSync(session);
  const diff = "diff --git a/src/test/XTest.java b/src/test/XTest.java\nindex 1..2 100644\n--- a/src/test/XTest.java\n+++ b/src/test/XTest.java\n@@ -1 +1 @@\n-a\n+b\n";
  const pr = { number: 7, title: "T", url: "u", author: { login: "me" }, baseRefName: "main", baseRefOid: "b".repeat(40),
    headRefName: "feat", headRefOid: "h".repeat(40), files: [{ path: "src/test/XTest.java" }], body: "Tested in prod." };
  const ctx = buildContext([{ owner: "acme", repo: "api", pr, worktree: "/wt", diffFile: "/d.diff", stats: diffStats(diff) }], session, "Feature", codebase);
  const text = fs.readFileSync(ctx, "utf8");
  assert.match(text, /# PR group under review: Feature/);
  assert.match(text, /- `api` \(acme\/api\) \(PR in this group, use its worktree\)/);
  assert.match(text, /- `web` \(acme\/web\)\n/);
  assert.match(text, /Diff stats \(computed by the tool, authoritative\): 1 files, \+1 -1 lines/);
  assert.match(text, /Existing test files modified or deleted: `src\/test\/XTest.java \(modified, \+1 -1\)`/);
  assert.match(text, /### PR body \(the author's claims, not evidence\)\n\nTested in prod\./);
  fs.rmSync(root, { recursive: true, force: true });
});
