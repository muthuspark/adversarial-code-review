# advreview: Software Requirements Specification

| Field | Value |
|---|---|
| Document | SRS for advreview, adversarial pull-request review tool |
| Version | 1.5 |
| Status | Baseline, matches the code as of 2026-12-07 |
| Format | IEEE 29148 style: introduction, overall description, specific requirements, verification |
| Owner | Muthukrishnan Thukkaram |
| Related | `ARCHITECTURE.md` (design), `README.md` (usage), `package.json`, `prompts/hunt.md`, `prompts/verify.md`, `prompts/prove.md` |

Requirement language: **shall** is mandatory, **should** is recommended, **may** is optional. Each requirement has an ID for traceability. Acceptance criteria use Given / When / Then.

---

## 1. Introduction

### 1.1 Purpose

This document specifies the requirements for advreview, a tool that reviews a set of dependent GitHub pull requests adversarially and reports defects that have a high probability of causing a regression or bug if merged. It is written for the maintainers of the tool and for reviewers who want to know what the tool guarantees.

### 1.2 Scope

advreview covers:

- Taking a set of pull-request links from a human reviewer.
- Reviewing local changes that have no PR yet (committed, staged, unstaged and untracked work in a repository on the reviewer's machine), alone or together with PRs.
- Checking out every PR at its head commit, with full repository history.
- Running an adversarial review over the whole set in one context, using the locally installed `claude` CLI.
- Validating the PRs against a specification when one is part of the set.
- Checking dependent projects in the same codebase for consumers that the PRs break.
- Verifying each candidate finding in a separate, independent pass.
- When the reviewer asks for it, proving each surviving finding by execution: a test written for it and run by the tool at the PR head and at the commit the PR branched from.
- Presenting the findings to the human in a terminal and in a local web page.
- Posting selected findings to GitHub as review comments, one at a time, each after explicit human confirmation.
- Comparing a review with the last review of the same changes, so a re-review shows which findings are new and which are still open.

advreview does not cover:

- Automated merge decisions. (`--fail-on` gives an exit code a hook or CI step may act on; the decision stays with that step.)
- Fixing code. advreview writes fix prompts for a coding agent; it never edits the reviewer's code.
- Style, formatting, or naming review.
- Running tests, builds, or any code from the PRs, except in the prove pass, which runs only when the reviewer asks for it (FR-57).

### 1.3 Definitions

| Term | Meaning |
|---|---|
| PR | A GitHub pull request, identified by owner, repository, and number. |
| Group | The complete set of PRs and local changes given for one review. Always reviewed as one unit. |
| Local change | Work in a git repository on the reviewer's machine that has no PR yet, reviewed as if it were a PR with number 0. |
| Scope | Which part of a local change is reviewed: `all` (committed, staged, unstaged and untracked), `tracked` (no untracked files), `staged` (committed and staged), `committed` (commits only). |
| Snapshot | A commit object holding a local change's scope on top of HEAD, built with a throwaway index file and referenced by nothing. The head of a local change. |
| Base (local change) | The merge base of HEAD and the base ref: `--base`, or the first that exists of `origin/HEAD`, `origin/main`, `origin/master`, `origin/develop`, `main`, `master`, `develop`, or HEAD itself when none does. |
| Re-review delta | The comparison of a session's findings with the newest earlier session of the same change set: each live finding is NEW or STILL OPEN, and earlier findings not reported again are listed. |
| Session | One review run and its output directory under `reviews/`. |
| Codebase root | A directory holding every repository of the platform, one clone per subdirectory. Default `~/workspace/git`. |
| PR repo | A repository that has a PR in the group. |
| Dependent project | A repository under the codebase root that has no PR in the group. |
| Worktree | A git worktree of a PR repo at the PR head commit, created for the session. |
| Hunt pass | The first `claude -p` run. Reads everything and emits candidate findings. |
| Verify pass | One `claude -p` run per candidate finding, instructed to refute it. |
| Prove pass | Opt-in. One `claude -p` run per non-refuted finding, in its own worktree, that writes a test for the finding; the tool then runs that test itself. |
| Proof | The outcome of the prove pass for one finding: reproduced, not-reproduced, or could-not-run, with the test and the tool's own runs. |
| Proven regression | A proof whose test fails at the PR head and passes at the merge base, in the tool's own runs. |
| Finding | A reported defect with file, line, severity, failure scenario, evidence, and confidence. |
| Spec | Requirements the PRs claim to implement, found in a PR body or in a spec file in the group's diffs. |
| Trace | The ordered list of events a session emits: checkouts, tool calls, model notes, verdicts. |
| Claude CLI | The `claude` command-line tool, logged in with the reviewer's account. |

### 1.4 References

- `ARCHITECTURE.md`: component, sequence, state, and class diagrams.
- asdlc.io, "Adversarial Code Review" pattern: the critic-agent model this tool follows.
- GitHub REST API, pull request review comments endpoint.
- Claude Code CLI documentation, `--print`, `--output-format stream-json`, `--json-schema`, `--allowedTools`.

---

## 2. Overall description

### 2.1 Product perspective

advreview is a standalone local tool. It sits between the deterministic quality gates (compilers, linters, CI tests) and the human acceptance gate. It consumes PRs from GitHub through the `gh` CLI, runs the review through the `claude` CLI, and writes results to disk. It has two front ends, a CLI and a local web page, over one core module.

```
reviewer ──> CLI or web UI ──> core (src/*.js) ──> gh, git, claude -p
                                      │
                                      └──> reviews/<session>/  (report, findings, trace)
```

### 2.2 Product functions

1. Parse pasted PR links into one group.
2. Resolve each PR's repository under the codebase root, or clone it.
3. Create a worktree at each PR head.
4. Build a context document describing the group, the checkouts, and every repo under the codebase root.
5. Run the hunt pass and collect structured candidate findings and spec compliance.
6. Run a verify pass per finding and record a verdict.
6a. On request, prove each non-refuted finding with a test the tool runs at head and base.
7. Render a report to the terminal, to disk, and to the web page.
8. Stream the trace live to the web page.
9. Post confirmed findings to GitHub.

### 2.3 User classes

| User | Needs |
|---|---|
| Reviewer (primary) | Paste links, wait, read a short ranked list of real problems, decide what to post. |
| Maintainer of advreview | Change prompts, schemas, and flow without breaking the two front ends. |

### 2.4 Operating environment

- macOS or Linux workstation with Node.js 18.17 or newer. No npm dependencies.
- `git` 2.20 or newer.
- `gh` CLI, logged in to at least one account that can read the target repositories.
- `claude` CLI, logged in. No API key is used or stored.
- Network access to GitHub.
- A modern browser for the web UI.

### 2.5 Design constraints

- C-1: No API key. All model access goes through the logged-in `claude` CLI.
- C-2: No npm dependencies. Node built-ins only. No build step for the UI.
- C-3: The hunt and verify passes shall never execute PR code, tests, or builds. Only the prove pass may, and only when the user asks for it for that run (FR-57).
- C-4: Nothing is written to GitHub without a per-finding human confirmation.
- C-5: The reviewer's own branches, working trees, indexes and refs, under the codebase root or anywhere else a local change points, are never modified. The tool may add commit objects that nothing references and temporary worktrees it removes, as it already does for PRs.

### 2.6 Assumptions and dependencies

- A-1: Dependent projects under the codebase root are at whatever branch the developer has checked out. The tool reports against that state and says so.
- A-2: The spec for a feature, when it exists, is in a PR body or in a file changed by a PR in the group. There is no side channel for a spec.
- A-3: `claude` honors `--allowedTools` and `--permission-mode dontAsk`, so writes are denied in the hunt and verify passes. Claude Code may still auto-allow a few read-only shell commands such as `wc` or `ls`.
- A-4: Usage limits on the Claude account may interrupt a run. The tool degrades rather than losing completed work.

---

## 3. Specific requirements

### 3.1 Input and grouping

**FR-1** The system shall accept PR references in these forms: `https://github.com/{owner}/{repo}/pull/{n}` with any trailing path or query, `{owner}/{repo}#{n}`, and `{owner}/{repo}/pull/{n}`.

**FR-2** The system shall treat every PR reference and local change in one paste or one command line as a single group, regardless of blank lines between them.

**FR-3** The system shall use the first non-PR text line of a paste, if any, as the group label. Other text lines shall be ignored.

**FR-4** The system shall reject input that contains no PR reference and no local change with a clear error. On the CLI, `review` with no PR, directory or `--input` shall review the local changes of the git repository it runs in, and shall fail with a clear error outside one.

Acceptance:
- Given a paste with two blank-line-separated blocks of links and a text line "Screen management", When parsed, Then one group with all links and the label "Screen management" results.

### 3.2 Repository access

**FR-5** The system shall locate each PR's repository under the codebase root by matching the `origin` remote to `{owner}/{repo}`, case-insensitive, with or without `.git`.

**FR-6** If no match exists, the system shall clone the repository with full history into `~/.cache/advreview/repos/{owner}__{repo}` and reuse it on later runs.

**FR-7** The system shall fetch `origin` and the PR head ref, then create a detached git worktree at the PR head commit under `reviews/{session}/ws/`. The source clone's checked-out branch and working tree shall not change.

**FR-8** When two PRs in a group belong to the same repository, each shall get its own worktree.

**FR-9** The system shall remove the worktrees when the session ends, unless the user asks to keep them.

**FR-10** The system shall select, per repository owner, a logged-in `gh` account that can read the repository, without changing the global active `gh` account. The user may force an account with `ADVREVIEW_GH_USER`.

**FR-11** The codebase root shall be configurable from the CLI (`--codebase`), the web UI (a field on the page), and the environment (`ADVREVIEW_CODEBASE`), with default `~/workspace/git`. A root that does not exist shall be rejected before any checkout.

### 3.3 Review context

**FR-12** The system shall write a context document for the session containing: the label, every PR's URL, author, title, body (labeled as the author's claims), base and head refs and commits, changed-file list, worktree path, and diff file path; per PR, diff statistics computed by the tool (file count, lines added and removed, new, deleted and renamed files, test files in the diff, and every existing test file the diff modifies or deletes, by name); the codebase root; and the list of every repository under the root, marking those that have a PR in the group.

**FR-13** The system shall save each PR's unified diff as a file in the session directory.

**FR-14** The reviewer model shall have read access to the session directory, the worktrees, and the entire codebase root.

### 3.4 Hunt pass

**FR-15** The system shall run the hunt pass as parallel lanes (default four: contracts, behavior, state, tests-spec). Each lane is one model run that covers all PRs of the group in one context and is told which process steps and regression classes it owns. `--lanes single` shall run one lane that owns everything. Together, the lanes shall own every step in FR-16 and every class in FR-18.

**FR-15a** The system shall merge lane results in code, without a model call. Findings from different lanes on the same repo, PR and file, within 3 lines or with at least half their title words shared, shall collapse into one, keeping the higher severity, then higher confidence. Each merged finding shall record the lanes that found it in `lanes`. Notes with the same kind and location shall collapse into the longest. The spec table shall come from the tests-spec lane when it has requirements.

**FR-15b** A failed lane shall be dropped with a warning in the trace. The session shall fail (FR-51) only when every lane fails.

**FR-16** The hunt pass shall instruct the model to: read every diff in full; find every caller and consumer of each changed symbol in the full checkouts; check contracts between PRs in the group and the effect of deploying them in any order or alone; grep the whole codebase root for consumers of each changed public contract and report consumers in dependent projects; list every path that reaches a changed shared function and compare it with the scope the PR body states; extract spec requirements and mark each met, partial, missing, or contradicted, treating a requirement whose change also lands outside its stated scope as partial and demanding evidence for negated requirements; treat PR-body statements about testing or verification as claims that only code, tests, or history in the checkout can back; quote the tool-computed diff statistics rather than recount; attempt to refute each candidate before reporting it.

**FR-17** The hunt pass shall report only findings that have a concrete failure scenario, a file and line in a PR worktree, and a confidence of 50 or more. Style, naming, formatting, and speculative future needs shall not be reported.

**FR-18** The hunt pass shall hunt, at minimum, these regression classes: unintended behavior change on an existing path; null, empty, missing-key and boundary inputs; error handling and cleanup; concurrency; data and schema migration; public contract breaks; resource leaks; security regressions; deleted or weakened tests and untested new branches.

**FR-19** The hunt pass shall return JSON validated against `HUNT_SCHEMA`: summary, spec (found, source, requirements), cross-PR notes, findings with id, repo, PR number, file, line, severity (critical, high, medium), category, title, problem, failure scenario, evidence, confidence, cross_pr, spec_gap, affected_repos, suggested_fix, and notes with kind (risk, doc-gap, unverified-claim, pre-existing, scope), location, and text.

**FR-19a** Notes are observations below the reporting bar: a suspected defect under 50% confidence, a behavior change the PR's docs or body do not state, a PR-body claim the model could not back from the checkout, a pre-existing defect on the changed path, or a change that reaches paths the PR body does not mention. Notes shall not go through the verify pass and shall never be posted to GitHub.

**FR-20** The system shall save each lane's raw output to `hunt-lanes/{lane}.json` and the merged hunt output to `hunt.json` before the verify pass starts, so a failed verify pass cannot lose them.

### 3.5 Verify pass

**FR-21** The system shall run one verify pass per merged candidate finding, each in a fresh model context, with the same read access as the hunt pass. The finding passed to the verifier shall not include `lanes`.

**FR-22** The verify pass shall instruct the model to re-read the cited code and its callers, look for guards, tests, unreachable states, and pre-existing behavior that refute the finding, and trace one concrete path that confirms it. For findings with `affected_repos`, it shall open the consumer in the dependent project and confirm the call.

**FR-23** The verify pass shall return one of CONFIRMED, REFUTED, UNCERTAIN with confidence, reasoning, evidence, severity, and a failure scenario.

**FR-24** When the verdict is CONFIRMED, the finding's severity and failure scenario shall be replaced by the verifier's values.

**FR-25** Verify passes shall run concurrently, with a configurable limit (default 4).

**FR-26** If a verify pass fails for any reason, the finding shall be kept with verdict UNCERTAIN and the error recorded. The session shall still complete.

**FR-27** The user may skip the verify pass (`--no-verify`). Findings are then reported as unverified.

### 3.6 Findings and report

**FR-28** The system shall order findings with REFUTED last, then by proof (proven regression, then other reproductions, then the rest), then verdict (CONFIRMED, UNCERTAIN), then severity (critical, high, medium), then number of lanes that found the finding descending, then confidence descending.

**FR-29** The report shall contain: the PR list with links; the summary; cross-PR notes when present; spec compliance with each requirement's status and evidence for non-met ones; each non-refuted finding with severity, verdict and confidence, title, repo and PR, file and line, category, problem, failure scenario, evidence, suggested fix, and flags CROSS-PR, SPEC-GAP, AFFECTS {repo}, {N} LANES when more than one lane found it, and PROVEN REGRESSION, REPRODUCED or NOT REPRODUCED when a proof ran; for a finding with a proof, its status and reason, the test file, the command, the exit codes at head and base, and the tail of the failing output; refuted findings in a separate footer with the verifier's reasoning; the notes, each with kind, location and text, under a heading that says they are below the bar and not posted; the lanes that ran, any that failed, and the raw and merged candidate counts; the counts of proven regressions, reproductions and other proofs when the prove pass ran; and the total model cost and turn count of the session.

**FR-30** The system shall write `findings.json` (full structured result), `report.md` (plain text report), `trace.jsonl` (one event per line), `context.md`, `hunt.json`, `hunt-lanes/{lane}.json`, the diff files, with the prove pass `proofs/{id}.json` and `proofs/{id}-{test file name}`, and with a local change in the group `fixes.md`, into `reviews/{timestamp}[-{label}][-{n}]/`. A session shall never reuse an existing directory; `-{n}` is added when the name is taken.

**FR-31** When no finding survives, the report shall say PASS and show the spec table.

### 3.7 Trace

**FR-32** The system shall emit a trace event for: each PR checkout; the start and end of each model run with turn count and cost; each tool call the model makes (tool name and a one-line argument summary with paths shown relative to the worktree); each text note the model writes; each verify verdict with running count; session completion; and errors.

**FR-33** Trace events shall carry a timestamp, a phase (checkout, hunt, verify, prove, done), a kind, and a message. Each finished proof shall emit an event of kind `proof` with the finding id, status, regression flag and running count.

**FR-34** Paths in trace messages shall be shown relative to the worktree or session directory.

### 3.8 Command-line interface

**FR-35** `advreview review <refs...> | --input FILE | --input -` shall run a session and print the report with ANSI colors when attached to a terminal.

**FR-36** `review` shall accept `--codebase`, `--model`, `--no-verify`, `--parallel`, `--max-turns` (per lane), `--verify-turns`, `--keep-workspace`, `--lanes` (all, single, or a comma list of lane names; an unknown or repeated name is rejected before any network call), `--prove`, `--prove-turns` (default 80), `--scope`, `--base`, `--since`, `--no-compare`, and `--fail-on`. An unknown `--scope` or `--fail-on` value is rejected before any work. `--parallel`, `--max-turns`, `--verify-turns`, `--prove-turns` and the `serve` port shall be rejected with a clear error unless they are whole numbers of at least one, before any network call.

**FR-37** `advreview post <session-dir>` shall walk the non-refuted findings and, for each, show the comment and accept `y` (post), `n` (skip), `e` (edit in `$EDITOR` then re-ask), `q` (stop).

### 3.9 Web interface

**FR-38** `advreview serve [port]` shall serve a single HTML page on `localhost:8765` by default using only Node built-in modules.

**FR-39** The page shall provide: a text area for PR links and `local:` lines with a live parse preview (PR count, local change count and label); a local-change picker (repo under the codebase root, scope, base, Add) that writes a `local:` line, and a preview line per local change showing branch, base, commits, uncommitted and untracked files, and line counts, with Review disabled while any preview shows an error; a codebase root field with live validation and repo count, remembered in the browser; a "Prove findings" checkbox, off on every page load and never remembered, whose label says it runs PR code on this machine; a Review button, disabled until the input parses and the root exists; a trace pane that streams events live grouped by phase, with running cost and tool-call count; a report pane that renders the report when the session ends, including the notes section and the session's total cost; a History dropdown that reopens any past session with its trace and report; a Copy report.md button.

**FR-39a** The report pane shall show the findings before the summary, cross-PR check and spec table, with a count per severity in the status line that moves to the first finding of that severity, and the number of spec requirements not met, which moves to the spec table.

**FR-39b** The trace pane shall show which phase of the active group is done, running or pending, and the elapsed time; while a group runs the page title shall show its progress. The trace shall follow new events only while it is scrolled to the bottom and otherwise offer a jump to the latest event, and shall let the user hide tool calls.

**FR-39c** Outside text fields the page shall accept keys to move between findings (`j`, `k`), open one (`o`), select it for posting (`x`), copy its fix prompt (`c`), open or close all (`e`), hide tool calls (`t`) and list the keys (`?`); Cmd or Ctrl+Enter in the text area shall start the review. Selecting with `x` shall only tick the checkbox: posting still needs Post selected and the per-finding dialog (FR-43). Copy and post outcomes, including failures, shall be reported in the page, never with a blocking browser alert.

**FR-40** The server shall expose: `GET /api/config`, `GET /api/parse`, `GET /api/repos`, `GET /api/local`, `POST /api/review`, `GET /api/run`, `GET /api/events` (Server-Sent Events), `GET /api/sessions`, `GET /api/session`, `POST /api/post`. `POST /api/review` accepts `prove: true` to run the prove pass. `GET /api/session` returns each finding's comment text as rendered by the CLI's poster, and the page posts that text, so both front ends post the same comment.

**FR-41** The event stream shall support resuming from an event index so a reconnecting client misses nothing.

**FR-42** A review started from the page shall keep running if the page is closed; its results shall be reachable from History.

### 3.10 Posting to GitHub

**FR-43** The system shall post a finding only after the human has seen that finding's full comment text and confirmed it individually. Bulk confirmation shall not exist.

**FR-44** In the web UI, Post selected shall open a dialog per ticked finding with the editable comment, the target file and line, and buttons Post, Skip, Stop.

**FR-45** The server shall refuse `POST /api/post` unless the body carries `confirmed: true`, and shall refuse it for a finding on a local change.

**FR-46** A posted comment shall be an inline pull-request review comment at the finding's file and line on the exact head commit that was reviewed. If GitHub rejects the position with 422, the system shall post a general PR comment that names the file and line instead, and report which happened. Any other failure (authentication, network, rate limit, unknown PR) shall be reported as an error and nothing else shall be posted for that finding.

**FR-47** A posted finding shall show as posted in the UI with a link, and its checkbox shall be disabled.

### 3.11 Safety and permissions

**FR-48** Every hunt and verify model run shall use `--permission-mode dontAsk` and an allowlist limited to Read, Grep, Glob, Agent, and `git log`, `git diff`, `git show`, `git blame`, `git grep`, `git status`, plus `ls`, `wc`, `cat`, `head`, `tail`. No write, edit, network, package, test, or build command shall be allowed.

**FR-48a** Prove model runs (FR-57) only shall add `Write`, `Edit` and an unrestricted `Bash` to their allowlist, with their own proof worktree as working directory. The prompt shall forbid changes outside that worktree, edits to existing tests, commits and pushes.

**FR-49** Every model run shall load settings from the project scope only (`--setting-sources project`) so the reviewer's personal hooks, output styles, and prompts do not shape the review.

**FR-50** Every model run shall request structured output through `--json-schema`; the system shall never parse findings out of free text.

### 3.12 Error handling

**FR-51** A failed hunt pass shall end the session with an error in the trace and the terminal; worktrees shall still be cleaned up.

**FR-52** A `gh` account that cannot see a repository shall produce an error naming the repository and the accounts tried.

**FR-53** The web server shall survive any failure inside a session and report the error in the session's tab. A session directory whose `findings.json` is unreadable or lacks the expected arrays shall be skipped by the History list, never fail it.

**FR-54** When a model run reaches its turn cap without returning structured output, the system shall resume that same session once with a short wrap-up prompt and a cap of eight turns, asking for the result from what was already established. Only if that also returns nothing shall the run be treated as failed (FR-26 for a verify pass, FR-51 for the hunt).

**FR-55** The web server shall refuse every state-changing request (`POST /api/review`, `POST /api/post`) that does not carry the header `x-advreview: 1`, with status 403, so a page on another origin cannot drive the reviewer's local server. The page adds the header to its own requests.

**FR-56** A checkout failure (PR lookup, clone, worktree) after some PRs of the group are already checked out shall remove the worktrees created so far, record the error in the trace, and end the session.

### 3.13 Prove pass (opt-in)

**FR-57** The prove pass shall run only when the user asks for it for the run (`--prove`, or the UI checkbox). It shall run after the verify pass, once per finding whose verdict is not REFUTED, concurrently up to the `--parallel` limit, each with a turn cap of `--prove-turns`.

**FR-58** Each prove run shall get its own detached worktree of the finding's PR repo at the PR head under `ws/prove/{id}/{repo}`, and shall be told the path of the developer's clone so it can reuse installed dependencies before installing any. It shall return JSON validated against `PROVE_SCHEMA`: status (reproduced, not-reproduced, could-not-run), test_file, command, reasoning.

**FR-59** The model's claim alone shall never make a finding reproduced. When the model claims a reproduction, the system shall reset the proof worktree to the PR head with a forced checkout (discarding every change except the test file, which it writes back), run the model's command itself with `sh -c` from the worktree root, and read its exit code. A non-zero exit is a reproduction; a zero exit makes the proof not-reproduced.

**FR-60** After a reproduction, the system shall check out the merge base of head and base in the same worktree, write the test back, and run the command again. A zero exit there marks the proof a proven regression (`regression: true`); a non-zero exit marks it `regression: false` (pre-existing, or the test needs code the PR adds); a base that cannot be checked leaves `regression` null.

**FR-61** Each run of the model's command shall be capped at 10 minutes and its whole process group killed at the cap. A timeout, a missing test file, a missing command, a test path outside the worktree, or any error in the prove run shall make the proof could-not-run. No prove failure shall fail the session.

**FR-62** A proof shall never change the finding's verification. It shall be stored in `Finding.proof` and in `proofs/{id}.json`; the test code in it shall be read from disk, not taken from the model's output. Proof worktrees shall be removed after each proof unless the user keeps the workspace.

**FR-63** The GitHub comment of a reproduced finding shall include whether the test also passes on the base commit, the test code, the command, and the tail of the output at the PR head, folded in a details block. Not-reproduced and could-not-run proofs shall add nothing to the comment.

### 3.14 Local changes

**FR-64** The system shall accept a local change as `local:{path or repo name}` with optional `scope={all|tracked|staged|committed}` and `base={ref}` words, in pasted text, on the command line, and in the web UI. On the CLI a positional argument that is an existing directory shall be a local change. A name with no path separator that is not a directory in the current directory shall be looked up under the codebase root. Any directory inside a git repository shall resolve to that repository's top level. `--scope` and `--base` shall apply to every local change that does not set its own. An unknown option word or scope shall be rejected with a clear error.

**FR-65** The head of a local change shall be HEAD for `committed`, and otherwise a snapshot commit built from a copy of the repository's index with `git add -A` (`all`) or `git add -u` (`tracked`) or nothing more (`staged`), then `git write-tree` and `git commit-tree` with HEAD as parent. When the tree equals HEAD's, the head shall be HEAD. The repository's index, working tree, branch, refs and worktree list shall be unchanged after resolution and after the session. Ignored files shall not be reviewed.

**FR-66** The base of a local change shall be the merge base of HEAD and the base ref (`--base`, else the first existing of `origin/HEAD`, `origin/main`, `origin/master`, `origin/develop`, `main`, `master`, `develop`). A `--base` that is not a commit, or shares no history with HEAD, shall be an error. When no candidate exists, the base shall be HEAD and the trace shall warn that only uncommitted changes are reviewed.

**FR-67** Local changes shall be resolved before the session directory is created. A local change whose diff from base to head is empty shall stop the review with an error naming the repository, scope, branch and base, and no session shall be created. The same repository listed twice shall be an error.

**FR-68** Each local change shall get a detached worktree of its head under `ws/`, a diff file `{owner}__{repo}__local.diff`, and diff statistics, as a PR does. Its owner and repo come from a GitHub `origin`, else owner `local` and the directory name. In `context.md` it shall be listed as a local change with `pr_number` 0, the developer's repository path, branch, scope, base ref and merge base, whether the head is a snapshot, the commit, uncommitted and untracked counts, the worktree and diff paths, the diff statistics, and the commit messages since the base labeled as the author's claims.

**FR-69** Every pass (hunt, verify, prove) shall treat a local change as a PR with number 0; the prompts shall say so. After the merge, each finding's `pr_number` shall be set to that of the group entry `prForFinding` matches, which falls back to the only entry of the finding's repo when the number matches none.

**FR-70** A group of only local changes without a label shall be labeled `{repo} {branch}` (joined with ` + ` for several).

**FR-71** `findings.json` shall record a local change in `prs` with `number` 0, `kind: "local"`, `head_sha` set to its head, and `local` (path, branch, scope, base_ref, base_sha, base_fallback, head_commit, snapshot, commits, uncommitted, untracked). The report shall name it `{owner}/{repo} (local)` with its path, branch, scope and base, and its findings as `{repo} (local)`.

**FR-72** A finding on a local change shall never be posted: `post` shall skip it and name `fixes.md`, and `POST /api/post` shall refuse it. A session with a local change shall write `fixes.md`: one prompt for a coding agent with instructions (confirm, write a failing test, make the smallest fix, run the tests, report per finding) and, per live finding, its id, severity, title, file and line, the repository path, problem, failure scenario, evidence, suggested fix, the verifier's doubt when not CONFIRMED, and a reproducing test when a proof has one. `GET /api/session` shall return `fix_prompts` per finding and `fixes_md` for every session, and the page shall offer a Copy fix prompt button per finding and a Copy all fix prompts button for all findings.

### 3.15 Re-review delta and exit status

**FR-73** At the end of each session the system shall find the newest earlier session in the reviews directory with the same change set (PRs by `owner/repo#number`, local changes by repository path, order ignored), or the one `--since` names, and compare with it unless `--no-compare` is given. A failure to compare shall be a warning, never a session failure.

**FR-74** The comparison shall mark each live finding `delta.status` `new` or `still-open` (with `previous_id`) by the FR-15a duplicate rule against the earlier session's live findings, each earlier finding matched at most once, and shall record in `findings.json` `delta` the earlier session's name and creation time, the counts of new and still-open findings, and the earlier live findings not matched (`not_reported_again`). Refuted findings shall take no part. The delta shall not change ordering or what is reported.

**FR-75** The report and the page shall show the delta counts and the findings not reported again under a heading that says they were fixed or missed by this run, and flag each finding NEW or STILL OPEN.

**FR-76** With `--fail-on {critical|high|medium}`, `review` shall exit with status 2 after writing the session when any live finding is at or above that severity, and name those findings on stderr. `none` (the default) shall never change the exit status.

---

## 4. Non-functional requirements

**NFR-1 Independence.** Each model run shall start with a fresh context: the prompt, the context document, the diffs, and the checkouts. No builder reasoning, chat history, or earlier model output other than the finding under verification shall be passed in.

**NFR-1a Proof independence.** A prove run shall see the finding without `lanes` and without the verifier's output, so its test is written against the defect, not against an earlier verdict.

**NFR-2 Precision over recall.** The tool shall favor fewer, verified findings. A confidence floor of 50 and a refutation pass are mandatory in the default configuration. (This is a deliberate departure from the asdlc.io pattern's "favor false positives".) Hunt lanes (FR-15) raise recall; the confidence floor and the verify pass still decide what is reported.

**NFR-3 Performance.** A group of 6 to 7 PRs totalling about 15,000 changed lines should complete in 30 minutes or less on a subscription account with default settings. The trace should show the first tool call within 20 seconds of the hunt starting.

**NFR-4 Cost visibility.** Each model run's reported cost shall appear in the trace and the UI header, even when the account is a flat subscription.

**NFR-5 Reproducibility.** A session directory shall contain everything needed to re-render the report and to post findings later, without re-running the review.

**NFR-6 Portability.** The tool shall run on Node.js 18.17+ with built-in modules only and shall declare no npm dependencies. The UI shall be one HTML file with no build step and no external script or stylesheet.

**NFR-7 Session compatibility.** Session directories written by earlier versions shall keep opening from History and from `post`; the shapes of `findings.json`, `trace.jsonl`, and `report.md` are a stable interface.

**NFR-8 Documentation sync.** `ARCHITECTURE.md` shall be updated in the same change as any behavior change, per the table in `CLAUDE.md`. This SRS shall be updated when a requirement is added, removed, or changed.

---

## 5. Data requirements

### 5.1 Finding

| Field | Type | Rule |
|---|---|---|
| id | string | `F{n}`, assigned by the system after the hunt pass |
| repo | string | `{owner}/{repo}` of the PR repo |
| pr_number | int | PR in the group; 0 for a local change |
| file | string | path relative to the repo root, at the PR head |
| line | int | 1-based line at the PR head |
| severity | enum | critical, high, medium |
| category | string | free text, e.g. behavior-regression, deploy-order |
| title | string | one line |
| problem | string | two or three sentences |
| failure_scenario | string | concrete input or state, then the wrong result |
| evidence | string | file:line references and the proving line of code |
| confidence | int | 0 to 100; hunt reports 50 or more |
| cross_pr | bool | defect exists only because two PRs in the group interact |
| spec_gap | bool | finding is a spec requirement the PR fails |
| affected_repos | string[] | directory names under the codebase root with a broken consumer and no PR in the group |
| suggested_fix | string | may be empty |
| lanes | string[] | hunt lanes that found it, set by the merge; absent in sessions from before lanes |
| verification | object | verdict, confidence, reasoning, evidence, severity, failure_scenario; absent when `--no-verify` |
| proof | object | status, regression, note, test_file, test_code, command, reasoning, head and base runs (exit_code, timed_out, seconds, output tail), base_sha; present only when the prove pass ran |
| delta | object | `status` new or still-open, and `previous_id` for still-open; present only when an earlier review was compared (FR-74) |
| posted_url | string | UI only, set after a successful post |

### 5.1a Note

| Field | Type | Rule |
|---|---|---|
| kind | enum | risk, doc-gap, unverified-claim, pre-existing, scope |
| location | string | file:line, "PR body", or a repo name |
| text | string | two or three sentences |

### 5.2 Session result (`findings.json`)

session, label, codebase, created, prs (owner, repo, number, url, title, head_sha, and for a local change kind and local per FR-71), summary, spec, cross_pr_notes, lanes (ran, ok, raw_findings), findings (sorted), notes, cost_usd (sum over every model run, two decimals), turns (sum over every model run), delta (FR-74, when compared). Readers treat a missing `lanes` as a single-run hunt, a missing `notes` as empty and a missing `cost_usd` as unknown, so older sessions still load.

### 5.3 Trace event (`trace.jsonl`)

ts, phase, kind (info, ok, warn, error, tool, text, verdict, proof, done), msg, and optional tag, cost, turns, id, verdict, status, regression, done, total, session, label, findings.

---

## 6. Verification

Each requirement is verified by one of: **T** automated or manual test on a known PR, **I** inspection of code or prompt, **D** demonstration in the UI.

| Requirements | Method | How |
|---|---|---|
| FR-1 to FR-4 | T | `npm test` runs `test/parse.test.js` against a paste with mixed forms, blank lines, and a label |
| FR-5 to FR-11 | T, I | `test/review.test.js` covers repo lookup by origin; run against a repo present under the root and one absent; inspect `git worktree list` before and after |
| FR-12 to FR-14 | T, I | `test/review.test.js` and `test/diffstat.test.js` check `context.md` content and the diff counts; confirm `--add-dir` arguments |
| FR-15a, FR-15b, FR-28 | T | `test/lanes.test.js` covers duplicate collapse, same-lane separation, spec pick and note dedupe; `test/report.test.js` covers the lane tie-break and flag; `test/cli.test.js` rejects an unknown `--lanes` name |
| FR-15 to FR-20 | T, I | run on `psf/requests#7586` (expect PASS) and `psf/requests#7415` (expect the history-pickle regression); inspect `hunt.json` |
| FR-21 to FR-27 | T | run on a group with a known false positive (`psf/requests#7520 + #7415` produced one refuted finding) |
| FR-28 to FR-31 | T, I | `test/report.test.js` covers ordering, flags, notes, cost and the refuted footer; compare `report.md` to `findings.json` |
| FR-32 to FR-34 | D | watch the trace pane during a run |
| FR-35 to FR-37 | T | `test/cli.test.js` runs `--help` and the flag validation; run `post` on a saved session and answer `n` to all |
| FR-38 to FR-42 | T, D | `test/server.test.js` starts the server against a temporary reviews directory; `advreview serve`, run a review, reload mid-run, reopen from History |
| FR-39a to FR-39c | D | open a session from History: findings show first, a severity count jumps to its finding, `j` `k` `x` `c` `?` act as listed; start a run with a fake `claude` and watch the step bar, the elapsed time and the page title; scroll the trace up mid-run and see Jump to latest |
| FR-43 to FR-47 | D, T | `test/server.test.js` posts without `confirmed` and expects 400; `test/post.test.js` checks the 422-only fallback rule; tick a finding, Post selected, press Stop |
| FR-48 to FR-50 | T | `test/claude.test.js` checks the allowlist names exact commands; ask the model to run `touch` in a session; expect a permission denial in the result |
| FR-51 to FR-56 | T | `test/server.test.js` lists sessions beside a corrupt one and posts without the header expecting 403; point `--codebase` at a missing directory; run with `--max-turns 3` and watch the wrap-up resume; kill `claude` during a verify pass |
| FR-57 to FR-63, FR-48a | T | `test/prove.test.js` runs `proveFinding` against a real git repo with a fake `claude` on PATH: an honest test gives a proven regression, a test that fails everywhere gives `regression: false`, a claimed failure whose command passes gives not-reproduced, a missing `claude` gives could-not-run, the model's edit to the code under test is discarded before the re-run, and the proof worktree is removed; it also checks `decideProof`, the timeout kill, the path escape guard and that only prove runs get write tools. `test/report.test.js` covers the proof ordering, flags, report block and comment |
| FR-64 to FR-72 | T | `test/local.test.js` parses `local:` lines, snapshots each scope of a real repo with staged, unstaged, untracked and ignored files and checks the index, status, refs and worktree list are byte-identical afterwards, resolves bare names, `--base` and the HEAD fallback, refuses a clean repo and a repo listed twice before any session exists, checks the local section of `context.md`, and runs `reviewGroup` end to end with a fake `claude` that confirms it read a worktree holding the uncommitted files and that its wrong PR number is corrected to 0; `test/server.test.js` refuses to post a local finding and serves `fix_prompts`, `fixes_md`, `/api/local` and `/api/repos`; `test/cli.test.js` runs `review` in a clean repo and with a directory positional |
| FR-73 to FR-76 | T | `test/delta.test.js` covers keys, matching across a line shift by title, refuted findings, session pick, `failingFindings`, fix prompts and the report's delta section; `test/local.test.js` runs three reviews of one local change and checks still-open, `--since`, new and not-reported-again; `test/cli.test.js` rejects a bad `--fail-on` and `--scope` |
| NFR-1 to NFR-7 | I | code and prompt review |

Baseline evidence as of 2026-10-16: the whatfix rrweb chunkification group (7 PRs) produced 5 candidates, 4 confirmed, 1 refuted; the single-PR `psf/requests#7586` run produced PASS with 4 of 4 spec requirements met, then one medium finding after the dependent-project prompt was added.

Evidence for version 1.2 (2026-10-23): a hand check of the `whatfix-analytics-api#364` + `product-analytics#100` session found the report correct on every defect claim but wrong on a file count it had made up (25 stated, 39 real), silent on a behavior change outside the PR body's stated scope, and accepting of a test claim it had not checked. FR-12, FR-16, FR-19a and FR-29 are the response.

Evidence for version 1.3 (2026-12-07): of 18 saved sessions, 10 reported no finding. The 7 that record turns used 6 to 103 turns in total, hunt and verify together, against a 200-turn cap for the hunt alone; a 22-file, 626-line PR got a 14-turn hunt. The verify pass confirmed 20 of 24 candidates. The hunt stops early and precision is not the gap, so FR-15 splits the hunt into parallel lanes.

---

Evidence for version 1.4 (2026-12-07): a live prove run with the real `claude` CLI on a scratch repo whose PR dropped an empty-list guard (`mean([])` became `NaN`) wrote a `node --test` reproduction in 4 turns for $0.26; the tool's re-run failed at the head with `NaN !== 0` and passed at the base, giving a proven regression. A deliberately false finding on the same PR ("negative numbers flip sign") came back not-reproduced in 4 turns for $0.13.

Evidence for version 1.5 (2026-12-07): a CLI run of `advreview review` with no arguments in this repository, with uncommitted work on `main`, resolved base `origin/main` at the merge base, found 1 unpushed commit and 12 uncommitted files (3 untracked), 27 files +1893 -132, and started four hunt lanes against the snapshot worktree, with the developer's checkout unchanged. A fake-`claude` run on a scratch repo through the web UI showed the picker, the preview, the LOCAL flag, the delta box and the fix prompt buttons.

## 7. Open items

| ID | Item | Status |
|---|---|---|
| O-1 | Reconnect a reloaded page to a running session by run id | Open |
| O-2 | Per-finding `test_requirements` field, as the asdlc.io pattern suggests | Done in 1.4 as an executable test rather than a description (FR-57 to FR-63) |
| O-3 | Explicit check of negated spec constraints ("must not") in the hunt prompt | Done in 1.2 (FR-16) |
| O-4 | Parallel critic lanes (architecture, security, QA) with a merge pass | Done in 1.3 (FR-15, FR-15a, FR-15b): four hunt lanes, merged in code |
| O-5 | Spec sourced from Jira or Confluence links in the PR body | Rejected; spec must be a PR in the group |
| O-6 | A second, independent hunt pass when the first returns zero findings, merged before verify | Superseded by O-4: every session now runs independent lanes |
| O-7 | Pass existing review comments on the PR into the context so the hunt does not repeat them | Open |
| O-8 | Run the prove pass under Claude Code's bash sandbox, so PR code cannot write outside its worktree | Open |
| O-9 | Re-run a not-reproduced claim too, so a prover that gave up early is caught by the tool | Open |
| O-10 | Pass the earlier session's findings into the hunt of a re-review, so a still-open defect is not missed by chance | Open; the delta stays pure code until the bias this adds is measured |
| O-11 | Watch mode: re-review a local change when its files change | Open |
| O-12 | Paths with spaces in `local:` lines | Open; the path is the first word of the line |
