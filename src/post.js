// Posting findings to GitHub. Only ever one at a time, only after a human confirmed that one.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { gh, ghEnv } from "./gh.js";
import { findingComment, verdictOf } from "./report.js";
import { loadSession } from "./review.js";
import { prForFinding, isLocalEntry } from "./parse.js";

export { prForFinding };

/** GitHub answers 422 when the file or line is not part of the diff at that commit. Anything else is a real failure. */
export function isPositionRejection(stderr) {
  return /HTTP 422|Validation Failed|pull_request_review_thread\.(line|path|diff_hunk)/i.test(String(stderr || ""));
}

/**
 * Post one finding. Inline at file:line on the reviewed commit. Falls back to a general PR comment only when
 * GitHub rejects the position (422); any other failure throws so a comment is never posted twice or blindly.
 */
export function postCommentApi(p, f, body) {
  const repo = `${p.owner}/${p.repo}`;
  const payload = { body, commit_id: p.head_sha, path: f.file, line: f.line, side: "RIGHT" };
  const r = spawnSync("gh", ["api", `repos/${repo}/pulls/${p.number}/comments`, "--method", "POST", "--input", "-"],
    { input: JSON.stringify(payload), env: ghEnv(p.owner, p.repo), encoding: "utf8" });
  if (r.status === 0) {
    let url = "";
    try { url = JSON.parse(r.stdout).html_url || ""; } catch { /* ignore */ }
    return { mode: "inline", url };
  }
  if (!isPositionRejection(r.stderr)) {
    throw new Error(`GitHub refused the inline comment on ${repo}#${p.number}: ${String(r.stderr || r.stdout).trim().slice(-400)}`);
  }
  const body2 = `\`${f.file}:${f.line}\`\n\n${body}`;
  const out = gh(["pr", "comment", String(p.number), "--repo", repo, "--body", body2], p.owner, p.repo).trim();
  return { mode: "general", url: out };
}

/** Post one finding of a saved session by id (used by the web server). */
export function postFinding(sessionName, findingId, body) {
  const r = loadSession(sessionName).findings;
  const f = r.findings.find((x) => x.id === findingId);
  if (!f) throw new Error(`no finding ${findingId}`);
  const p = prForFinding(r.prs, f);
  if (!p) throw new Error(`no PR for finding ${findingId}`);
  if (isLocalEntry(p)) throw new Error(`${findingId} is on a local change, which has no PR to comment on; use its fix prompt instead`);
  return postCommentApi(p, f, body);
}

function editText(text) {
  const editor = process.env.EDITOR || "vi";
  const file = path.join(os.tmpdir(), `advreview-${Date.now()}.md`);
  fs.writeFileSync(file, text);
  spawnSync(editor, [file], { stdio: "inherit" });
  return fs.readFileSync(file, "utf8");
}

/** Interactive CLI posting: y / n / e / q per finding. */
export async function postInteractive(sessionDir) {
  const name = path.basename(path.resolve(sessionDir));
  const r = loadSession(name).findings;
  const all = r.findings.filter((f) => verdictOf(f) !== "REFUTED");
  const live = all.filter((f) => !isLocalEntry(prForFinding(r.prs, f)));
  if (all.length > live.length) {
    console.log(`${all.length - live.length} finding(s) are on local changes, which have no PR; they are not posted. Fix prompt: ${path.join(path.resolve(sessionDir), "fixes.md")}`);
  }
  if (!live.length) { console.log("No findings to post."); return; }
  console.log(`${live.length} finding(s). For each: y=post  n=skip  e=edit body  q=quit\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let posted = 0;
  try {
    for (const f of live) {
      const p = prForFinding(r.prs, f);
      let body = findingComment(f);
      console.log("-".repeat(100));
      if (!p) { console.log(`${f.id}: no PR in this session matches ${f.repo}#${f.pr_number}, skipping`); continue; }
      console.log(`${f.id} ${f.severity.toUpperCase()} ${p.owner}/${p.repo}#${p.number} ${f.file}:${f.line}`);
      console.log(body.replace(/^/gm, "    "));
      let ans;
      for (;;) {
        ans = (await rl.question("post? [y/n/e/q] ")).trim().toLowerCase();
        if (ans === "e") { body = editText(body); console.log(body.replace(/^/gm, "    ")); continue; }
        break;
      }
      if (ans === "q") break;
      if (ans !== "y") continue;
      let res;
      try { res = postCommentApi(p, f, body); } catch (e) { console.log(`  not posted: ${e.message}`); continue; }
      console.log(res.mode === "inline" ? `  posted inline at ${f.file}:${f.line}  ${res.url}` : `  inline rejected by GitHub; posted as general PR comment  ${res.url}`);
      posted += 1;
    }
  } finally {
    rl.close();
  }
  console.log(`\nPosted ${posted} comment(s).`);
}
