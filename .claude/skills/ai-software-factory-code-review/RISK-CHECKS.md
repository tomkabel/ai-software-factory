# Risk check

The check that sets a self-review's risk line. It applies only when you review your own PR; a review of a
colleague's PR skips it. The skill reads this file from the default branch, so a change cannot loosen the check that
judges it.

The review already catches breakage: a confirmed Critical or High finding is fixed before a self-review. This check
catches what findings cannot: a correct change whose harm a revert would not undo. Every row passing is
`pr-review-risk: low` in the self-review. Any row failing is `pr-review-risk: one-way-door`, and the PR waits for a
maintainer.

There is no CODEOWNERS file or branch ruleset. The factory's own `alwaysEscalate` list in `factory/config.json`
already sends `.claude/`, `.claude-plugin/`, `plugins/`, `factory/`, `package.json` and `package-lock.json` to a
person, so concentrate on the mixed paths outside it.

## One-way door

Fail when reverting the merged change would not undo its effect on users:

- a migration in `migrations/` that drops, renames or deletes, or edits an existing file, or a `src/db.ts` change
  that rewrites rows a released version reads;
- a change to the on-disk format of `factory/tickets/*.md`, `factory/runs/*.json` or the factory history v1 folder that the
  current CLI cannot read back, or that rewrites existing records;
- state written outside the tree that a revert leaves behind: the coordinator registration, writer lock or operation
  files under the Git common directory, or the host-local authority record from `authority-provider.ts`;
- a widening of who may merge or write: fewer `alwaysEscalate` entries, a higher `maxDiffLines`, a looser
  `migrations.destructive` pattern, or a CI `permissions`/trigger change;
- `OPENROUTER_API_KEY`, a request or a response reaching a log, fixture or page.

Pass anything a revert or a fix repairs: bug fixes, refactors, internal tools, tests, docs. On a fail, name the
change and why a revert does not undo it, in one sentence.
