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

export function sortKey(a, b) {
  return (V_RANK[verdictOf(a)] - V_RANK[verdictOf(b)])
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
  out.push(`${confirmed} confirmed · ${uncertain} uncertain · ${unverified} unverified · ${dead.length} refuted`, "");
  out.push(c("1", "## Findings"), "");
  if (!live.length) out.push("No finding survived verification.");
  for (const f of live) {
    const v = f.verification;
    const tag = v ? `[${v.verdict} ${v.confidence}%]` : `[unverified ${f.confidence}%]`;
    const flags = [];
    if (f.cross_pr) flags.push("CROSS-PR");
    if (f.spec_gap) flags.push("SPEC-GAP");
    for (const repo of f.affected_repos ?? []) flags.push(`AFFECTS ${repo}`);
    if (laneCount(f) > 1) flags.push(`${laneCount(f)} LANES`);
    let head = `${c(sevColor[f.severity], f.severity.toUpperCase())} · ${f.category} · ${f.title}  ${tag}`;
    if (flags.length) head += "  " + c("35", flags.join(" "));
    out.push(head);
    out.push(`  ${f.id} · ${f.repo}#${f.pr_number} · ${f.file}:${f.line}`);
    out.push(wrap(`Why it matters: ${f.problem}`, 2));
    out.push(wrap(`Fails when: ${f.failure_scenario}`, 2));
    if (f.suggested_fix?.trim()) out.push(wrap(`Fix: ${f.suggested_fix}`, 2));
    out.push(wrap(`Evidence: ${f.evidence}`, 2));
    if (v && v.verdict !== "CONFIRMED") out.push(wrap(`Verifier: ${v.reasoning}`, 2));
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

export function findingComment(f) {
  const conf = f.verification ? f.verification.confidence : f.confidence;
  const parts = [
    `**${f.severity.toUpperCase()}: ${f.title}**  _(adversarial review, confidence ${conf}%)_`, "",
    f.problem, "",
    `**Fails when:** ${f.failure_scenario}`, "",
    `**Evidence:** ${f.evidence}`,
  ];
  if (f.suggested_fix?.trim()) parts.push("", `**Suggested fix:** ${f.suggested_fix}`);
  return parts.join("\n");
}
