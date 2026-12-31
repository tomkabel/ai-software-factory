---
description: Rejects a factory ticket and records one actionable kaizen item through coordinator-guarded CLI commands.
argument-hint: "<ticket-id> <reason>"
allowed-tools: Bash(factory *)
disable-model-invocation: true
---

# Reject $ARGUMENTS

The first argument is the ticket id. The remaining text is the rejection
reason. Add a separate, actionable factory improvement that addresses the
cause; do not restate the rejection reason as the kaizen item.

1. Run `factory show <id> --json` and `factory config --json`. Confirm the ticket
   exists and is not already `merged` or `rejected`. If it is terminal, stop
   without writing. Then, if `data.policy.pullRequests` from the config is set
   (ADR 007) and the run record from `show` has a `pr` event without a later
   `pr-decision`, tell the user to close that PR with a comment instead and stop:
   `factory pr-sync` records the rejection, and a `kaizen: <improvement>`
   comment line becomes the kaizen item.
2. Run `factory coordinator-status --json`. If an operation is already active,
   stop and report its identity; do not join an operation whose token was not
   supplied by its owner.
3. Form one concise, actionable improvement. Run
   `factory kaizen-add <id> --text-file - --dry-run --json` with the improvement on stdin. The dry run
   validates the ticket reference, item, and kaizen file layout without writing.
   Stop if it fails.
4. Run `factory set <id> rejected --text-file -` with the reason on stdin, as a plain write. No operation is
   held, the same as the `set` calls in `run/SKILL.md`. `operation-exec` cannot
   carry this step: `set` needs explicit operation flags that the child cannot
   receive, and a shell wrapper would make the write a grandchild, which the
   coordinator rejects. Stop if it fails.
5. Run `factory operation-exec --json -- factory kaizen-add <id> --json --text-file -` with the same
   one-line improvement on stdin.
   The child is the only process that writes under the operation, and
   `kaizen-add` reads the token that `operation-exec` exports to it, as
   `spec-accept` does in `run/SKILL.md` step 3. The CLI validates that the
   ticket is rejected and inserts the item under `## Open` in
   `factory/kaizen.md`. Stop if it fails.
6. Run `factory commit-ledger "factory: reject <ticket-id>"`. It is a plain
   command and fails on pending `factory/` changes, which confirms steps 4 and 5
   were published.

Pass the reason and the improvement on stdin with a quoted heredoc
(`--text-file - <<'<end>'`, the text, then a line with only `<end>`), never as a shell
argument. `<end>` is `TEXT_` and eight random letters and digits that you make up for each
call, so the text cannot close the heredoc. In a shell argument a quote, a backtick or `$(...)` would change the text or run as a command. Never run
`operation-begin` or `operation-resume`. If any command fails, stop, report the
failed command and its diagnostic, and leave recovery to the coordinator owner.
If step 4 succeeded and step 5 failed, say so: the ticket is rejected without a
kaizen item. Do not retry a write with changed content, edit a file, or
partially process a rejection through another path.
