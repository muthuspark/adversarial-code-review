// Report rendering for terminal and report.md.
const SEV_RANK = { critical: 0, high: 1, medium: 2 };
const V_RANK = { CONFIRMED: 0, UNCERTAIN: 1, REFUTED: 2 };

export function verdictOf(f) {
  return f.verification?.verdict ?? "CONFIRMED";
}

/** How many hunt lanes found this finding independently. Sessions from before lanes count as one. */
export function laneCount(f) {
  return Array.isArray(f.lanes) && f.lanes.length ? f.lanes.length : 1;
}

/**
 * Ranking by proof: a proven regression (fails at head, passes at base, in the tool's own re-run) first, then
 * any other reproduction, then findings without one. Sessions from before the prove pass rank 2 throughout.
 */
export function proofRank(f) {
  if (f.proof?.status !== "reproduced") return 2;
  return f.proof.regression === true ? 0 : 1;
}

/** The report flag for a proof, or "" when the finding has none worth flagging. */
export function proofFlag(f) {
  const p = f.proof;
  if (!p) return "";
  if (p.status === "reproduced") return p.regression === true ? "PROVEN REGRESSION" : "REPRODUCED";
  if (p.status === "not-reproduced") return "NOT REPRODUCED";
  return "";
}

/** Refuted findings sink to the bottom; among the rest a reproduction outranks any verdict a reader gave. */
export function sortKey(a, b) {
  const dead = (f) => (verdictOf(f) === "REFUTED" ? 1 : 0);
  return (dead(a) - dead(b))
    || (proofRank(a) - proofRank(b))
    || (V_RANK[verdictOf(a)] - V_RANK[verdictOf(b)])
    || (SEV_RANK[a.severity] - SEV_RANK[b.severity])
    || (laneCount(b) - laneCount(a))
    || (b.confidence - a.confidence);
}

export function wrap(s, indent = 0, width = 100) {
  const pad = " ".repeat(indent);
  const out = [];
  for (const para of String(s ?? "").trim().split("\n")) {
    if (!para.trim()) continue;
    let line = pad;
    for (const word of para.split(/\s+/)) {
      if (line.length + word.length + 1 > width && line.trim()) { out.push(line); line = pad + word; }
      else line += (line.trim() ? " " : "") + word;
    }
    out.push(line);
  }
  return out.join("\n");
}

export function renderReport(r, color) {
  const c = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const sevColor = { critical: "1;31", high: "31", medium: "33" };
  const out = [];
  out.push(c("1", "# Adversarial review" + (r.label ? `: ${r.label}` : "")));
  for (const p of r.prs) out.push(`- ${p.owner}/${p.repo}#${p.number}  ${p.title}  (${p.url})`);
  out.push("", c("1", "## Summary"), "", wrap(r.summary), "");
  if (r.cross_pr_notes?.trim()) out.push(c("1", "## Cross-PR contract check"), "", wrap(r.cross_pr_notes), "");

  const spec = r.spec;
  out.push(c("1", "## Spec compliance"), "");
  if (!spec.found) out.push("No spec found in PR bodies or diffs.");
  else {
    out.push(`Source: ${spec.source}`, "");
    const mark = { met: c("32", "MET    "), partial: c("33", "PARTIAL"), missing: c("31", "MISSING"), contradicted: c("1;31", "CONTRA ") };
    for (const q of spec.requirements) {
      out.push(`  ${mark[q.status]}  ${q.id}: ${q.text}`);
      if (q.status !== "met" && q.evidence) out.push(`           ${q.evidence}`);
    }
  }
  out.push("");

  const live = r.findings.filter((f) => verdictOf(f) !== "REFUTED");
  const dead = r.findings.filter((f) => verdictOf(f) === "REFUTED");
  const confirmed = live.filter((f) => f.verification?.verdict === "CONFIRMED").length;
  const uncertain = live.filter((f) => f.verification?.verdict === "UNCERTAIN").length;
  const unverified = live.filter((f) => !f.verification).length;
  const verdict = live.length ? `REVIEW NEEDED · ${live.length} finding${live.length === 1 ? "" : "s"}` : "PASS · no findings survived verification";
  out.push(c(live.length ? "1;33" : "1;32", `## ${verdict}`));
  const proven = live.filter((f) => proofRank(f) === 0).length;
  const reproduced = live.filter((f) => proofRank(f) === 1).length;
  const proved = live.filter((f) => f.proof).length;
  let counts = `${confirmed} confirmed · ${uncertain} uncertain · ${unverified} unverified · ${dead.length} refuted`;
  if (proved) counts += ` · proofs: ${proven} proven regression${proven === 1 ? "" : "s"}, ${reproduced} reproduced, ${proved - proven - reproduced} not reproduced or not run`;
  out.push(counts, "");
  out.push(c("1", `## Findings (${live.length} reported, ${dead.length} refuted on verify)`), "");
  if (!live.length) out.push("No finding survived verification.");
  for (const f of live) {
    const v = f.verification;
    const tag = v ? `[${v.verdict} ${v.confidence}%]` : `[unverified ${f.confidence}%]`;
    const flags = [];
    if (f.cross_pr) flags.push("CROSS-PR");
    if (f.spec_gap) flags.push("SPEC-GAP");
    for (const repo of f.affected_repos ?? []) flags.push(`AFFECTS ${repo}`);
    if (laneCount(f) > 1) flags.push(`${laneCount(f)} LANES`);
    if (proofFlag(f)) flags.push(proofFlag(f));
    let head = `${c(sevColor[f.severity], f.severity.toUpperCase())} · ${f.category} · ${f.title}  ${tag}`;
    if (flags.length) head += "  " + c("35", flags.join(" "));
    out.push(head);
    out.push(`  ${f.id} · ${f.repo}#${f.pr_number} · ${f.file}:${f.line}`);
    out.push(wrap(`Why it matters: ${f.problem}`, 2));
    out.push(wrap(`Fails when: ${f.failure_scenario}`, 2));
    if (f.suggested_fix?.trim()) out.push(wrap(`Fix: ${f.suggested_fix}`, 2));
    out.push(wrap(`Evidence: ${f.evidence}`, 2));
    if (v && v.verdict !== "CONFIRMED") out.push(wrap(`Verifier: ${v.reasoning}`, 2));
    if (f.proof) out.push(...renderProof(f.proof, c));
    out.push("");
  }
  if (dead.length) {
    out.push(c("90", "## Refuted (not reported)"));
    for (const f of dead) out.push(c("90", `- ${f.id} ${f.title}: ${f.verification.reasoning}`));
    out.push("");
  }

  const notes = r.notes ?? [];
  if (notes.length) {
    out.push(c("1", `## Notes (${notes.length}, below the reporting bar, not posted)`), "");
    for (const n of notes) {
      out.push(`- ${c("36", n.kind.toUpperCase())}  ${n.location}`);
      out.push(wrap(n.text, 4));
    }
    out.push("");
  }
  if (r.lanes?.ran?.length > 1) {
    const failed = r.lanes.ran.filter((l) => !r.lanes.ok.includes(l));
    out.push(c("90", `Hunt lanes: ${r.lanes.ok.join(", ")}${failed.length ? ` (failed: ${failed.join(", ")})` : ""} · ${r.lanes.raw_findings} raw candidates merged into ${r.findings.length}.`));
  }
  if (r.cost_usd != null) out.push(c("90", `Model cost $${Number(r.cost_usd).toFixed(2)} over ${r.turns ?? 0} turns.`), "");
  return out.join("\n");
}

/** The proof block under a finding in the terminal report and report.md. */
function renderProof(p, c) {
  const out = [wrap(`Proof: ${p.status}${p.status === "reproduced" ? ` (${p.note})` : `. ${p.note}`}. ${p.reasoning}`, 2)];
  if (p.test_file) out.push(`  Test: ${p.test_file}`);
  if (p.command) out.push(`  Run:  ${p.command}`);
  if (p.head) out.push(`  At PR head: exit ${p.head.exit_code ?? "none"} in ${p.head.seconds}s${p.base ? ` · at base ${String(p.base_sha || "").slice(0, 10)}: exit ${p.base.exit_code ?? "none"} in ${p.base.seconds}s` : ""}`);
  if (p.status === "reproduced" && p.head?.output) {
    for (const line of tail(p.head.output, 12).split("\n")) out.push(c("90", `    | ${line}`));
  }
  return out;
}

/** The last n lines of a text. */
function tail(text, n) {
  return String(text ?? "").trimEnd().split("\n").slice(-n).join("\n");
}

const FENCE = { js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx", ts: "typescript", tsx: "tsx", py: "python",
  java: "java", kt: "kotlin", go: "go", rb: "ruby", rs: "rust", cs: "csharp", php: "php", scala: "scala", swift: "swift", sh: "bash" };

/** A code fence longer than any run of backticks inside the text, so the text cannot close it early. */
function fenceFor(text) {
  return "`".repeat(Math.max(3, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length + 1)));
}

/** Markdown for a reproduction in a GitHub comment: what was shown, then the test and the output folded away. */
export function proofComment(p) {
  if (p?.status !== "reproduced" || !p.test_code) return "";
  const ext = String(p.test_file).split(".").pop().toLowerCase();
  const said = p.regression === true
    ? "this test fails at the PR head and passes on the commit the PR branched from"
    : "this test fails at the PR head";
  const fence = fenceFor(p.test_code);
  const name = String(p.test_file).replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch]));
  const lines = [
    `**Reproduced:** ${said}. advreview ran it itself, not the model.`, "",
    "<details><summary>Failing test <code>" + name + "</code></summary>", "",
    fence + (FENCE[ext] || ""), p.test_code.trimEnd(), fence, "",
    "Run from the repo root:", "", "```sh", p.command, "```", "",
  ];
  if (p.head?.output) {
    const out = tail(p.head.output, 30);
    lines.push(`Output at the PR head (exit ${p.head.exit_code}):`, "", fenceFor(out), out, fenceFor(out), "");
  }
  lines.push("</details>");
  return lines.join("\n");
}

export function findingComment(f) {
  const conf = f.verification ? f.verification.confidence : f.confidence;
  const parts = [
    `**${f.severity.toUpperCase()}: ${f.title}**  _(adversarial review, confidence ${conf}%)_`, "",
    f.problem, "",
    `**Fails when:** ${f.failure_scenario}`, "",
    `**Evidence:** ${f.evidence}`,
  ];
  if (f.suggested_fix?.trim()) parts.push("", `**Suggested fix:** ${f.suggested_fix}`);
  const proof = proofComment(f.proof);
  if (proof) parts.push("", proof);
  return parts.join("\n");
}
