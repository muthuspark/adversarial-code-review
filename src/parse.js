// PR reference, local change reference, and paste parsing.

const PR_URL = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/;
const PR_SHORT = /^([^/#]+)\/([^/#]+)#(\d+)$/;
const PR_PATH = /^([^/#]+)\/([^/#]+)\/pull\/(\d+)$/;

/** Parse one PR reference into {owner, repo, number}. Throws on garbage. */
export function parsePr(ref) {
  const s = ref.trim();
  const m = s.match(PR_URL) || s.match(PR_SHORT) || s.match(PR_PATH);
  if (!m) throw new Error(`cannot parse PR reference: ${ref}`);
  return { owner: m[1], repo: m[2].replace(/\.git$/, ""), number: Number(m[3]) };
}

/**
 * A local change: `local:<path or repo name>` with optional `scope=<scope>` and `base=<ref>` words after it.
 * The path is resolved later (src/local.js), against the codebase root when it is a bare repo name.
 */
const LOCAL = /^local:\s*(\S+)((?:\s+\S+)*)\s*$/i;

/** Parse one local change reference into {kind: "local", path, scope, base}. scope and base are null when absent. */
export function parseLocal(ref) {
  const m = String(ref).trim().match(LOCAL);
  if (!m) throw new Error(`cannot parse local change reference: ${ref}`);
  const out = { kind: "local", path: m[1], scope: null, base: null };
  for (const word of m[2].trim().split(/\s+/).filter(Boolean)) {
    const kv = word.match(/^(scope|base)=(.+)$/i);
    if (!kv) throw new Error(`local change ${m[1]}: unknown option "${word}"; use scope=<scope> or base=<ref>`);
    out[kv[1].toLowerCase()] = kv[2];
  }
  return out;
}

export function isLocalRef(ref) {
  return /^local:/i.test(String(ref).trim());
}

/** Parse any group entry: a local change, or a PR as {kind: "pr", owner, repo, number}. */
export function parseRef(ref) {
  return isLocalRef(ref) ? parseLocal(ref) : { kind: "pr", ...parsePr(ref) };
}

/** The `local:` line for a directory, as the CLI and the UI write it. */
export function localLine(dir, scope, base) {
  return `local:${dir}${scope ? ` scope=${scope}` : ""}${base ? ` base=${base}` : ""}`;
}

const LOOKS_LIKE_PR = /github\.com\/[^/]+\/[^/]+\/pull\/\d+/;
const LOOKS_LIKE_SHORT = /^[\w.-]+\/[\w.-]+#\d+$/;

/**
 * Turn pasted text into exactly one group: {label, prs}. `prs` holds PR references and `local:` lines alike.
 * Every PR or local line joins the group, whatever the blank lines around it.
 * The first plain text line, if any, is the label. Returns [] when no PR found.
 */
export function parseGroups(text) {
  let label = "";
  const prs = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (LOOKS_LIKE_PR.test(line) || LOOKS_LIKE_SHORT.test(line) || isLocalRef(line)) prs.push(line);
    else if (!label) label = line;
  }
  return prs.length ? [{ label, prs }] : [];
}

export function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

/**
 * The PR or local change a finding belongs to. Matches on repo name and number, with the owner too when the
 * finding carries one. When the number matches nothing but exactly one entry has that repo name, that entry
 * wins: a model that writes a PR number for a local change (number 0) still lands on the right change.
 */
export function prForFinding(prs, f) {
  const parts = String(f.repo || "").split("/");
  const name = String(parts.pop() || "").toLowerCase();
  const owner = parts.pop();
  const same = (p) => String(p.repo).toLowerCase() === name;
  const byRepo = prs.filter(same);
  return byRepo.find((p) => p.number === f.pr_number && (!owner || String(p.owner).toLowerCase() === owner.toLowerCase()))
    || byRepo.find((p) => p.number === f.pr_number)
    || (byRepo.length === 1 ? byRepo[0] : null);
}

/** True when a session's PR entry is a local change rather than a GitHub PR. */
export function isLocalEntry(p) {
  return Boolean(p && (p.local || p.kind === "local"));
}
