// The review itself: checkout (PRs and local changes), context, hunt pass, verify pass, report files.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRef, slug, prForFinding } from "./parse.js";
import { HUNT_SCHEMA, VERIFY_SCHEMA } from "./schemas.js";
import { Emitter } from "./emitter.js";
import { prView, prDiff } from "./gh.js";
import { DEFAULT_CODEBASE, expand, listRepos, ensureClone, worktreeForPr, removeWorktree, isCacheClone, addWorktree } from "./checkout.js";
import { claudeJson } from "./claude.js";
import { diffStats, renderDiffStats } from "./diffstat.js";
import { renderReport, sortKey, verdictOf, findingComment, fixPrompt, renderFixes, changeLabel } from "./report.js";
import { proveFinding, proofLine } from "./prove.js";
import { LANES, laneText, mergeHunts } from "./lanes.js";
import { describeLocal, localPr, localMeta, checkScope, SCOPES } from "./local.js";
import { compareFindings, pickPrevious } from "./delta.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..");
export const PROMPTS = path.join(ROOT, "prompts");
export const REVIEWS = process.env.ADVREVIEW_OUT || path.join(ROOT, "reviews");

export const DEFAULTS = {
  codebase: DEFAULT_CODEBASE, model: null, noVerify: false, parallel: 4,
  maxTurns: 200, verifyTurns: 60, keepWorkspace: false, lanes: Object.keys(LANES),
  prove: false, proveTurns: 80, scope: null, base: null, since: null, compare: true,
};

function loadPrompt(name, subs) {
  let text = fs.readFileSync(path.join(PROMPTS, name), "utf8");
  for (const [k, v] of Object.entries(subs)) text = text.split(`{{${k}}}`).join(v);
  return text;
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Write context.md. Exported so the shape can be tested without gh or claude.
 * @param {Array<{owner, repo, pr, worktree, diffFile, stats}>} group
 */
export function buildContext(group, sessionDir, label, codebase) {
  const ws = path.join(sessionDir, "ws");
  const locals = group.filter((g) => g.local).length;
  const lines = ["# PR group under review" + (label ? `: ${label}` : ""), ""];
  if (label) lines.push(`The human labeled this group **${label}**. Treat that as the feature name; the changes implement it together.`, "");
  lines.push(`Group of ${group.length} change(s): ${group.length - locals} PR(s), ${locals} local change(s). Workspace root: \`${ws}\``, "");
  if (locals) {
    lines.push("A local change is work on the developer's machine that has no PR yet. Review it exactly like a PR: its worktree is a snapshot of the change, its diff is against the commit it branched from, and its commit messages stand in for the PR body. Use `pr_number` 0 for its findings.", "");
  }
  const inGroup = new Set(group.map((g) => `${g.owner}/${g.repo}`.toLowerCase()));
  lines.push(`## Codebase root: \`${codebase}\``, "",
    "Every repository of the platform is checked out here. Repos with a PR in this group are listed below with their PR-head worktree; use the worktree for those. The other repos are at the developer's current local checkout, not necessarily the default branch. Use them to find consumers of anything the PRs change.", "");
  for (const r of listRepos(codebase)) {
    const mark = inGroup.has(r.slug.toLowerCase()) ? " (PR in this group, use its worktree)" : "";
    lines.push(`- \`${r.name}\` (${r.slug || "no github origin"})${mark}`);
  }
  lines.push("");
  for (const g of group) {
    const pr = g.pr;
    const files = pr.files.slice(0, 80).map((f) => `\`${f.path}\``).join(", ") + (pr.files.length > 80 ? " ..." : "");
    if (g.local) {
      const l = g.local;
      const scope = SCOPES[l.scope] || l.scope;
      lines.push(
        `## Local change ${g.owner}/${g.repo} (pr_number 0): ${pr.title}`, "",
        `- Developer's repository: \`${l.path}\` (read it, never write to it; review the worktree below)`,
        `- Branch: \`${l.branch}\`, scope \`${l.scope}\` (${scope})`,
        `- Base: \`${l.base_ref}\`, merge base ${l.base_sha.slice(0, 10)}${l.base_fallback ? " (no base branch found, so only uncommitted changes are under review)" : ""}`,
        `- Head: ${l.snapshot ? `snapshot commit ${pr.headRefOid.slice(0, 10)} of the working tree on top of HEAD ${l.head_commit.slice(0, 10)}` : `HEAD ${pr.headRefOid.slice(0, 10)}`}`,
        `- Commits since the base: ${l.commits}; uncommitted files in scope: ${l.uncommitted} (${l.untracked} untracked)`,
        `- Full checkout of the change: \`${g.worktree}\``,
        `- Diff file: \`${g.diffFile}\``,
        ...renderDiffStats(g.stats),
        `- Changed files (${pr.files.length}): ${files}`, "",
        "### Commit messages (the author's claims, not evidence)", "", (pr.body || "").trim() || "(none: the change is not committed yet)", "");
      continue;
    }
    lines.push(
      `## PR ${g.owner}/${g.repo}#${pr.number}: ${pr.title}`, "",
      `- URL: ${pr.url}`,
      `- Author: ${pr.author?.login}`,
      `- Base: \`${pr.baseRefName}\` @ ${pr.baseRefOid.slice(0, 10)}`,
      `- Head: \`${pr.headRefName}\` @ ${pr.headRefOid.slice(0, 10)}`,
      `- Full checkout at PR head: \`${g.worktree}\``,
      `- Diff file: \`${g.diffFile}\``,
      ...renderDiffStats(g.stats),
      `- Changed files (${pr.files.length}): ${files}`, "",
      "### PR body (the author's claims, not evidence)", "", (pr.body || "").trim() || "(empty)", "");
  }
  const ctx = path.join(sessionDir, "context.md");
  fs.writeFileSync(ctx, lines.join("\n"));
  return ctx;
}

function cleanup(group, ws, keep) {
  if (keep) return;
  for (const g of group) removeWorktree(g.clone, g.worktree);
  fs.rmSync(ws, { recursive: true, force: true });
}

/** The finding as the verifier sees it: without the lane list, so agreement between lanes cannot sway the verdict (NFR-1). */
function forVerify(f) {
  const { lanes, ...rest } = f;
  return rest;
}

async function pool(items, limit, fn) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < items.length) { const i = next++; results[i] = await fn(items[i]); }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

/**
 * Review one group of PRs. Returns the session directory.
 * @param {string} label
 * @param {string[]} prRefs
 * @param {object} opts  DEFAULTS overrides, plus sink (event callback) and quiet
 */
export async function reviewGroup(label, prRefs, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const refs = prRefs.map(parseRef);
  const codebase = expand(o.codebase || DEFAULT_CODEBASE);
  if (!fs.existsSync(codebase) || !fs.statSync(codebase).isDirectory()) throw new Error(`codebase root not found: ${codebase}`);

  // Local changes are resolved before the session exists: "nothing to review" should cost nothing and leave
  // no empty session behind. This reads git only; the developer's checkout is not changed.
  const locals = new Map();
  for (const r of refs.filter((x) => x.kind === "local")) {
    const d = describeLocal({ ...r, scope: checkScope(r.scope ?? o.scope ?? undefined), base: r.base ?? o.base }, codebase);
    if ([...locals.values()].some((x) => x.top === d.top)) throw new Error(`local change ${d.top} is listed twice; one local change per repository`);
    locals.set(r, d);
  }
  if (!label && locals.size && locals.size === refs.length) label = [...locals.values()].map((d) => `${d.repo} ${d.branch}`).join(" + ");

  const ts = timestamp();
  // Two reviews started in the same second (a quick re-review, two UI tabs) must not share a directory.
  const stem = path.join(REVIEWS, label ? `${ts}-${slug(label)}` : ts);
  let sessionDir = stem;
  for (let i = 2; fs.existsSync(sessionDir); i += 1) sessionDir = `${stem}-${i}`;
  const ws = path.join(sessionDir, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const emit = new Emitter(sessionDir, o.sink, o.quiet);
  const nPr = refs.length - locals.size;
  const kinds = [nPr ? `${nPr} PR${nPr === 1 ? "" : "s"}` : "", locals.size ? `${locals.size} local change${locals.size === 1 ? "" : "s"}` : ""].filter(Boolean).join(" + ");
  if (!o.quiet) {
    console.log("\n" + "=".repeat(100));
    console.log(`GROUP: ${label || "(unlabeled)"}  [${kinds}]`);
    console.log("=".repeat(100));
  }
  emit.emit("info", `session dir: ${sessionDir}`, "checkout", { session: sessionDir, label });

  const group = [];
  // Worktree names: the repo name when it is unique in the group, else suffixed with the PR number or "local".
  const repoName = (r) => (r.kind === "local" ? locals.get(r).repo : r.repo);
  const wtName = (r, n) => (refs.filter((x) => repoName(x) === repoName(r)).length === 1 ? repoName(r) : `${repoName(r)}-${n}`);
  try {
    for (const r of refs) {
      if (r.kind === "local") {
        const d = locals.get(r);
        const worktree = addWorktree(d.top, d.sha, path.join(ws, wtName(r, "local")));
        const diffFile = path.join(sessionDir, `${d.owner}__${d.repo}__local.diff`);
        fs.writeFileSync(diffFile, d.diff);
        const entry = { owner: d.owner, repo: d.repo, pr: localPr(d), clone: d.top, worktree, diffFile, stats: d.stats, local: localMeta(d) };
        group.push(entry);
        const what = [d.commits.length ? `${d.commits.length} commit(s)` : "", d.uncommitted.length ? `${d.uncommitted.length} uncommitted file(s)${d.untracked ? `, ${d.untracked} untracked` : ""}` : ""].filter(Boolean).join(" + ");
        emit.emit("ok", `${d.repo} (local) · ${d.branch} vs ${d.base.ref} @ ${d.base.sha.slice(0, 10)} · ${what} · ${d.stats.totals.files} files +${d.stats.totals.added} -${d.stats.totals.removed}`, "checkout");
        if (d.base.fallback) emit.emit("warn", `${d.repo}: no base branch found (tried origin/HEAD, ${["origin/main", "main"].join(", ")}, ...); reviewing uncommitted changes only. Pass --base to compare with a branch.`, "checkout");
        continue;
      }
      const { owner, repo, number } = r;
      const pr = prView(owner, repo, number);
      const clone = ensureClone(owner, repo, codebase);
      const worktree = worktreeForPr(clone, pr, path.join(ws, wtName(r, `pr${number}`)));
      const diffFile = path.join(sessionDir, `${owner}__${repo}__pr${number}.diff`);
      const diff = prDiff(owner, repo, number);
      fs.writeFileSync(diffFile, diff);
      const stats = diffStats(diff);
      group.push({ owner, repo, pr, clone, worktree, diffFile, stats });
      emit.emit("ok", `${repo}#${number} · ${isCacheClone(clone) ? "cloned" : "local clone"} · ${stats.totals.files} files +${stats.totals.added} -${stats.totals.removed} · ${pr.title}`, "checkout");
    }
  } catch (e) {
    emit.emit("error", String(e.message || e), "checkout");
    cleanup(group, ws, o.keepWorkspace);
    emit.close();
    throw e;
  }

  const ctx = buildContext(group, sessionDir, label, codebase);
  emit.emit("info", `codebase root: ${codebase} (${listRepos(codebase).length} repos visible)`, "checkout");

  const common = { cwd: ws, addDirs: [sessionDir, codebase], model: o.model, emit };
  let cost = 0;
  let turns = 0;
  // Every lane runs at once: each one is a full hunt of the whole group with its own focus (src/lanes.js).
  const lanes = o.lanes?.length ? o.lanes : DEFAULTS.lanes;
  const laneDir = path.join(sessionDir, "hunt-lanes");
  fs.mkdirSync(laneDir, { recursive: true });
  const laneErrors = [];
  const laneRuns = await pool(lanes, lanes.length, async (lane) => {
    try {
      const run = await claudeJson({ ...common,
        prompt: loadPrompt("hunt.md", { CONTEXT_FILE: ctx, WORKSPACE: ws, CODEBASE: codebase, LANE: laneText(lane) }),
        schema: HUNT_SCHEMA, maxTurns: o.maxTurns, tag: lanes.length > 1 ? `hunt ${lane}` : "hunt", phase: "hunt" });
      cost += run.cost;
      turns += run.turns;
      fs.writeFileSync(path.join(laneDir, `${lane}.json`), JSON.stringify(run.data, null, 2));
      emit.emit("ok", `lane ${lane} · ${run.data.findings.length} candidate(s) · ${(run.data.notes ?? []).length} note(s)`, "hunt", { tag: `hunt ${lane}` });
      return { lane, data: run.data };
    } catch (e) {
      laneErrors.push(`${lane}: ${e.message || e}`);
      emit.emit(lanes.length > 1 ? "warn" : "error", `hunt lane ${lane} failed: ${e.message || e}`, "hunt");
      return null;
    }
  });
  const ok = laneRuns.filter(Boolean);
  if (!ok.length) {
    const msg = `every hunt lane failed:\n${laneErrors.join("\n")}`;
    if (lanes.length > 1) emit.emit("error", msg, "hunt");
    cleanup(group, ws, o.keepWorkspace);
    emit.close();
    throw new Error(msg);
  }
  const hunt = mergeHunts(ok);
  const raw = ok.reduce((n, r) => n + r.data.findings.length, 0);
  hunt.lanes = { ran: lanes, ok: ok.map((r) => r.lane), raw_findings: raw };
  fs.writeFileSync(path.join(sessionDir, "hunt.json"), JSON.stringify(hunt, null, 2));

  const findings = hunt.findings;
  const notes = hunt.notes ?? [];
  const entries = group.map((g) => ({ owner: g.owner, repo: g.repo, number: g.pr.number, g }));
  findings.forEach((f, i) => {
    f.id = `F${i + 1}`;
    // A finding on a local change always carries pr_number 0, whatever number the model wrote.
    const e = prForFinding(entries, f);
    if (e) f.pr_number = e.number;
  });
  const specNote = hunt.spec.found ? `found, ${hunt.spec.requirements.length} reqs` : "not found";
  emit.emit("ok", `Hunt done · ${ok.length}/${lanes.length} lane(s) · ${findings.length} candidate finding(s) from ${raw} raw · ${notes.length} note(s) · spec ${specNote}`, "hunt", { findings: findings.length });

  if (findings.length && !o.noVerify) {
    let done = 0;
    await pool(findings, o.parallel, async (f) => {
      let v;
      try {
        const run = await claudeJson({ ...common, prompt: loadPrompt("verify.md", { CONTEXT_FILE: ctx, WORKSPACE: ws, CODEBASE: codebase, FINDING: JSON.stringify(forVerify(f), null, 2) }),
          schema: VERIFY_SCHEMA, maxTurns: o.verifyTurns, tag: `verify ${f.id}`, phase: "verify" });
        v = run.data;
        cost += run.cost;
        turns += run.turns;
      } catch (e) {
        emit.emit("warn", `verify ${f.id} failed, keeping finding as UNCERTAIN: ${e.message}`, "verify");
        v = { verdict: "UNCERTAIN", confidence: f.confidence, reasoning: `verify pass failed: ${e.message}`, evidence: "", severity: f.severity, failure_scenario: f.failure_scenario };
      }
      f.verification = v;
      let sevNote = "";
      if (v.verdict === "CONFIRMED") {
        if (v.severity !== f.severity) sevNote = ` · severity ${f.severity.toUpperCase()} → ${v.severity.toUpperCase()}`;
        f.severity = v.severity;
        f.failure_scenario = v.failure_scenario || f.failure_scenario;
      }
      done += 1;
      emit.emit("verdict", `${f.id} ${v.verdict} ${v.confidence}%${sevNote} · ${f.title}`, "verify", { id: f.id, verdict: v.verdict, done, total: findings.length });
    });
  }

  // Prove pass (opt-in): one run per surviving finding writes a test, the tool re-runs it at head and base.
  const proveTargets = o.prove ? findings.filter((f) => verdictOf(f) !== "REFUTED") : [];
  if (proveTargets.length) {
    const targets = proveTargets;
    const groupRefs = entries;
    emit.emit("info", `Prove pass · ${targets.length} finding(s) · runs PR code on this machine`, "prove");
    let done = 0;
    await pool(targets, o.parallel, async (f) => {
      const g = prForFinding(groupRefs, f)?.g;
      if (!g) {
        f.proof = { status: "could-not-run", regression: null, note: `no PR in this group matches ${f.repo}#${f.pr_number}`,
          test_file: "", test_code: "", command: "", reasoning: "", head: null, base: null, base_sha: null };
      } else {
        const r = await proveFinding(f, g, {
          sessionDir, ws, codebase, model: o.model, maxTurns: o.proveTurns, emit, keep: o.keepWorkspace,
          prompt: (subs) => loadPrompt("prove.md", { CONTEXT_FILE: ctx, WORKSPACE: ws, CODEBASE: codebase, ...subs }),
        });
        f.proof = r.proof;
        cost += r.cost;
        turns += r.turns;
      }
      done += 1;
      emit.emit("proof", proofLine(f), "prove", { id: f.id, status: f.proof.status, regression: f.proof.regression, done, total: targets.length });
    });
  }

  const prs = group.map((g) => {
    const p = { owner: g.owner, repo: g.repo, number: g.pr.number, url: g.pr.url, title: g.pr.title, head_sha: g.pr.headRefOid };
    if (g.local) { p.kind = "local"; p.local = g.local; }
    return p;
  });

  // Re-review delta: compare with the last session of the same change set (or the one --since names).
  let delta = null;
  if (o.compare !== false) {
    try {
      const prev = o.since ? readSession(o.since) : pickPrevious(sessionsOnDisk(), prs, path.basename(sessionDir));
      if (prev) {
        delta = compareFindings(prev.data, findings);
        emit.emit("info", `Compared with ${delta.previous}: ${delta.new} new · ${delta.still_open} still open · ${delta.not_reported_again.length} not reported again`, "done");
      }
    } catch (e) {
      emit.emit("warn", `could not compare with the previous review: ${e.message || e}`, "done");
    }
  }

  const result = {
    session: sessionDir, label, codebase, created: ts,
    prs,
    summary: hunt.summary, spec: hunt.spec, cross_pr_notes: hunt.cross_pr_notes, lanes: hunt.lanes,
    findings: [...findings].sort(sortKey),
    notes,
    cost_usd: Math.round(cost * 100) / 100, turns,
  };
  if (delta) result.delta = delta;
  fs.writeFileSync(path.join(sessionDir, "findings.json"), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(sessionDir, "report.md"), renderReport(result, false));
  const hasLocal = prs.some((p) => p.local);
  if (hasLocal) fs.writeFileSync(path.join(sessionDir, "fixes.md"), renderFixes(result));

  cleanup(group, ws, o.keepWorkspace);
  const live = findings.filter((f) => verdictOf(f) !== "REFUTED").length;
  const proven = findings.filter((f) => f.proof?.status === "reproduced").length;
  const provedNote = o.prove ? ` · ${proven} reproduced by a test` : "";
  emit.emit("done", `Saved ${path.basename(sessionDir)}/report.md · ${live} finding(s) reported${provedNote} · ${notes.length} note(s)`, "done", { session: sessionDir, findings: live });
  emit.close();

  if (!o.quiet) {
    console.log(renderReport(result, process.stdout.isTTY));
    console.log(`\nSaved: ${sessionDir}/report.md  ${sessionDir}/findings.json`);
    if (hasLocal && live) {
      console.log(`Fix prompt for Claude Code, one block per finding: ${sessionDir}/fixes.md`);
      console.log(`  claude "$(cat ${JSON.stringify(path.join(sessionDir, "fixes.md")).slice(1, -1)})"`);
    }
    if (prs.some((p) => !p.local)) console.log(`To post confirmed findings after reading them:  advreview post ${sessionDir}`);
  }
  return sessionDir;
}

/** Every session on disk with a readable findings.json, newest first: {name, data}. */
function sessionsOnDisk() {
  if (!fs.existsSync(REVIEWS)) return [];
  const out = [];
  for (const name of fs.readdirSync(REVIEWS).sort().reverse()) {
    try { out.push({ name, data: JSON.parse(fs.readFileSync(path.join(REVIEWS, name, "findings.json"), "utf8")) }); } catch { /* skip */ }
  }
  return out;
}

/** One session by directory name or path, for --since. */
function readSession(nameOrPath) {
  const dir = fs.existsSync(path.join(nameOrPath, "findings.json")) ? nameOrPath : path.join(REVIEWS, path.basename(nameOrPath));
  const fj = path.join(dir, "findings.json");
  if (!fs.existsSync(fj)) throw new Error(`--since: no findings.json in ${nameOrPath}`);
  return { name: path.basename(dir), data: JSON.parse(fs.readFileSync(fj, "utf8")) };
}

/** Load a saved session: findings.json, trace.jsonl, report.md, and the comment text of each finding. */
export function loadSession(name) {
  if (!name || name.includes("/") || name.includes("..")) throw new Error(`bad session name: ${name}`);
  const d = path.join(REVIEWS, name);
  const fj = path.join(d, "findings.json");
  if (!fs.existsSync(fj)) throw new Error(`no findings.json in ${name}`);
  const findings = JSON.parse(fs.readFileSync(fj, "utf8"));
  const trace = [];
  const tf = path.join(d, "trace.jsonl");
  if (fs.existsSync(tf)) {
    for (const line of fs.readFileSync(tf, "utf8").split("\n")) {
      try { if (line.trim()) trace.push(JSON.parse(line)); } catch { /* skip */ }
    }
  }
  const rm = path.join(d, "report.md");
  // The GitHub comment for each finding, rendered here so the UI never keeps its own copy of findingComment.
  const comments = {};
  const fix_prompts = {};
  for (const f of findings.findings ?? []) {
    try { comments[f.id] = findingComment(f); } catch { /* old or odd shape */ }
    try { fix_prompts[f.id] = fixPrompt(f, findings); } catch { /* old or odd shape */ }
  }
  let fixes_md = "";
  try { fixes_md = renderFixes(findings); } catch { /* old or odd shape */ }
  return { findings, trace, report_md: fs.existsSync(rm) ? fs.readFileSync(rm, "utf8") : "", comments, fix_prompts, fixes_md };
}

/** Past sessions, newest first. A session whose findings.json is unreadable or malformed is skipped, never fatal. */
export function listSessions() {
  if (!fs.existsSync(REVIEWS)) return [];
  const out = [];
  for (const name of fs.readdirSync(REVIEWS).sort().reverse()) {
    const fj = path.join(REVIEWS, name, "findings.json");
    if (!fs.existsSync(fj)) continue;
    let r;
    try { r = JSON.parse(fs.readFileSync(fj, "utf8")); } catch { continue; }
    if (!r || !Array.isArray(r.prs) || !Array.isArray(r.findings)) continue;
    out.push({ session: name, label: r.label || "", created: r.created,
      prs: r.prs.map(changeLabel),
      findings: r.findings.filter((f) => verdictOf(f) !== "REFUTED").length });
  }
  return out;
}
