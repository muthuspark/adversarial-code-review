// Hunt lanes: several independent hunt runs, each with one focus, merged into one hunt result.
//
// One hunt run covers every regression class with one context and one attention budget. In practice it
// stops early: saved sessions used 6 to 103 turns against a 200-turn cap, and 10 of 18 reported nothing. Lanes run
// the same hunt prompt in parallel, each told which steps it owns, so each class gets a full budget. Every
// lane still sees the whole group in one context, so cross-PR checks are not split. The merge here is pure
// code: duplicate findings collapse into one, and the lanes that found it are recorded in `lanes`.

/** Lane names and the focus text substituted into prompts/hunt.md as {{LANE}}. Order is the run order. */
export const LANES = {
  contracts: [
    "Your lane is **contracts**. You own Process steps 3, 4 and 5, and these regression classes:",
    "contract breaks, data and schema changes. Find every public contract the PRs change (route, field,",
    "status code, event, column, enum, config key, flag, shared export, message format), every consumer of",
    "it in the group and under the codebase root, and the effect of deploying the PRs in any order or alone.",
  ].join(" "),
  behavior: [
    "Your lane is **behavior**. You own Process step 2 and these regression classes: unintended behavior",
    "change on an existing path, null, empty, missing-key and boundary inputs, and error handling",
    "(swallowed exceptions, changed exception type, lost cleanup, missing rollback, partial writes). Walk",
    "each changed function line by line against each of its callers.",
  ].join(" "),
  state: [
    "Your lane is **state**. You own these regression classes: concurrency (shared mutable state, races",
    "between read and write, missing locks, non-idempotent retries), resource leaks (unclosed handles,",
    "unbounded caches, missing timeouts), and security regressions (weakened auth checks, injection,",
    "secrets in logs). Look at what runs at the same time as the changed code, not only what calls it.",
  ].join(" "),
  "tests-spec": [
    "Your lane is **tests-spec**. You own Process step 7 (the spec table) and these regression classes:",
    "tests deleted or weakened, changed paths with no test that exercises the new branch, and tests that",
    "depend on ordering, timing or environment. Check every testing or verification claim in the PR body",
    "against the checkout.",
  ].join(" "),
};

/** The lane whose `spec` table is trusted first when lanes disagree. */
export const SPEC_LANE = "tests-spec";

/** One lane that covers everything: the hunt as it ran before lanes existed. */
export const SINGLE = "single";
const SINGLE_TEXT = "You are the only hunt run for this group. You own every Process step and every regression class.";

const SHARED = [
  "Several hunt runs review this same group in parallel, each with its own focus. Process steps 1 and 8",
  "apply to every lane. Spend your turns on your lane. If you come across a defect outside your lane, report",
  "it anyway, but do not go looking for one.",
].join(" ");

/** The {{LANE}} text for a lane name. */
export function laneText(name) {
  if (name === SINGLE) return SINGLE_TEXT;
  const own = LANES[name];
  if (!own) throw new Error(`unknown lane: ${name}`);
  const spec = name === SPEC_LANE ? "" :
    " Another lane fills the spec table: return `spec` with `found` set to whether a spec exists, its `source`, and an empty `requirements` array.";
  return `${SHARED}\n\n${own}${spec}`;
}

/**
 * Parse the --lanes value: "all" (default), "single", or a comma-separated list of lane names.
 * Throws on an unknown or repeated name so a typo fails before any network call.
 */
export function parseLanes(value) {
  if (value === undefined || value === null || value === "" || value === "all") return Object.keys(LANES);
  if (value === SINGLE) return [SINGLE];
  const names = String(value).split(",").map((s) => s.trim()).filter(Boolean);
  if (!names.length) throw new Error(`--lanes needs lane names, got "${value}"`);
  const seen = new Set();
  for (const n of names) {
    if (!LANES[n]) throw new Error(`--lanes: unknown lane "${n}". Lanes: ${Object.keys(LANES).join(", ")}, or all, or single`);
    if (seen.has(n)) throw new Error(`--lanes: lane "${n}" given twice`);
    seen.add(n);
  }
  return names;
}

const SEV_RANK = { critical: 0, high: 1, medium: 2 };

/** Lines this close in the same file are treated as the same defect. */
export const LINE_WINDOW = 3;
/** Title word overlap (Jaccard) at or above which two findings in the same file are the same defect. */
export const TITLE_OVERLAP = 0.5;

const normRepo = (r) => String(r ?? "").toLowerCase().split("/").pop();
const normFile = (f) => String(f ?? "").replace(/^\.?\//, "").replace(/^[ab]\//, "").toLowerCase();
const words = (s) => new Set(String(s ?? "").toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);

function overlap(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let both = 0;
  for (const w of A) if (B.has(w)) both += 1;
  return both / (A.size + B.size - both);
}

/** Whether two findings from different lanes describe the same defect. */
export function sameDefect(a, b) {
  if (normRepo(a.repo) !== normRepo(b.repo) || a.pr_number !== b.pr_number) return false;
  if (normFile(a.file) !== normFile(b.file)) return false;
  return Math.abs((a.line ?? 0) - (b.line ?? 0)) <= LINE_WINDOW || overlap(a.title, b.title) >= TITLE_OVERLAP;
}

/** The better of two duplicate findings: higher severity, then higher confidence, then longer evidence. */
function better(a, b) {
  return (SEV_RANK[a.severity] - SEV_RANK[b.severity]) || (b.confidence - a.confidence)
    || (String(b.evidence).length - String(a.evidence).length);
}

const join = (parts) => parts.filter((p) => p.text?.trim()).map((p) => (parts.length > 1 ? `[${p.lane}] ` : "") + p.text.trim()).join("\n\n");

/**
 * Merge lane results into one result of HUNT_SCHEMA shape, plus `lanes` on each finding.
 * @param {Array<{lane: string, data: object}>} runs  successful lanes, in lane order
 */
export function mergeHunts(runs) {
  if (!runs.length) throw new Error("no hunt lane returned a result");
  const groups = [];   // {best, lanes:Set}
  for (const { lane, data } of runs) {
    for (const f of data.findings ?? []) {
      const g = groups.find((x) => !x.lanes.has(lane) && x.members.some((m) => sameDefect(m, f)));
      if (g) {
        g.members.push(f);
        g.lanes.add(lane);
        if (better(f, g.best) < 0) g.best = f;
      } else {
        groups.push({ best: f, members: [f], lanes: new Set([lane]) });
      }
    }
  }
  const findings = groups.map((g) => ({ ...g.best, lanes: [...g.lanes] }));

  const notes = [];
  const byKey = new Map();
  for (const { data } of runs) {
    for (const n of data.notes ?? []) {
      const key = `${n.kind}|${String(n.location).trim().toLowerCase()}`;
      const i = byKey.get(key);
      if (i === undefined) { byKey.set(key, notes.length); notes.push(n); }
      else if (String(n.text).length > String(notes[i].text).length) notes[i] = n;
    }
  }

  const specs = runs.map((r) => ({ lane: r.lane, spec: r.data.spec })).filter((s) => s.spec);
  const withReqs = specs.filter((s) => s.spec.found && s.spec.requirements?.length);
  const pick = withReqs.find((s) => s.lane === SPEC_LANE)
    ?? withReqs.sort((a, b) => b.spec.requirements.length - a.spec.requirements.length)[0]
    ?? specs.find((s) => s.spec.found) ?? specs[0];
  const spec = pick?.spec ?? { found: false, source: "", requirements: [] };

  return {
    summary: join(runs.map((r) => ({ lane: r.lane, text: r.data.summary }))),
    spec,
    cross_pr_notes: join(runs.map((r) => ({ lane: r.lane, text: r.data.cross_pr_notes }))),
    findings,
    notes,
  };
}
