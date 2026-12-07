// Local changes: review what is in a repository on this machine before any PR exists.
//
// A local change is turned into the same two commits a PR has, a head and a base, so every later step
// (worktree, diff, context, hunt, verify, prove) runs unchanged:
//
//   head  a snapshot commit of the chosen scope, built with a throwaway index file. The developer's index,
//         working tree, branch and refs are never touched: `git add` writes only to the temporary index,
//         and `git commit-tree` writes an unreferenced commit object.
//   base  the merge base of HEAD and the base ref (--base, or origin/HEAD, origin/main, origin/master, ...).
//
// Scopes, from widest to narrowest:
//   all        committed + staged + unstaged + untracked (not ignored) files. What a PR would contain if
//              the developer committed everything now. The default.
//   tracked    as all, without untracked files.
//   staged     committed + what is in the index. What `git commit` would add.
//   committed  HEAD only. Unpushed commits on the branch.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { expand } from "./checkout.js";
import { diffStats } from "./diffstat.js";

export const SCOPES = {
  all: "committed, staged, unstaged and untracked changes",
  tracked: "committed, staged and unstaged changes to tracked files",
  staged: "committed and staged changes",
  committed: "committed changes only",
};
export const DEFAULT_SCOPE = "all";

/** Tried in order when no --base is given, after the remote's own default branch. */
export const BASE_CANDIDATES = ["origin/main", "origin/master", "origin/develop", "main", "master", "develop"];

const MAX_COMMITS = 50;
const MAX_BODY = 20000;
const IDENTITY = {
  GIT_AUTHOR_NAME: "advreview", GIT_AUTHOR_EMAIL: "advreview@localhost",
  GIT_COMMITTER_NAME: "advreview", GIT_COMMITTER_EMAIL: "advreview@localhost",
};

function git(args, cwd, env) {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
  });
}

/** stdout of a git command, trimmed, or null when it fails. */
function tryGit(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Throws with a useful message when scope is not one of SCOPES. */
export function checkScope(scope) {
  if (scope == null) return DEFAULT_SCOPE;
  if (!Object.hasOwn(SCOPES, scope)) throw new Error(`unknown scope "${scope}": use ${Object.keys(SCOPES).join(", ")}`);
  return scope;
}

/**
 * The top-level directory of the git repository a local ref points at. A bare name with no slash that is
 * not a directory here is looked up under the codebase root, so `local:api` finds `<codebase>/api`.
 */
export function resolveRepoDir(p, codebase) {
  const raw = String(p || ".").trim();
  let dir = expand(raw);
  const bare = !/[\\/~]/.test(raw) && raw !== "." && raw !== "..";
  if (bare && codebase && (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())) dir = path.join(expand(codebase), raw);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`local change: no directory ${raw}`);
  const top = tryGit(["rev-parse", "--show-toplevel"], dir);
  if (!top) throw new Error(`local change: ${dir} is not inside a git repository`);
  return fs.realpathSync(top);
}

/** owner/repo from a GitHub origin, else owner "local" and the directory name. */
export function repoIdentity(top) {
  const url = tryGit(["remote", "get-url", "origin"], top) || "";
  const m = url.match(/github\.com[:/]([^/]+)\/([^/\s]+?)(?:\.git)?$/);
  if (m) return { owner: m[1], repo: m[2], slug: `${m[1]}/${m[2]}` };
  return { owner: "local", repo: path.basename(top), slug: "" };
}

/** The branch name, or "detached at <sha>". */
export function currentBranch(top) {
  return tryGit(["symbolic-ref", "--short", "-q", "HEAD"], top) || `detached at ${(tryGit(["rev-parse", "--short", "HEAD"], top) || "?")}`;
}

/**
 * The commit to diff against: the merge base of head and the base ref. An explicit base that does not exist
 * is an error. Without one, the first candidate that exists wins; when none does, the base is HEAD itself,
 * so only uncommitted changes are reviewed.
 * @returns {{ref: string, sha: string, tip: string, fallback: boolean}}
 */
export function resolveBase(top, base, headSha) {
  const originHead = tryGit(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], top);
  const candidates = base ? [base] : [...new Set([originHead, ...BASE_CANDIDATES].filter(Boolean))];
  for (const ref of candidates) {
    const tip = tryGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], top);
    if (!tip) continue;
    const mb = tryGit(["merge-base", headSha, tip], top);
    if (mb) return { ref, sha: mb, tip, fallback: false };
    if (base) throw new Error(`local change: ${base} shares no history with HEAD in ${top}`);
  }
  if (base) throw new Error(`local change: base "${base}" is not a commit in ${top}`);
  return { ref: "HEAD", sha: headSha, tip: headSha, fallback: true };
}

/**
 * A commit holding the chosen scope, without touching the developer's index, working tree or refs.
 * Returns HEAD itself when the scope adds nothing on top of it.
 * @returns {{sha: string, head: string, dirty: boolean}}
 */
export function snapshot(top, scope, tmpDir) {
  const head = tryGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], top);
  if (!head) throw new Error(`local change: ${top} has no commits yet; commit once so there is a base to compare with`);
  if (scope === "committed") return { sha: head, head, dirty: false };

  const realIndex = path.resolve(top, git(["rev-parse", "--git-path", "index"], top).trim());
  const tmpIndex = path.join(tmpDir, `index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  if (fs.existsSync(realIndex)) fs.copyFileSync(realIndex, tmpIndex);
  const env = { GIT_INDEX_FILE: tmpIndex };
  let tree;
  try {
    if (scope === "all") git(["add", "-A", "--", "."], top, env);
    else if (scope === "tracked") git(["add", "-u", "--", "."], top, env);
    try {
      tree = git(["write-tree"], top, env).trim();
    } catch (e) {
      if (/unmerged|conflict/i.test(String(e.stderr || e.message))) {
        throw new Error(`local change: ${top} has unmerged paths; resolve the conflicts first, or review with scope=all`);
      }
      throw e;
    }
  } finally {
    fs.rmSync(tmpIndex, { force: true });
    fs.rmSync(tmpIndex + ".lock", { force: true });
  }
  if (tree === git(["rev-parse", "HEAD^{tree}"], top).trim()) return { sha: head, head, dirty: false };
  const sha = git(["commit-tree", tree, "-p", head, "-m", `advreview snapshot (${scope})`], top, IDENTITY).trim();
  return { sha, head, dirty: true };
}

/** Commits between base and head, newest first, capped. */
function commitsBetween(top, base, head) {
  if (base === head) return [];
  const out = tryGit(["log", "--no-merges", `--max-count=${MAX_COMMITS}`, "--format=%h%x1f%s%x1f%b%x1e", `${base}..${head}`], top) || "";
  return out.split("\x1e").map((c) => c.trim()).filter(Boolean).map((c) => {
    const [sha, subject, body] = c.split("\x1f");
    return { sha, subject: subject || "", body: (body || "").trim() };
  });
}

/** Lines of `git status --porcelain`, for the paths the scope adds beyond HEAD. */
function uncommittedFiles(top, head, sha) {
  if (head === sha) return [];
  return (tryGit(["diff", "--name-status", "--no-renames", head, sha], top) || "").split("\n").filter(Boolean)
    .map((l) => { const [st, ...p] = l.split("\t"); return { status: st, path: p.join("\t") }; });
}

/**
 * Everything the review needs to know about one local change, computed from git alone. No worktree yet.
 * @param {{path: string, scope?: string, base?: string}} ref
 * @param {string} codebase
 * @returns {object} {kind, top, owner, repo, slug, branch, scope, base, head, sha, dirty, commits, uncommitted,
 *   untracked, diff, files, stats, title, body, author}
 */
export function describeLocal(ref, codebase) {
  const scope = checkScope(ref.scope ?? DEFAULT_SCOPE);
  const top = resolveRepoDir(ref.path, codebase);
  const id = repoIdentity(top);
  const branch = currentBranch(top);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-index-"));
  let snap;
  try { snap = snapshot(top, scope, tmp); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  const base = resolveBase(top, ref.base || null, snap.head);
  const diff = git(["diff", "--no-color", "--no-ext-diff", "-M", base.sha, snap.sha], top);
  if (!diff.trim()) {
    const against = base.fallback ? "HEAD (no base branch found; pass --base)" : `${base.ref} (merge base ${base.sha.slice(0, 10)})`;
    throw new Error(`nothing to review in ${id.repo}: scope ${scope} on ${branch} matches ${against}`);
  }
  const files = (tryGit(["diff", "--name-only", "--no-renames", base.sha, snap.sha], top) || "").split("\n").filter(Boolean);
  const commits = commitsBetween(top, base.sha, snap.head);
  const uncommitted = uncommittedFiles(top, snap.head, snap.sha);
  let untracked = 0;
  if (scope === "all" && uncommitted.length) {
    const others = new Set((tryGit(["ls-files", "--others", "--exclude-standard", "--full-name"], top) || "").split("\n").filter(Boolean));
    untracked = uncommitted.filter((u) => others.has(u.path)).length;
  }
  const author = tryGit(["config", "user.name"], top) || os.userInfo().username;

  let title;
  if (commits.length === 1 && !uncommitted.length) title = commits[0].subject;
  else {
    const parts = [];
    if (commits.length) parts.push(`${commits.length} commit${commits.length === 1 ? "" : "s"}`);
    if (uncommitted.length) parts.push(`${uncommitted.length} uncommitted file${uncommitted.length === 1 ? "" : "s"}`);
    title = `${branch}: ${parts.join(" + ")}`;
  }
  const body = [];
  for (const c of commits) body.push(`- ${c.sha} ${c.subject}${c.body ? "\n\n" + c.body.replace(/^/gm, "  ") + "\n" : ""}`);
  let bodyText = body.join("\n").trim();
  if (bodyText.length > MAX_BODY) bodyText = bodyText.slice(0, MAX_BODY) + "\n... (truncated)";

  return {
    kind: "local", top, ...id, branch, scope, base, head: snap.head, sha: snap.sha, dirty: snap.dirty,
    commits, uncommitted, untracked, diff, files, stats: diffStats(diff), title, body: bodyText, author,
  };
}

/** The PR-shaped record the rest of the review reads. number 0 marks a local change. */
export function localPr(d) {
  return {
    number: 0, title: d.title, body: d.body, url: "", author: { login: d.author },
    baseRefName: d.base.ref, baseRefOid: d.base.sha, headRefName: `${d.branch} (${d.scope})`, headRefOid: d.sha,
    files: d.files.map((p) => ({ path: p })), isDraft: true, state: "LOCAL",
  };
}

/** What findings.json keeps about a local change, beside the usual PrRef fields. */
export function localMeta(d) {
  return {
    path: d.top, branch: d.branch, scope: d.scope, base_ref: d.base.ref, base_sha: d.base.sha,
    base_fallback: d.base.fallback, head_commit: d.head, snapshot: d.dirty,
    commits: d.commits.length, uncommitted: d.uncommitted.length, untracked: d.untracked,
  };
}

/** A short preview for the web UI: what would be reviewed, before any model run. */
export function previewLocal(ref, codebase) {
  const d = describeLocal(ref, codebase);
  return {
    repo: d.repo, slug: d.slug, path: d.top, branch: d.branch, scope: d.scope,
    base: d.base.ref, base_sha: d.base.sha.slice(0, 10), base_fallback: d.base.fallback,
    files: d.stats.totals.files, added: d.stats.totals.added, removed: d.stats.totals.removed,
    commits: d.commits.length, uncommitted: d.uncommitted.length, untracked: d.untracked,
  };
}
