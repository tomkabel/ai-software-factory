# Observed report baseline

Captured in this detached worktree on 2026-12-16 with Node v26.15.0. The command was:

```sh
batch-slice -- npm run factory -- report
```

Exit: 0. Output (including npm's notices):

```text
npm notice run ai-software-factory@1.0.0 factory
npm notice run plugins/factory/bin/factory report
┌─────────┬─────────┬───────────────┬────────┬────────────┬─────────┬────────────┐
│ (index) │ ticket  │ outcome       │ rounds │ eval fails │ minutes │ cost (usd) │
├─────────┼─────────┼───────────────┼────────┼────────────┼─────────┼────────────┤
│ 0       │ 'T-002' │ 'merged'      │ 1      │ 0          │ '9.2'   │ ''         │
│ 1       │ 'T-006' │ 'needs-human' │ 2      │ 0          │ '22.9'  │ ''         │
│ 2       │ 'T-011' │ 'merged'      │ 1      │ 0          │ '3.6'   │ ''         │
└─────────┴─────────┴───────────────┴────────┴────────────┴─────────┴────────────┘
finished: 3
merged: 2 (67%)
merged on the first build: 2 (100%)
sent to a human: 1
```

This is historical output, not an endorsement of the report's census or yield calculations. The plan identifies their incomplete data as a known defect; the automated report check uses a small controlled fixture and checks its represented run instead of asserting these historical totals.
