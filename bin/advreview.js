#!/usr/bin/env node
// advreview CLI: review | post | serve
import fs from "node:fs";
import { parseArgs } from "node:util";
import { parseGroups } from "../src/parse.js";
import { reviewGroup, DEFAULTS } from "../src/review.js";
import { postInteractive } from "../src/post.js";
import { serve } from "../src/server.js";
import { LANES, parseLanes } from "../src/lanes.js";

const USAGE = `advreview: adversarial review of dependent GitHub PRs via the local claude CLI

Usage:
  advreview review <pr> [<pr> ...] [options]
  advreview review --input FILE | -       (pasted links; all of them form one group)
  advreview post <session-dir>            (interactive y/n/e/q per finding)
  advreview serve [port]                  (web UI, default 8765)

A <pr> is a GitHub PR URL, owner/repo#N, or owner/repo/pull/N.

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
`;

/** A flag that must be a whole number of at least one. NaN would silently disable the verify pool. */
function intFlag(name, value, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer, got "${value}"`);
  return n;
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
      },
    });
    const lanes = parseLanes(values.lanes);
    let text = "";
    if (values.input) text = values.input === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(values.input, "utf8");
    const groups = parseGroups(text + "\n" + positionals.join("\n"));
    if (!groups.length) throw new Error("no PRs given. Pass PR refs, or --input FILE / --input - for pasted text");
    const [{ label, prs }] = groups;
    await reviewGroup(label, prs, {
      codebase: values.codebase, model: values.model, noVerify: !!values["no-verify"],
      parallel: intFlag("parallel", values.parallel, DEFAULTS.parallel),
      maxTurns: intFlag("max-turns", values["max-turns"], DEFAULTS.maxTurns),
      verifyTurns: intFlag("verify-turns", values["verify-turns"], DEFAULTS.verifyTurns),
      keepWorkspace: !!values["keep-workspace"], lanes, prove: !!values.prove,
      proveTurns: intFlag("prove-turns", values["prove-turns"], DEFAULTS.proveTurns),
    });
    return;
  }
  throw new Error(`unknown command: ${cmd}\n\n${USAGE}`);
}

main().catch((e) => { process.stderr.write(`error: ${e.message || e}\n`); process.exit(1); });
