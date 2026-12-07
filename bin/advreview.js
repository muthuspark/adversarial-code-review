#!/usr/bin/env node
// advreview CLI: review | post | serve
import fs from "node:fs";
import { parseArgs } from "node:util";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseGroups, localLine } from "../src/parse.js";
import { reviewGroup, DEFAULTS } from "../src/review.js";
import { postInteractive } from "../src/post.js";
import { serve } from "../src/server.js";
import { LANES, parseLanes } from "../src/lanes.js";
import { SCOPES, checkScope } from "../src/local.js";
import { failingFindings } from "../src/report.js";

const USAGE = `advreview: adversarial review of dependent GitHub PRs and local changes via the local claude CLI

Usage:
  advreview review                        (no arguments: the local changes of the repo you are in)
  advreview review <change> [<change> ...] [options]
  advreview review --input FILE | -       (pasted links; all of them form one group)
  advreview post <session-dir>            (interactive y/n/e/q per finding)
  advreview serve [port]                  (web UI, default 8765)

A <change> is one of:
  a GitHub PR       URL, owner/repo#N, or owner/repo/pull/N
  a local change    a directory inside a git repo (".", ~/code/api), or local:<dir or repo name>
                    [scope=S] [base=REF]. A bare repo name is looked up under the codebase root.
PRs and local changes mix in one group, so a local change can be reviewed together with the open PRs
it depends on. Local changes are reviewed before any PR exists: nothing is pushed or posted, and the
developer's index, working tree, branch and refs are never changed (the tool reviews a snapshot).

Options for local changes (each local change can override them with scope= and base=):
  --scope S            what to review, against the base:${Object.entries(SCOPES).map(([k, v]) => `
                         ${k.padEnd(10)} ${v}${k === "all" ? " (default)" : ""}`).join("")}
  --base REF           compare with the merge base of HEAD and REF (default: origin/HEAD, then origin/main,
                       origin/master, origin/develop, main, master, develop; none found: uncommitted only)

Options for review:
  --codebase DIR       parent dir of every platform repo (default ${DEFAULTS.codebase}, env ADVREVIEW_CODEBASE)
  --model NAME         claude model override
  --no-verify          skip the refutation pass
  --parallel N         verify passes at once (default ${DEFAULTS.parallel})
  --lanes LIST         hunt lanes run in parallel: all (default), single, or a comma list of
                       ${Object.keys(LANES).join(", ")}
  --max-turns N        turn cap per hunt lane (default ${DEFAULTS.maxTurns})
  --verify-turns N     verify pass turn cap (default ${DEFAULTS.verifyTurns})
  --prove              after verify, prove each surviving finding by execution: a model run writes one
                       test that drives the failure scenario, then advreview re-runs that test itself at
                       the PR head and at the commit the PR branched from. A finding whose test fails at
                       head and passes at base is a PROVEN REGRESSION and ranks first. This runs PR code
                       and its tests on this machine; use it only on PRs whose code you would run anyway.
  --prove-turns N      prove run turn cap (default ${DEFAULTS.proveTurns})
  --keep-workspace     keep repo worktrees under the session dir (and the proof worktrees under ws/prove)
  --since SESSION      compare with this earlier session instead of the last review of the same changes
  --no-compare         do not compare with an earlier review (by default, each finding is marked NEW or
                       STILL OPEN against the last review of the same PRs or local changes, and findings
                       not reported again are listed)
  --fail-on SEV        exit with status 2 when a finding at or above SEV survives (critical, high, medium,
                       none; default none). For a git pre-push hook or a CI step.
`;

/** A flag that must be a whole number of at least one. NaN would silently disable the verify pool. */
function intFlag(name, value, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer, got "${value}"`);
  return n;
}

function isDir(p) {
  try { return !/^local:/i.test(p) && fs.statSync(p).isDirectory(); } catch { return false; }
}

function insideGitRepo(dir) {
  return spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir, encoding: "utf8" }).stdout?.trim() === "true";
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") { process.stdout.write(USAGE); return; }

  if (cmd === "serve") { serve(intFlag("port", rest[0], 8765)); return; }

  if (cmd === "post") {
    if (!rest[0]) throw new Error("post needs a session directory");
    await postInteractive(rest[0]);
    return;
  }

  if (cmd === "review") {
    const { values, positionals } = parseArgs({
      args: rest, allowPositionals: true,
      options: {
        input: { type: "string", short: "i" }, codebase: { type: "string" }, model: { type: "string" },
        "no-verify": { type: "boolean" }, parallel: { type: "string" }, "max-turns": { type: "string" },
        "verify-turns": { type: "string" }, "keep-workspace": { type: "boolean" }, lanes: { type: "string" },
        prove: { type: "boolean" }, "prove-turns": { type: "string" },
        scope: { type: "string" }, base: { type: "string" }, since: { type: "string" },
        "no-compare": { type: "boolean" }, "fail-on": { type: "string" },
      },
    });
    const lanes = parseLanes(values.lanes);
    const scope = values.scope === undefined ? null : checkScope(values.scope);
    const failOn = values["fail-on"] ?? "none";
    failingFindings({ findings: [] }, failOn);   // validates the value before any work
    let text = "";
    if (values.input) text = values.input === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(values.input, "utf8");
    // A positional that is a directory is a local change; anything else is a PR ref or a label line.
    const lines = positionals.map((p) => (isDir(p) ? localLine(path.resolve(p)) : p));
    if (!values.input && !positionals.length) {
      if (!insideGitRepo(process.cwd())) {
        throw new Error("no changes given. Run inside a git repo to review its local changes, or pass PR refs, a repo directory, or --input FILE / --input - for pasted text");
      }
      lines.push(localLine(process.cwd()));
    }
    const groups = parseGroups(text + "\n" + lines.join("\n"));
    if (!groups.length) throw new Error("no PRs or local changes given. Pass PR refs, a repo directory, or --input FILE / --input - for pasted text");
    const [{ label, prs }] = groups;
    const session = await reviewGroup(label, prs, {
      codebase: values.codebase, model: values.model, noVerify: !!values["no-verify"],
      parallel: intFlag("parallel", values.parallel, DEFAULTS.parallel),
      maxTurns: intFlag("max-turns", values["max-turns"], DEFAULTS.maxTurns),
      verifyTurns: intFlag("verify-turns", values["verify-turns"], DEFAULTS.verifyTurns),
      keepWorkspace: !!values["keep-workspace"], lanes, prove: !!values.prove,
      proveTurns: intFlag("prove-turns", values["prove-turns"], DEFAULTS.proveTurns),
      scope, base: values.base ?? null, since: values.since ?? null, compare: !values["no-compare"],
    });
    const result = JSON.parse(fs.readFileSync(path.join(session, "findings.json"), "utf8"));
    const failing = failingFindings(result, failOn);
    if (failing.length) {
      process.stderr.write(`advreview: ${failing.length} finding(s) at or above ${failOn}: ${failing.map((f) => f.id).join(", ")} (--fail-on ${failOn})\n`);
      process.exitCode = 2;
    }
    return;
  }
  throw new Error(`unknown command: ${cmd}\n\n${USAGE}`);
}

main().catch((e) => { process.stderr.write(`error: ${e.message || e}\n`); process.exit(1); });
