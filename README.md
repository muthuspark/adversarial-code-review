# advreview

Adversarial review of a set of dependent GitHub pull requests, or of your own
local changes before any PR exists, driven by the `claude` CLI already logged
in on your machine. It assumes the changes are broken and looks for proof:
regressions, contract breaks between repos, spec gaps, and consumers in other
projects that the changes never touched.

```sh
cd ~/workspace/git/api && advreview review     # review your branch and uncommitted work, before the PR
```

![advreview web UI: PR input on the left, report in the middle, trace on the right](docs/ui.png)

- **No API key.** Uses your `claude` login.
- **Read-only by default.** The reviewer reads code and git history. It never
  runs tests, builds, or any code from the PRs, unless you ask for proofs.
- **Proof, not opinion, when you want it.** Tick **Prove findings** (or pass
  `--prove`) and every surviving finding gets one test written for it. advreview
  runs that test itself at the PR head and at the commit the PR branched from.
  Fails at head and passes at base: a **PROVEN REGRESSION**, ranked first, with
  the failing test and its output ready to post.
- **Review before the PR.** Run it in a repo with no arguments, or add a
  local change in the UI. It reviews committed, staged, unstaged and untracked
  work against the branch it started from. Run it again after fixing: each
  finding is marked NEW or STILL OPEN, and earlier ones not reported again are
  listed. Every finding comes with a fix prompt for Claude Code.
- **Human posts.** Nothing reaches GitHub until you confirm each comment.

## Requirements

| Tool | Why | Check |
|---|---|---|
| Node.js 18.17+ | runs the tool; no npm dependencies | `node --version` |
| `claude` CLI, logged in | the reviewer | `claude --version` |
| `gh` CLI, logged in | PR metadata, diffs, clones, posting | `gh auth status` |
| `git` 2.20+ | worktrees at PR heads | `git --version` |

If you use more than one GitHub account, log them all in with `gh auth login`.
The tool picks, per repository owner, the first account that can read the
repo. It never switches your active `gh` account. Force one with
`ADVREVIEW_GH_USER=<login>`.

## Start the UI

```bash
git clone <this repo> advreview
cd advreview
npm start
```

Open <http://localhost:8765>. There is no install step and nothing to build.

To use another port, or another codebase root:

```bash
node bin/advreview.js serve 9000
ADVREVIEW_CODEBASE=/path/to/repos npm start
```

| variable | default | meaning |
|---|---|---|
| `ADVREVIEW_CODEBASE` | `~/workspace/git` | default codebase root shown in the UI |
| `ADVREVIEW_OUT` | `./reviews` | where sessions are written |
| `ADVREVIEW_GH_USER` | auto | force one `gh` account for every repo |

## Using the UI

The page has three panes: **Review input** on the left, **Report** in the middle,
**Trace** on the right.

1. **Codebase root.** The parent directory of every platform repo. The field
   validates live and shows how many repos it holds. The browser remembers
   it.
2. **Paste PR links**, one per line, and/or **add a local change**: pick a
   repo under the codebase root, a scope and an optional base, click **Add**.
   A preview under the text area shows what each local change covers (branch,
   base, commits, uncommitted files, line counts) before anything runs. See
   [PRs](#prs) and [Local changes](#local-changes-review-before-the-pr).
3. **Prove findings** (optional, off by default). See
   [Proving findings](#proving-findings). It runs PR code on your machine.
4. **Review** (or <kbd>⌘</kbd>/<kbd>Ctrl</kbd>+<kbd>Enter</kbd> in the text
   area). The Trace pane streams the run: checkouts, every file read, grep,
   git command, the reviewer's notes, and each verify verdict. A step bar shows
   which pass is running (Checkout, Hunt, Verify, Prove) and the elapsed time;
   the browser tab title shows the same progress, so the run can sit in a
   background tab. Scroll up to read and the trace stops following; **Jump to
   latest** takes you back. **Hide tool calls** leaves only verdicts, notes and
   errors. Cost and tool-call count sit in the pane header. **Review details**
   under the button shows what the reviewer was given.
5. **Report** fills in when the run ends, findings first: the status line with
   a count per severity (click one to jump to it) and the requirements not
   met, then the findings ranked by severity, refuted findings after them,
   then summary, cross-PR contract check, spec compliance table, and
   **Notes**: observations below the reporting bar (a suspected
   defect under 50%, a doc gap, a PR-body claim the reviewer could not check,
   a pre-existing defect, a change that reaches paths the PR body does not
   mention). Notes are never posted. The total model cost closes the report.
   **Copy report.md** copies it as plain text.
6. **Fix or post.** **Copy fix prompt** on a finding, or **Copy all fix
   prompts** at the top, gives a prompt to paste into Claude Code in your repo. For
   PRs, tick findings and click **Post selected**. Each one opens in a
   dialog with the editable comment and its own Post / Skip / Stop. Posted
   findings show a link to the GitHub comment.
7. **Keyboard.** <kbd>j</kbd>/<kbd>k</kbd> move between findings,
   <kbd>o</kbd> opens one, <kbd>x</kbd> selects it for posting, <kbd>c</kbd>
   copies its fix prompt, <kbd>e</kbd> opens or closes all, <kbd>t</kbd> hides
   tool calls. <kbd>?</kbd> lists them.
8. **History** (top right) reopens any past session with its trace and
   report.

A run keeps going if you close the page. Reopen it from History when done.

## Local changes: review before the PR

The cheapest time to catch a regression is before anyone else sees it.

```sh
advreview review                                  # the repo you are in, scope all, base auto
advreview review ~/workspace/git/api --base origin/develop
advreview review . --scope staged                 # just what `git commit` would take
advreview review local:api acme/web#42            # your local api work together with the open web PR it depends on
```

In pasted text and in the UI, a local change is a line
`local:<dir or repo name> [scope=S] [base=REF]`. A bare repo name is looked up
under the codebase root.

| Scope | Reviews, against the base |
|---|---|
| `all` (default) | committed, staged, unstaged and untracked (not ignored) files |
| `tracked` | as `all`, without untracked files |
| `staged` | committed and staged changes |
| `committed` | commits only |

The base is the merge base of `HEAD` and `--base`, or of the first of
`origin/HEAD`, `origin/main`, `origin/master`, `origin/develop`, `main`,
`master`, `develop` that exists. When none exists, only uncommitted work is
reviewed, and the trace says so. A repo with nothing to review stops before any
model run.

Your repo is not changed. advreview builds a snapshot commit with a throwaway
index file, reviews a worktree of that snapshot, and removes the worktree at
the end. Your index, working tree, branch and refs stay as they were, and you
can keep editing while the review runs.

Every review (local or PR) is compared with the last review of the same
changes: each finding is marked **NEW** or **STILL OPEN**, and earlier findings
not reported again are listed. Not reported again means fixed, or missed by
this run: check before you rely on it. `--since <session>` picks the session to
compare with, `--no-compare` turns it off.

Findings on a local change are never posted (there is no PR). The session
writes `fixes.md`, one prompt for Claude Code covering every finding:

```sh
claude "$(cat reviews/<session>/fixes.md)"
```

As a git pre-push hook (`--fail-on` exits 2 when a finding at or above that
severity survives):

```sh
#!/bin/sh
# .git/hooks/pre-push: block the push on a high or critical finding
exec advreview review --scope committed --fail-on high
```

A review takes minutes and costs model usage, so a hook suits a branch you are
about to open a PR for, not every push.

## PRs

### Accepted link forms

| form | example |
|---|---|
| full URL | `https://github.com/owner/repo/pull/123` |
| URL with a tail | `https://github.com/owner/repo/pull/123/files`, `.../changes`, or a query string |
| short | `owner/repo#123` |
| path | `owner/repo/pull/123` |

One PR per line. Blank lines are ignored. A line that is not a PR link becomes
the label of the set, which also names the session directory.

### One set, one context

Every PR you paste is reviewed together as one dependent set, because
dependent PRs cannot be judged apart. The reviewer:

- reads every diff and the full checkout of every PR's repo at the PR head,
  with file and line counts and the list of existing tests the diff touches
  computed by the tool, so the report never miscounts;
- treats the PR body as the author's claims: a "tested in production" line
  counts only when a test or commit in the checkout backs it;
- checks the contracts between the PRs and what breaks if they deploy in any
  order;
- searches every other repo under the codebase root for consumers of what the
  PRs change, and flags those with `AFFECTS <repo>`;
- extracts requirements from PR bodies or a spec file in the diffs and checks
  the PRs against them, flagging gaps with `SPEC-GAP`.

Include the spec PR (for example the OpenSpec change) in the set so
requirements get validated. Spec links to Jira or Confluence in a PR body are
not fetched.

### What happens to each PR

Each PR's repo is found under the codebase root by origin URL and fetched.
Repos not found there are cloned once into `~/.cache/advreview`. A detached
git worktree is created at the PR head under `reviews/<session>/ws/`. Your own
branches and working trees are never touched. Worktrees are removed when the
run ends.

Repos under the codebase root that have no PR in the set are read at whatever
branch you have checked out locally. Pull them to master before an important
review.

### Proving findings

Hunt and verify only read code. A finding both passes agree on can still be
wrong, and an author can still argue with it. With **Prove findings** ticked
(CLI: `--prove`), each finding that verify did not refute goes to one more
model run, which:

1. gets its own throwaway worktree at the PR head under `ws/prove/<id>/`,
2. finds the repo's test runner, reusing dependencies from your local clone
   (for example a `node_modules` symlink) before installing anything,
3. writes one test that drives the failure scenario and asserts the correct
   behavior.

The model only claims. advreview then resets the worktree to the exact PR
head, puts the test back, and runs the model's command itself. If it fails,
it checks out the commit the PR branched from and runs it again:

| PR head | Base | Result |
|---|---|---|
| fails | passes | **PROVEN REGRESSION**: the PR introduced it. Ranked above every other finding. |
| fails | fails | **REPRODUCED**: the defect is real; it was there before, or the test needs code the PR adds. |
| passes | | **NOT REPRODUCED**: the test drove the scenario and the defect did not happen. |
| no test, no command, timeout | | could not run: the finding keeps its verify verdict. |

A reproduced finding's comment carries the failing test, the command and its
output in a folded block, so the author can run it. Every test is saved
under `reviews/<session>/proofs/`. Each re-run is capped at 10 minutes.

This runs PR code and its tests with your user's permissions. Use it on PRs
whose code you would run anyway. Expect about $0.15 to $2 per finding, more
when the runner needs setup.

### Posting comments

A posted finding becomes an inline review comment at the finding's file and
line, on the exact commit that was reviewed. If GitHub rejects the position,
a general PR comment naming the file and line is posted instead. Nothing is
posted until you click Post in the per-finding dialog.

## Expectations

- A set of 6 to 7 PRs, about 15,000 changed lines, takes 20 to 30 minutes.
  Hunt pass roughly $10 to $15 shown, verify passes $1 to $4 each.
- A single small PR takes 3 to 5 minutes.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `no logged-in gh account can see owner/repo` | None of your `gh` logins can read it. `gh auth login` with the right account, or set `ADVREVIEW_GH_USER`. |
| Review button stays disabled | No PR links or local changes recognised, the codebase root does not exist, or a local change preview shows an error. The field shows the repo count when the path is right. |
| `nothing to review in <repo>` | The chosen scope matches the base. Pick a wider scope, or pass `--base` to compare with another branch. |
| `no base branch found` in the trace | The repo has none of `origin/HEAD`, `origin/main`, `main`, ... so only uncommitted work was reviewed. Pass `--base`. |
| `claude hunt failed` with usage-limit text | Your Claude quota ran out mid-run. Wait for the reset and rerun. |
| Verify pass shows `UNCERTAIN · verify pass failed` | That one verify run failed (often quota). The finding is kept unverified. |
| Trace shows `turn cap N reached without a result, asking it to wrap up` | The reviewer spent every turn reading. It is resumed once and told to answer from what it has. Raise `--max-turns` for very large groups. |
| `POST` to the server answers 403 `missing x-advreview header` | Only the served page may start reviews or post. Scripts must send `x-advreview: 1`. |
| Every proof says `could-not-run` | The prover could not get the test runner going in a fresh worktree. Install dependencies in your local clone under the codebase root; the prover links them instead of installing. Raise `--prove-turns` for slow setups. |
| Trace shows paths under `reviews/.../ws/` | Normal: the reviewer reads the PR worktree, not your checkout. |

## Further reading

- `ARCHITECTURE.md`: components, review flow, finding lifecycle, data shapes,
  session directory, web UI endpoints.
- `SPEC.md`: numbered requirements with acceptance criteria and verification.
- `CLAUDE.md`: rules for changing this repo, including the doc-sync table.
- `bin/advreview.js --help`: the `review` and `post` CLI subcommands and
  their flags.
