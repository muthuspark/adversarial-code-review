// Re-review delta: what changed since the last review of the same changes. Pure: no git, no model.
//
// The loop before a PR is review, fix, review again. A second report that lists everything from scratch
// makes the developer re-read findings they already fixed or already dismissed. This module matches the
// new session's findings against the previous session of the same change set and marks each one:
//
//   new          not in the previous review
//   still-open   the previous review reported the same defect (same repo, file, and nearby line or
//                similar title, the rule the lane merge uses)
//
// and lists the previous findings that were not reported again. "Not reported again" is not "fixed": a
// model run can miss a defect another run found. The report says exactly that.
import { sameDefect } from "./lanes.js";

/** One stable key per group entry: a PR by owner/repo#number, a local change by its directory. */
export function changeKey(p) {
  if (p.local?.path) return `local:${p.local.path}`;
  return `${p.owner}/${p.repo}#${p.number}`.toLowerCase();
}

/** The key of a whole change set, independent of order. Two sessions with the same key reviewed the same changes. */
export function groupKey(prs) {
  return (prs ?? []).map(changeKey).sort().join("|");
}

const isLive = (f) => (f.verification?.verdict ?? "CONFIRMED") !== "REFUTED";

/** A finding with the repo and PR number as the matcher reads them; a local change is always PR 0. */
const key = (f) => ({ ...f, pr_number: f.pr_number ?? 0 });

/**
 * Mark each live finding of `cur` as new or still-open against `prev`, in place, and return the summary.
 * @param {object} prev  the previous session's findings.json
 * @param {object[]} findings  this session's findings (mutated: `delta` is set on each live one)
 * @returns {{previous: string, previous_created: string, new: number, still_open: number,
 *   not_reported_again: Array<{id, title, severity, repo, file, line}>}}
 */
export function compareFindings(prev, findings) {
  const before = (prev.findings ?? []).filter(isLive);
  const used = new Set();
  let fresh = 0;
  let open = 0;
  for (const f of findings) {
    if (!isLive(f)) continue;
    const i = before.findIndex((p, j) => !used.has(j) && sameDefect(key(p), key(f)));
    if (i >= 0) {
      used.add(i);
      f.delta = { status: "still-open", previous_id: before[i].id };
      open += 1;
    } else {
      f.delta = { status: "new" };
      fresh += 1;
    }
  }
  const gone = before.filter((_, j) => !used.has(j))
    .map((p) => ({ id: p.id, title: p.title, severity: p.verification?.severity ?? p.severity, repo: p.repo, file: p.file, line: p.line }));
  const name = String(prev.session || "").split(/[\\/]/).pop();
  return { previous: name, previous_created: prev.created || "", new: fresh, still_open: open, not_reported_again: gone };
}

/**
 * The newest earlier session with the same change set, or null.
 * @param {Array<{name: string, data: object}>} sessions  newest first
 * @param {object[]} prs  this session's PR entries
 * @param {string} self  this session's directory name, never picked
 */
export function pickPrevious(sessions, prs, self) {
  const want = groupKey(prs);
  return sessions.find((s) => s.name !== self && Array.isArray(s.data?.prs) && Array.isArray(s.data?.findings)
    && groupKey(s.data.prs) === want) ?? null;
}
