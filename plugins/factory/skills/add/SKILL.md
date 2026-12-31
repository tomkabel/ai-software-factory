---
description: Files a new factory ticket.
argument-hint: "<title> [details]"
allowed-tools: Bash(factory *)
disable-model-invocation: true
---

# Add a ticket: $ARGUMENTS

Run this from the repository root. The first line is the title, the rest any details given.
`<end>` is `TEXT_` and eight random letters and digits that you make up for this call, so the
text cannot close the heredoc; in a shell argument, a quote or `$(...)` in it could run.

```
factory add --text-file - <<'<end>'
<title>

<details>
<end>
```

Then run `factory commit-ledger "factory: add <id>"`, and print
the new id.

A ticket the line can finish is small, describes behavior a user can see, and
says what done looks like. If the request is vague ("improve search") or holds
several features, say so and suggest a sharper title or a split before filing.
