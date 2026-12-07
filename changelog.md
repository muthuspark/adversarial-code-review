07.12.2026 - 1.6.0
------------------
New Features:
- The web UI report opens with the findings: a count per severity in the status line jumps to the first finding of that severity, and unmet spec requirements jump to the spec table.
- Keyboard review in the web UI: j/k move between findings, o opens one, x selects it for posting, c copies its fix prompt, e opens or closes all, t hides tool calls, ? lists the keys, and Cmd/Ctrl+Enter starts a review.
- The trace pane shows a step bar (Checkout, Hunt, Verify, Prove) with elapsed time, and the browser tab title shows progress, so a long run can sit in a background tab.
- The trace stops following new events while you scroll up to read, with a Jump to latest button, and Hide tool calls leaves only verdicts, notes and errors.
Fixed Bugs:
- Copy and post results show in a toast; a failed clipboard write or post is reported instead of failing silently or blocking with an alert.
- The web UI no longer overlaps text in the Review input pane on short windows; the pane scrolls instead.
- Report buttons no longer break onto two lines on narrow windows, and the three pane headers line up.
- The header tagline stays on one line instead of running under the mosaic.
Other Changes:
- The top-level fix button is now called Copy all fix prompts, so it reads differently from the per-finding one.
- Type sizes, pills and the Fix box in the web UI follow the design system's type scale and borders; the tab has a favicon.

07.12.2026 - 1.5.0
------------------
New Features:
- Review local changes before any PR exists: run `advreview review` with no arguments inside a repo, pass a repo directory, or add a `local:<dir or repo name>` line.
- Choose what to review with --scope (all, tracked, staged, committed) and what to compare with via --base; by default the base is the branch you started from (origin/HEAD, origin/main, main, ...).
- Local changes mix with PRs in one group, so unpushed work can be reviewed together with the open PRs it depends on.
- Your repo is never touched: the reviewer reads a snapshot commit built with a throwaway index, and you can keep editing while it runs.
- Every review is compared with the last review of the same changes: findings are flagged NEW or STILL OPEN, and earlier findings not reported again are listed.
- New flags --since SESSION to pick the review to compare with, and --no-compare to turn it off.
- Sessions with a local change write fixes.md, one prompt for Claude Code that fixes every finding; the web UI has Copy fix prompt buttons per finding and for all of them.
- New flag --fail-on critical|high|medium exits with status 2 when such a finding survives, for a pre-push hook or a CI step.
- The web UI has a local-change picker (repo, scope, base) with a live preview of the branch, base, commits, uncommitted files and line counts before you start.
Fixed Bugs:
- Two reviews started in the same second no longer share a session directory.
Other Changes:
- Findings on a local change are never posted to GitHub; `advreview post` skips them and points to fixes.md.
- A finding whose PR number does not match lands on the only change of its repo in the group.

07.12.2026 - 1.4.0
------------------
New Features:
- New --prove flag and "Prove findings" checkbox: every finding that survives verify gets a test written for it in a throwaway worktree, and advreview runs that test itself at the PR head and at the commit the PR branched from.
- A test that fails at the PR head and passes on the base is a PROVEN REGRESSION; it ranks above every other finding, whatever the verifier said.
- A test that fails on both is flagged REPRODUCED, and a claimed failure that passes when advreview re-runs it is flagged NOT REPRODUCED, so a model cannot fake a proof.
- The GitHub comment of a reproduced finding carries the failing test, the command to run it, and its output, folded away.
- The report and the web UI show proof counts, and each finding shows its proof, exit codes at head and base, the output tail and the test.
- Each proof is saved to proofs/<id>.json, with the test beside it, in the session directory.
- New flag --prove-turns caps each prove run (default 80).
Fixed Bugs:
- The terminal report's Findings heading now states how many findings were reported and how many verify refuted.
Other Changes:
- The web UI now posts the exact comment text the CLI would post, rendered by the server, instead of keeping its own copy.
- The prove pass is the only part of advreview that runs PR code; it is off unless asked for on each run.

07.12.2026 - 1.3.0
------------------
New Features:
- The hunt pass now runs as four parallel lanes (contracts, behavior, state, tests-spec), each with its own focus and full turn budget, to find more defects per review.
- Each lane still reads every PR of the group in one context, so cross-PR and cross-repo checks are not split up.
- Lane results are merged in code, not by a model: duplicate findings collapse into the stronger copy, and notes are deduped by kind and location.
- Findings found by more than one lane carry an "N LANES" flag in the report and the web UI, and sort ahead of single-lane findings of the same verdict and severity.
- New flag --lanes: all (default), single (the one-run hunt from 1.2), or a comma list of lane names.
- Each lane's raw output is saved to hunt-lanes/<lane>.json in the session directory.
- The report and the web UI show which lanes ran, which failed, and how many raw candidates were merged.
Other Changes:
- A failed lane is dropped with a warning; a session fails only when every lane fails.
- The verifier no longer sees which lanes found a finding, so lane agreement cannot sway its verdict.
- --max-turns now caps each lane, so a large review can cost up to four times the 1.2 hunt.
- Removed the OpenQodex configuration from the repository.
- Added a changelog.

26.11.2026 - 1.2.0
------------------
New Features:
- Notes: observations below the 50% reporting bar (risk, doc-gap, unverified-claim, pre-existing, scope) are listed at the end of the report and never posted.
- File counts, line counts, new and deleted files, and touched test files are computed by the tool and stated in the context, so the report no longer miscounts.
- PR bodies are treated as the author's claims; a "tested" line counts only when a test or commit in the checkout backs it.
- The hunt checks every path that reaches a changed shared function against the scope the PR body states.
- Negated spec requirements ("must not", "unchanged") need the same evidence as positive ones.
- A model run that hits its turn cap is resumed once and told to answer from what it already found, instead of losing the work.
- The report and the web UI show a pass or review-needed status line with confirmed, uncertain, unverified and refuted counts, plus the total model cost and turns.
Fixed Bugs:
- Posting fell back to a general PR comment on any error; it now falls back only when GitHub rejects the line position (422) and reports every other failure.
- A finding could be matched to the wrong PR when two repos shared a name; it is now matched on owner and repo.
- Non-numeric or zero values for --parallel, --max-turns, --verify-turns and the serve port were accepted silently; they are now rejected before any network call.
- The read-only allowlist matched command prefixes, so "ls" also admitted "lsof"; it now names exact commands.
- Fetching a local repo pruned the developer's remote-tracking branches; it no longer prunes.
- A session directory with a broken findings.json could break the History list; it is now skipped.
- A checkout failure partway through a group left worktrees behind; they are now removed.
Other Changes:
- The local server refuses state-changing requests without the x-advreview header, so another website cannot start a review or post a comment through it.
- Added unit tests for the CLI, model runner, diff stats, emitter, poster, report, review context and server.

20.10.2026 - 1.1.0
------------------
Other Changes:
- Restyled the web UI on the Skyfall AI design system: white canvas, near-black ink, one electric blue accent, hairline borders, Geist and Geist Mono fonts.
- Added a header mosaic that shimmers only while a review is running.
- Fixed trace rows of kind verdict picking up the finding verdict chip style.
- Rewrote the README around starting and using the web UI, with a screenshot and the accepted PR link forms.

19.10.2026 - 1.0.0
------------------
New Features:
- First release of advreview: adversarial review of one or more dependent GitHub PRs using the local claude CLI.
- Hunt pass: one model run reads every diff and the full checkout of each PR repo, plus every other repo under the codebase root, to find regressions.
- Verify pass: each candidate finding goes to a fresh model run told to refute it, giving a CONFIRMED, REFUTED or UNCERTAIN verdict.
- Spec check: requirements found in the PR group are marked met, partial, missing or contradicted.
- Report in the terminal and in report.md, with findings sorted by verdict, severity and confidence.
- Web UI on localhost:8765 with a live trace, the report, session history and a per-finding post dialog.
- Posting to GitHub only after a person confirms each comment, inline at the reviewed file and line.
- Repos are found under one codebase root by origin URL and checked out as worktrees, so the developer's own branches stay untouched.
- Node.js built-ins only, no npm dependencies, no build step.
