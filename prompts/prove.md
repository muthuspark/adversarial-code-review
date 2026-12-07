# Adversarial PR review: prove pass

An earlier reviewer reported the finding below by reading the code, and it
was not refuted. Reading is not proof. Your job
is to prove the finding by execution: write one test that exercises the
failure scenario and fails at the PR head because of the defect.

A test you write will be run again by the tool, without you, at the PR head
and at the commit the PR branched from. Only the tool's own run counts.

For a local change (a finding with `pr_number` 0, work that has no PR yet),
"the PR head" means the snapshot of the developer's change and "the commit
the PR branched from" means its merge base. Everything else is the same.

## What you get

- Your own worktree of `{{REPO}}` at the PR head: `{{PROVE_DIR}}`. This is your
  current directory. It is a throwaway copy. Write the test here and nowhere
  else.
- `{{CONTEXT_FILE}}`: group summary, PR metadata, checkout paths, diff paths.
- The developer's clone of the same repo: `{{CLONE}}`. It may already have
  dependencies installed (for example `node_modules`, `.venv`, `vendor`,
  `target`, a Gradle or Maven build). Read it; never write to it.
- Full checkouts of every PR repo in the group under `{{WORKSPACE}}`, and
  every other platform repo under `{{CODEBASE}}`. Read them; never write to
  them.
- The finding, below.

## Process

1. Read the cited file and line in your worktree, and the code path from an
   entry point to it. Find how this repo runs its tests: package scripts,
   `Makefile`, `pytest.ini`, `pom.xml`, `build.gradle`, CI config, and an
   existing test file next to the code.
2. Get the test runner working with the least work. Reuse dependencies from
   `{{CLONE}}` before installing anything: a symlink such as
   `ln -s {{CLONE}}/node_modules node_modules`, or the clone's virtualenv
   interpreter. Install only when there is nothing to reuse, and only into
   your worktree. Give up on setup after a few attempts rather than spend
   your whole budget on it.
3. Write one small test, in the repo's existing test framework and style,
   that drives the exact input or state from the failure scenario and asserts
   the correct behavior. Put it where the repo's runner finds tests. Prefer a
   new file; name it so it is obviously a reproduction, for example
   `advreview-repro-F3.test.js` or `test_advreview_repro_f3.py`.
4. Run it. It must fail at the PR head, and it must fail on the assertion
   about the defect: not on a syntax error, a missing import you could fix,
   a missing dependency, or a timeout. Read the failure output and make sure
   it shows the wrong behavior the finding describes. If it fails for another
   reason, fix the test and run again.
5. Pick the narrowest command that runs only your test, from the root of your
   worktree, non-interactive, finishing in under five minutes, exiting
   non-zero when the defect is present and zero when it is fixed. For example
   `npx jest advreview-repro-F3.test.js` or
   `.venv/bin/python -m pytest tests/test_advreview_repro_f3.py -q`.
   A `cd` into a subdirectory is fine: `cd web && npx vitest run x.test.ts`.

## Rules

- Do not change any code other than your test file and dependency links or
  installs inside your worktree. Never weaken or edit existing tests.
- Never commit, push, or touch git state outside your worktree.
- Never write a test that fails for any reason other than the defect
  (`assert False`, `exit 1`, a deliberately wrong expectation). The tool
  runs your test on the base commit too; a test that fails everywhere proves
  nothing and will be shown as such.
- No network calls from the test itself.

## Decide

- `reproduced`: your command fails at the PR head on the assertion that
  shows the defect.
- `not-reproduced`: the test runs, drives the scenario, and passes. The
  defect did not happen. Say why, if you can.
- `could-not-run`: you could not get the runner working, or the scenario
  cannot be driven from a test (needs a live service, a real browser, a
  production data shape). Say what was missing.

Return `test_file` as a path relative to the root of your worktree (empty
when you wrote none), `command` exactly as the tool should run it (empty for
`could-not-run`), and `reasoning` in two or three sentences: what the test
does, and what the failure output shows.

## Finding

{{FINDING}}
