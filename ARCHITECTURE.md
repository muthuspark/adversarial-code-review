# advreview architecture

A local tool that reviews a group of GitHub pull requests adversarially. It
uses the `claude` CLI already logged in on the machine, so there is no API key
to manage. It never posts to GitHub on its own.

## 1. Components

Component diagram. Boxes are processes or stores; arrows are calls or file
reads.

```mermaid
flowchart LR
    U([Reviewer\nhuman]) -->|PR URLs, pasted text| CLI
    U -->|browser| WEB

    subgraph src/server.js + ui/index.html
        WEB[Web UI\nSSE trace, report, post dialog]
    end
    WEB -->|reviewGroup(sink)| CO
    WEB -->|postCommentApi| PO

    subgraph src/*.js (core)
        CLI[CLI\nreview / post]
        EM[Emitter\ntrace.jsonl + sink]
        GP[Group parser]
        CO[Checkout manager]
        DS[Diff stats\ncounts, tests touched]
        HP[Hunt lanes\ncontracts · behavior ·\nstate · tests-spec\nin parallel]
        MG[Lane merge\nsrc/lanes.js, pure]
        VP[Verify pass\nN parallel]
        PV[Prove pass, opt-in\nsrc/prove.js\nmodel writes a test,\ntool re-runs it at head and base]
        RP[Report renderer]
        PO[Poster\ninteractive y/n/e/q]
        CLI --> GP --> CO --> DS --> HP --> MG --> VP --> PV --> RP
        CLI --> PO
    end

    subgraph External tools
        GH[gh CLI]
        GIT[git]
        CL[claude -p\nheadless, --json-schema]
    end

    subgraph Stores
        LR[(codebase root\n~/workspace/git/*\nall platform repos)]
        CC[(~/.cache/advreview/repos\nfallback clones)]
        SS[(reviews/<timestamp>/\nsession dir)]
        PR[(prompts/*.md)]
    end

    CO --> GH
    CO --> GIT
    GIT --> LR
    GIT --> CC
    CO -->|context.md, *.diff, ws/ worktrees| SS
    HP --> CL
    VP --> CL
    PV --> CL
    PV -->|worktree add ws/prove/id, forced checkout of head and merge base| GIT
    PV -->|sh -c command, at head and base| SH[sh\nthe prover's test command]
    PV -->|proofs/id.json, proofs/id-test| SS
    HP -.reads.-> PR
    VP -.reads.-> PR
    PV -.reads.-> PR
    CL -->|Read / Grep / Glob / git log,diff,blame| SS
    CL -->|Grep consumers in\ndependent repos| LR
    HP -->|hunt-lanes/*.json| SS
    MG -->|hunt.json| SS
    HP --> EM
    VP --> EM
    PV --> EM
    EM -->|trace.jsonl| SS
    EM -.events.-> WEB
    RP -->|findings.json, report.md| SS
    RP -->|terminal report| U
    PO -->|reads findings.json| SS
    PO -->|POST review comment| GH
    GH --> GitHub[(GitHub)]
```

Key boundaries:

- `claude -p` sees the session dir, the PR worktrees, and the whole codebase
  root (`--add-dir`). PR repos are read from their worktree; every other repo
  under the root is a dependent project at the developer's current checkout,
  searched for consumers of what the PRs change. In the hunt and verify
  passes its tools are read-only (`Read`, `Grep`, `Glob`, `Agent`, and
  `git log/diff/show/blame`); those passes never run tests or builds.
- The prove pass is the one exception, and only with `--prove` (UI: "Prove
  findings"). Its model run gets `PROVE_TOOLS` (`Read`, `Grep`, `Glob`,
  `Write`, `Edit`, `Bash`) with its own throwaway worktree as `cwd`, and the
  tool itself runs the prover's test command with `sh -c`. This executes PR
  code with the reviewer's user permissions.
- `claude -p` runs with `--setting-sources project`, so the reviewer's own
  user-level hooks and prompts do not leak into the review.
- The poster is a separate subcommand. It reads a saved session and asks
  before every comment.
- The web server never runs its own review logic. It calls `reviewGroup`
  with a sink and `postCommentApi`, the same functions the CLI uses.

## 2. Review flow

Sequence diagram for one group of PRs.

```mermaid
sequenceDiagram
    actor H as Human
    participant A as advreview (src/review.js)
    participant GH as gh
    participant G as git
    participant C as claude -p

    H->>A: review --input prs.txt
    A->>A: parse links into one group (first text line = label)

    loop each PR in group
        A->>GH: pr view --json (meta, body, head SHA, files)
        A->>GH: pr diff
        A->>A: diffStats: files, lines, new/deleted, existing tests touched
        A->>G: find repo under codebase root by origin URL, fetch origin
        A->>G: fetch pull/N/head, worktree add --detach ws/<repo>
    end
    A->>A: write context.md (PR bodies as claims, diff stats, checkout paths, diff paths, list of all repos under codebase root)

    rect rgb(255,245,230)
        note over A,C: Hunt lanes (each lane is one run over the whole group, all lanes at once)
        par for each lane in --lanes (default contracts, behavior, state, tests-spec)
            A->>C: prompts/hunt.md with {{LANE}} = laneText(lane) + HUNT_SCHEMA, cwd=ws
            loop each turn
                C-->>A: tool_use / text event (tag "hunt <lane>")
                A->>A: Emitter: trace.jsonl + sink (UI)
            end
            opt turn cap reached without a result
                A->>C: --resume <session> "wrap up now", --max-turns 8
                C-->>A: result from what was already established
            end
            C-->>A: result: summary, spec, cross_pr_notes, findings[], notes[]
            A->>A: save hunt-lanes/<lane>.json
        end
        A->>A: mergeHunts: collapse duplicate findings, record lanes[] per finding, dedupe notes, pick spec table
        A->>A: save hunt.json (merged)
    end

    rect rgb(230,245,255)
        note over A,C: Verify pass (one run per finding, parallel)
        par for each merged finding
            A->>C: prompts/verify.md + finding without lanes[] + VERIFY_SCHEMA
            C->>C: try to refute: guards, callers, tests, reachability
            C-->>A: verdict CONFIRMED / REFUTED / UNCERTAIN
        end
    end

    opt prove flag set (--prove)
        rect rgb(235,250,235)
            note over A,C: Prove pass (one run per finding verify did not refute, parallel up to the --parallel limit)
            par for each non-refuted finding
                A->>G: worktree add --detach ws/prove/<id>/<repo> <head sha>
                A->>C: prompts/prove.md + finding without lanes[] + PROVE_SCHEMA, tools PROVE_TOOLS, cwd = proof worktree
                C->>C: find the runner, link deps from the local clone, write one test, run it
                C-->>A: claim: status, test_file, command, reasoning
                opt claim is reproduced and the test file exists
                    A->>G: checkout --force --detach <head sha> (drops anything else the prover changed), rewrite test
                    A->>A: sh -c command at the PR head (10 min cap)
                    opt it failed
                        A->>G: merge-base head base, checkout --force --detach <merge base>, rewrite test
                        A->>A: sh -c command at the base commit
                    end
                end
                A->>A: decideProof(claim, head run, base run), save proofs/<id>.json and the test, remove the proof worktree
            end
        end
    end

    A->>A: sort, save findings.json (findings, notes, cost) + report.md, remove worktrees
    A-->>H: terminal report

    opt later, after reading
        H->>A: post reviews/<session>
        loop each surviving finding
            A-->>H: show comment, ask y/n/e/q
            H->>A: y
            A->>GH: api pulls/N/comments (inline at file:line)
            opt GitHub answers 422 (position not in diff)
                A->>GH: pr comment (general, names file:line)
            end
        end
    end
```

The same verify pass can also hit its turn cap; it gets the same one-shot
wrap-up. If the wrap-up still returns nothing, that hunt lane is dropped with a
warning, and a verify failure keeps its finding as UNCERTAIN. The session
fails only when every hunt lane fails. A prove run never fails the session:
any error (worktree, model, missing test, timeout) becomes a `could-not-run`
proof and the finding keeps its verify verdict.

## 3. Finding lifecycle

State diagram. A finding is born in the hunt pass and ends either in the
report or in the "refuted" footer.

```mermaid
stateDiagram-v2
    [*] --> Raw: a hunt lane emits finding\n(confidence >= 50)
    Raw --> Merged: mergeHunts keeps the strongest copy\nof each defect, lanes[] = every lane that found it
    Merged --> Candidate
    Candidate --> Confirmed: verify traces a reachable path
    Candidate --> Refuted: verify finds guard, test,\nor unreachable state
    Candidate --> Uncertain: verify cannot settle,\nor verify run failed
    Candidate --> Unverified: --no-verify

    Confirmed --> Reported
    Uncertain --> Reported
    Unverified --> Reported
    Confirmed --> Proving: prove flag set
    Uncertain --> Proving: prove flag set
    Unverified --> Proving: prove flag set
    Proving --> ProvenRegression: tool re-run fails at head,\npasses at merge base
    Proving --> Reproduced: tool re-run fails at head\nand at base, or base not checked
    Proving --> NotReproduced: prover's test passed, or the\ntool's re-run passed at head
    Proving --> CouldNotRun: no runner, no test file,\nno command, timeout, error
    ProvenRegression --> Reported: ranked first,\ncomment carries the test
    Reproduced --> Reported: ranked next,\ncomment carries the test
    NotReproduced --> Reported: NOT REPRODUCED flag
    CouldNotRun --> Reported: keeps its verify verdict
    Refuted --> Footer: listed under "Refuted", not posted

    Reported --> Posted: human answers y in post
    Reported --> Skipped: human answers n
    Posted --> [*]
    Skipped --> [*]
    Footer --> [*]
```

Two raw findings are the same defect when they come from different lanes,
name the same repo, PR and file, and either sit within `LINE_WINDOW` (3)
lines of each other or share at least `TITLE_OVERLAP` (half) of their title
words. The kept copy is the one with the higher severity, then the higher
confidence, then the longer evidence. Findings from the same lane are never
merged with each other. The verifier never sees `lanes[]`, so agreement
between lanes cannot sway its verdict.

`sortKey` puts refuted findings last, then orders by proof (`proofRank`:
proven regression 0, other reproduction 1, everything else 2), then verdict,
then severity, then the number of lanes that found the finding (more first),
then confidence. A proven regression outranks a CONFIRMED finding without a
proof, even when the verifier said UNCERTAIN: a test the tool ran itself is
stronger evidence than two readers. A finding found by more than
one lane carries an `N LANES` flag in the report and the UI.

A proof never changes `verification`. The verdict a reader gave stays what it
was; the proof sits beside it in `Finding.proof`. The model's claim alone
never makes a proof: `decideProof` reads the exit codes of the tool's own
re-runs. A claimed failure whose command passes at the PR head becomes
`not-reproduced`. Anything the prover changed besides its test file is
discarded by `git checkout --force` before the re-run, so a prover cannot
make a test fail by editing the code under test.

Severity can change on `Confirmed`: the verifier may correct the hunt pass's
severity and rewrite the failure scenario with a more precise one.

`Posted` has two shapes. The inline review comment at file:line on the
reviewed commit is tried first. Only when GitHub answers 422 (the position is
not part of the diff) does the poster fall back to a general PR comment that
names the file and line. Any other refusal (auth, network, rate limit) is an
error and nothing else is attempted, so a comment is never posted blindly.

Notes are not findings and have no lifecycle. The hunt pass returns them in
`notes[]`, each with a kind (`risk`, `doc-gap`, `unverified-claim`,
`pre-existing`, `scope`), a location, and two or three sentences. They skip
the verify pass, appear at the end of the report under "Notes", and are never
posted. They exist so an observation below the 50% bar, a PR-body claim the
reviewer could not back from the checkout, or a change that reaches paths the
PR body does not mention is written down instead of buried in the summary.

## 4. Input parsing

Activity diagram for turning pasted text into the one review group. There is
no way to split a paste: dependent PRs must be reviewed in one context.

```mermaid
flowchart TD
    S([start: lines of text]) --> L{next line}
    L -->|blank| L
    L -->|PR URL or owner/repo#N| ADD[strip /changes, ?query
append to PR list] --> L
    L -->|other text, no label yet| SET[label = this line] --> L
    L -->|other text, label set| L
    L -->|end of input| F{any PRs?}
    F -->|yes| D([one group: label + PRs
one session, one hunt context])
    F -->|no| E([error: no PRs])
```

The session directory is named `reviews/<timestamp>-<label-slug>/`, or
`reviews/<timestamp>/` without a label.

## 5. Data shapes

Class diagram of the JSON that flows between the passes and into the report.
These mirror `HUNT_SCHEMA`, `VERIFY_SCHEMA` and `PROVE_SCHEMA` (`ProveClaim`)
in `src/schemas.js`, which `claude -p` enforces through `--json-schema`.
`Proof` and `ShellRun` are built by `src/prove.js`, not by a model.

```mermaid
classDiagram
    class HuntResult {
        summary: string
        cross_pr_notes: string
        spec: Spec
        findings: Finding[]
        notes: Note[]
    }
    class Note {
        kind: risk | doc-gap | unverified-claim | pre-existing | scope
        location: string  file:line, PR body, or a repo name
        text: string
    }
    class Spec {
        found: bool
        source: string
        requirements: Requirement[]
    }
    class Requirement {
        id: string
        text: string
        status: met | partial | missing | contradicted
        evidence: string
    }
    class Finding {
        id: string
        repo: string
        pr_number: int
        file: string
        line: int
        severity: critical | high | medium
        category: string
        title: string
        problem: string
        failure_scenario: string
        evidence: string
        confidence: int 0..100
        cross_pr: bool
        spec_gap: bool
        affected_repos: string[]  repos outside the group that break
        suggested_fix: string
        lanes: string[]  hunt lanes that found it, added by mergeHunts
        verification: Verification
        proof: Proof  only with the prove flag
    }
    class ProveClaim {
        status: reproduced | not-reproduced | could-not-run
        test_file: string  relative to the proof worktree
        command: string  run with sh -c from the worktree root
        reasoning: string
    }
    class Proof {
        status: reproduced | not-reproduced | could-not-run
        regression: bool | null  true = fails at head, passes at base
        note: string  why decideProof chose the status
        test_file: string
        test_code: string  read from disk, not from the model
        command: string
        reasoning: string  the prover's
        head: ShellRun | null
        base: ShellRun | null
        base_sha: string | null  merge base the base run used
    }
    class ShellRun {
        exit_code: int | null
        timed_out: bool
        seconds: number
        output: string  last 60 lines, ANSI stripped
    }
    class Verification {
        verdict: CONFIRMED | REFUTED | UNCERTAIN
        confidence: int
        reasoning: string
        evidence: string
        severity: critical | high | medium
        failure_scenario: string
    }
    class SessionResult {
        session: path
        label: string
        codebase: path
        prs: PrRef[]
        summary, spec, cross_pr_notes
        lanes: LaneRun
        findings: Finding[] sorted
        notes: Note[]
        cost_usd: number  all model runs
        turns: int  all model runs
    }
    class LaneRun {
        ran: string[]  lanes started
        ok: string[]  lanes that returned a result
        raw_findings: int  findings before the merge
    }
    class PrRef {
        owner, repo, number
        url, title, head_sha
    }
    HuntResult *-- Spec
    Spec *-- Requirement
    HuntResult *-- Finding
    HuntResult *-- Note
    Finding o-- Verification
    Finding o-- Proof
    Proof o-- ShellRun
    ProveClaim ..> Proof : decideProof
    SessionResult *-- Note
    SessionResult *-- PrRef
    SessionResult *-- LaneRun
    SessionResult *-- Finding
```

`head_sha` on `PrRef` is what the poster uses as `commit_id`, so comments
land on the exact commit that was reviewed. `notes`, `cost_usd`, `turns`, `lanes`,
`Finding.lanes` and `Finding.proof` are additions; a `findings.json` written before them still loads, and the
report and UI treat a missing `notes` as empty, a finding without `lanes`
as found by one lane, and a finding without `proof` as not proved. With several lanes, `summary` and `cross_pr_notes` are
each lane's text joined, each paragraph prefixed with `[lane]`. The spec table
comes from the `tests-spec` lane when it has requirements, else from the lane
with the most requirements.

## 6. Modules

```mermaid
flowchart TD
    BIN[bin/advreview.js\nreview · post · serve] --> REV[src/review.js\nreviewGroup, loadSession, listSessions]
    BIN --> POST[src/post.js\npostInteractive, postFinding, postCommentApi]
    BIN --> SRV[src/server.js\nHTTP + SSE]
    SRV --> REV
    SRV --> POST
    SRV --> PARSE[src/parse.js\nparsePr, parseGroups, prForFinding]
    POST --> PARSE
    BIN --> PARSE
    REV --> PARSE
    REV --> SCH[src/schemas.js]
    REV --> EMIT[src/emitter.js\nEmitter, toolSummary]
    REV --> GH[src/gh.js\nghEnv, prView, prDiff]
    REV --> CO[src/checkout.js\nlistRepos, ensureClone, worktreeForPr,\naddWorktree, mergeBase, forceCheckout]
    REV --> DS[src/diffstat.js\ndiffStats, renderDiffStats]
    REV --> CL[src/claude.js\nclaudeJson, classifyEvent]
    REV --> LN[src/lanes.js\nLANES, laneText, parseLanes, mergeHunts]
    BIN --> LN
    REV --> REP[src/report.js\nrenderReport, sortKey, proofRank, findingComment, proofComment]
    REV --> PV[src/prove.js\nproveFinding, decideProof, runShell]
    PV --> CO
    PV --> CL
    PV --> SCH
    POST --> REP
    POST --> GH
    CO --> GH
    CL --> EMIT
```

Rules: `src/claude.js` is the only module that spawns `claude`; `src/gh.js`
is the only module that runs `gh`; `src/post.js` is the only module that
writes to GitHub. `src/diffstat.js` is pure: it reads a diff string and
returns counts, so every number about the diff in `context.md` comes from
code, not from the model. `src/lanes.js` is pure too: it holds the lane focus
texts and merges lane results without calling any tool. `src/prove.js` is
the only module that runs a command the model wrote (`runShell`), and only
when `--prove` is set; `decideProof` in it is pure. `prForFinding` lives in
`src/parse.js` so the prove pass and the poster match a finding to its PR the
same way; `src/post.js` re-exports it.

`claudeJson` takes a `tools` allowlist, `READ_ONLY_TOOLS` unless the caller is
the prove pass, and returns `{data, cost, turns}`. When a run ends at its turn cap
with no structured output, it resumes the same session once with a short
wrap-up prompt (`WRAP_UP_TURNS` turns) before giving up.

## 7. Session directory

What one run leaves on disk.

```
reviews/20261015-181610-screen-management/
├── context.md                      PR bodies (marked as claims), diff stats, checkout paths, diff paths, label, repos under codebase root
├── <owner>__<repo>__pr<N>.diff     one per PR, read by the hunt pass
├── hunt-lanes/<lane>.json          raw output of each hunt lane that returned a result
├── hunt.json                       merged hunt output with lanes[] per finding (survives a failed verify)
├── trace.jsonl                     one event per line: ts, phase, kind, msg (tool calls, notes, verdicts)
├── proofs/<id>.json                --prove only: the Proof of each finding (claim, test code, head and base runs)
├── proofs/<id>-<test file name>    --prove only: the test the prover wrote, when it wrote one
├── findings.json                   hunt + verification + proof, sorted; notes; total cost and turns; input to `post`
├── report.md                       the terminal report, plain text
└── ws/                             worktrees, and ws/prove/<id>/<repo> proof worktrees; removed unless --keep-workspace
```

## 8. Web UI

`src/server.js` is a Node `http` server on `localhost:8765`. It serves
`ui/index.html` and these endpoints. Reviews run as an async task in the same
process; the trace reaches the browser over Server-Sent Events.

```mermaid
sequenceDiagram
    actor H as Human
    participant B as Browser (ui/index.html)
    participant S as src/server.js
    participant R as reviewGroup

    H->>B: paste links
    B->>S: GET /api/parse?text=
    S-->>B: groups preview
    H->>B: click Review
    B->>S: POST /api/review {text, codebase, prove}
    S->>S: startRun: async task, one group
    S-->>B: {id, groups[]}
    B->>S: GET /api/events?id= (EventSource)
    loop group
        S->>R: reviewGroup(label, prs, {sink, quiet})
        R-->>S: Emitter events (checkout, tool, text, verdict, proof, done)
        S-->>B: SSE data: {group, phase, kind, msg}
        R-->>S: session dir
        S-->>B: SSE status done {session, findings}
        B->>S: GET /api/session?name=
        S-->>B: findings.json + trace.jsonl + report.md + comments{id: findingComment}
    end
    S-->>B: SSE run_done

    opt post
        H->>B: tick findings, Post selected
        loop each ticked finding
            B-->>H: dialog: editable comment, Post / Skip / Stop
            H->>B: Post
            B->>S: POST /api/post {session, id, body, confirmed:true}
            S->>R: postCommentApi
            R-->>S: {mode: inline|general, url}
        end
    end
```

Endpoints:

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | the page |
| GET | `/api/config?codebase=` | default codebase root, or whether a given one exists and how many repos it holds |
| GET | `/api/parse?text=` | preview of the group parsed from pasted text |
| POST | `/api/review` | start a run; body `{text, codebase, prove}`; `prove: true` runs the prove pass |
| GET | `/api/run?id=` | run status |
| GET | `/api/events?id=` | SSE stream of trace events; ends with `run_done` |
| GET | `/api/sessions` | past sessions on disk, newest first |
| GET | `/api/session?name=` | one session: findings, trace, report.md, and `comments`, the GitHub comment text of each finding rendered by `findingComment` |
| POST | `/api/post` | post one finding; refused without `confirmed: true` |

Every POST must carry the header `x-advreview: 1`, which the page adds to its
`fetch` calls. A browser sends a custom header cross-origin only after a CORS
preflight, and this server never answers one, so a page on another site
cannot start a review or post a comment through the reviewer's local server.
A POST without the header gets 403.

The input pane has a "Prove findings" checkbox, off on every page load, that
sends `prove: true`. The report pane renders, in order: codebase root, PR
links, the status line (with proven, reproduced and not-reproduced counts when
proofs ran), summary, cross-PR check, spec table, findings (live, then
refuted, with an `N LANES` flag on findings several lanes found, a `PROVEN
REGRESSION`, `REPRODUCED` or `NOT REPRODUCED` flag, and a proof block with the
command, exit codes, output tail and the test), notes, the lanes that ran with the raw and merged
candidate counts, and the total model cost and turns. Tool events from a
lane show its tag, for example `[hunt state]`, so interleaved lanes stay
readable in the trace pane. The post dialog fills its comment from the
session's `comments`, so the UI and `advreview post` send the same text,
reproduction included.

Trace event kinds: `info`, `ok`, `warn`, `error`, `tool`, `text`, `verdict`,
`proof` (with `id`, `status`, `regression`, `done`, `total`), `done`, plus
server-only `status` and `run_done`. Phases: `checkout`, `hunt`, `verify`,
`prove`, `done`.

## 9. Why these choices

- **Full checkout, not diff only.** Most regressions live in callers the diff
  does not touch. The hunt prompt tells the model to grep every changed symbol.
- **Parallel hunt lanes, each over everything pasted.** One hunt run
  covers ten regression classes, the spec table and the dependent-project
  search with one attention budget, and it stops early: the saved sessions that record turns used 6 to 103
  turns for hunt and verify together, against a 200-turn hunt cap, and 10
  of 18 sessions reported no finding. Recall, not precision, was the gap
  (verify confirmed 20 of 24 candidates). Four lanes with one focus each spend a full budget per focus,
  in the same wall-clock time. Each lane still sees every PR in one context,
  so cross-repo contracts are never split; the lanes split attention, not
  PRs. The merge is code, not a model call, so it cannot invent or drop a
  finding. `--lanes single` restores the one-run hunt. Cross-repo contracts
  (API shape, event payload, deploy order) are only visible when all PRs are
  in one context. The parser cannot split a paste, so a dependent set is never
  reviewed piecemeal by accident.
- **Separate verify run per finding.** A single-pass reviewer overclaims.
  A fresh run told to refute the finding drops the weak ones and sharpens the
  rest. Failures in this pass degrade to `UNCERTAIN` instead of losing the hunt.
- **Structured output via `--json-schema`.** The report and the poster read
  typed JSON, not prose, so they never parse model text.
- **One codebase root for everything.** The parent directory of all platform
  repos (default `~/workspace/git`, configurable from CLI and UI) serves two
  purposes: PR repos are found there by origin URL, so no second clone; and
  every other repo there is opened to the reviewer as a dependent project. A
  PR that touches one repo can still break a consumer in another, and that
  consumer has no PR to review. Worktrees keep the reviewer's own branch and
  working tree untouched.
- **Read-only reviewer by default.** Hunt and verify get no shell beyond
  read-only git. Without `--prove`, reviewing never executes PR code on the
  reviewer's machine. Spec comes from a spec PR in the group, not a side
  channel.
- **Proof by execution, opt-in.** Two readers can agree and both be wrong,
  and a PR author can argue with a reading. Nobody argues with a test that
  fails at the head and passes at the base. The prove pass trades the
  read-only guarantee for that, so it is off unless the reviewer asks, per
  run, and the UI checkbox is never remembered. Three rules keep the proof
  honest. The model only claims; the tool re-runs the command and reads the
  exit code itself. Before the re-run, `git checkout --force` puts the
  worktree back at the exact head, so the only change that survives is the
  test file. And the base run separates "the PR broke it" from "it was
  already broken" or "the test only fails because it needs PR code", so a test
  that fails everywhere is never shown as a proven regression. Each proof
  gets its own worktree, so parallel provers cannot see each other's files. A
  proof that cannot run costs nothing but its turns: the finding keeps its
  verify verdict.
- **Node package, zero dependencies.** Runs with the Node already on a
  developer's machine. Nothing to install behind a corporate proxy, no lock
  file to audit, no build step.
- **Human in the loop for posting.** Findings reach GitHub only after a
  person reads the report and answers `y` per comment (CLI) or clicks Post in
  the per-finding dialog (UI). The server refuses a post without the
  `confirmed` flag.
- **Node built-ins only, single HTML file.** No npm dependencies, no build,
  no framework updates. The UI is a thin view over the same functions the
  CLI calls.
- **Facts from code, judgment from the model.** File counts, line counts,
  new and deleted files, and which existing tests the diff touches are
  computed by `src/diffstat.js` and stated in `context.md`. A model that
  counts gets it wrong often enough to undermine a report that is otherwise
  right.
- **A notes channel beside the findings.** The 50% bar keeps the findings
  list short, but a reviewer still wants to hear "the PR body says V3 only,
  the change lands on v1 and v2 too" or "this test claim could not be
  checked". Notes carry those without the cost of a verify pass and without
  ever being posted.
- **PR bodies are claims.** The context labels the body as the author's
  claims and the hunt prompt says a test claim is backed only by a test in
  the checkout. Spec rows marked met need code evidence; a change that
  spills outside the requirement's stated scope is partial.
- **Degrade, do not lose.** A hunt that spends all its turns reading is
  resumed once and told to answer from what it has. The read-only allowlist
  names exact commands (`ls`, `cat *`) rather than prefixes, so `lsof` and
  `catch` are not admitted by accident.
