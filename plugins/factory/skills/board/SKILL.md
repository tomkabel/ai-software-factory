---
description: Shows the factory board (every ticket by status) and the yield report.
allowed-tools: Bash(factory *)
disable-model-invocation: true
---

Run `factory board --json` and `factory report --json`. Require version 1 and
render their `data`. Label the report legacy run-file metrics, not a ticket
census. For each ticket in NEEDS-HUMAN, add one line with the reason
from `data.run.events` in `factory show <id> --json`, and remind the user they can
`/factory:approve <id>` or `/factory:reject <id> <reason>`.
