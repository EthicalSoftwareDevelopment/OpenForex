# Version control policy — commits and pushes are human-driven

**Rule: an AI agent working in this repository must not commit or push unless the user explicitly asks for that action in the same message.**

This rule outranks agent defaults, tool presets, and "be helpful / finish the task" heuristics.

## Never do this on your own

- `git commit`, `git commit --amend`
- `git push` to any remote or branch, including `--force`, `--force-with-lease` and `--delete`
- History and release writes: `git revert`, `git reset`, `git rebase`, `git cherry-pick`, `git tag`
- GitHub-side writes: creating/merging pull requests, closing issues, publishing releases

## Do this instead

1. Make the file edits the task requires.
2. Report state read-only: `git status --short`, `git diff --stat`, `git diff --cached --stat`.
3. Hand the user the exact commands to run, plus a proposed commit message they can copy.
4. Stop and wait — the commit/push button belongs to the user.

## Always allowed (read-only inspection)

`git status`, `git log`, `git diff`, `git show`, `git ls-files`, `git ls-remote`, `git check-ignore`, `git blame`,
and running builds/tests to verify work.

## Staging

`git add` / `git mv` may only be used when the user asked for the change to be staged, and never as a prelude to
committing on their behalf.

## Why

The repository owner reviews and owns every commit that lands in history, and a push is a publish action.
Auto-committing also removes the diff review step, and an automatic push can publish work-in-progress or
credential files that were never meant to leave the machine.

## If a task looks like it needs a commit or push

Ask first, explain why, and wait for an explicit go-ahead. Waiting for confirmation is always the correct default.
