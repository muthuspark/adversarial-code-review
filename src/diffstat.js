// Deterministic facts about a unified diff, computed by the tool so the model never has to count.

const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs|testing)\/|(^|\/)test_[^/]*$|[._-](test|tests|spec)\.[^/]*$|Tests?\.[a-zA-Z]+$|Spec\.[a-zA-Z]+$|(^|\/)golden\//;

export function isTestPath(p) {
  return TEST_PATH.test(p);
}

/**
 * Parse `git diff` / `gh pr diff` output into per-file stats.
 * @param {string} text
 * @returns {{files: Array<{path: string, status: string, added: number, removed: number, test: boolean}>, totals: object}}
 */
export function diffStats(text) {
  const files = [];
  let cur = null;
  for (const line of String(text || "").split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git a\/(.*?) b\/(.*)$/);
      cur = { path: m ? m[2] : line.slice(11), status: "modified", added: 0, removed: 0, test: false };
      cur.test = isTestPath(cur.path);
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("new file mode")) cur.status = "added";
    else if (line.startsWith("deleted file mode")) cur.status = "deleted";
    else if (line.startsWith("rename from ") || line.startsWith("similarity index")) { if (cur.status === "modified") cur.status = "renamed"; }
    else if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    else if (line.startsWith("+")) cur.added += 1;
    else if (line.startsWith("-")) cur.removed += 1;
  }
  const by = (pred) => files.filter(pred);
  const tests = by((f) => f.test);
  const totals = {
    files: files.length,
    added: files.reduce((a, f) => a + f.added, 0),
    removed: files.reduce((a, f) => a + f.removed, 0),
    new_files: by((f) => f.status === "added").length,
    deleted_files: by((f) => f.status === "deleted").length,
    renamed_files: by((f) => f.status === "renamed").length,
    test_files: tests.length,
    new_test_files: tests.filter((f) => f.status === "added").length,
    existing_tests_touched: tests.filter((f) => f.status !== "added").map((f) => `${f.path} (${f.status}, +${f.added} -${f.removed})`),
  };
  return { files, totals };
}

/** Markdown lines for the context document. States facts the model must not recount. */
export function renderDiffStats(stats) {
  const t = stats.totals;
  const lines = [
    `- Diff stats (computed by the tool, authoritative): ${t.files} files, +${t.added} -${t.removed} lines; ` +
      `${t.new_files} new, ${t.deleted_files} deleted, ${t.renamed_files} renamed.`,
    `- Test files in the diff: ${t.test_files} (${t.new_test_files} new).` +
      (t.existing_tests_touched.length
        ? ` Existing test files modified or deleted: ${t.existing_tests_touched.map((s) => `\`${s}\``).join(", ")}. Read each one; a weakened or deleted assertion is a finding.`
        : " No existing test file was modified or deleted."),
  ];
  const deleted = stats.files.filter((f) => f.status === "deleted" && !f.test).map((f) => `\`${f.path}\``);
  if (deleted.length) lines.push(`- Deleted non-test files: ${deleted.join(", ")}. Grep the codebase root for every reference to each.`);
  return lines;
}
