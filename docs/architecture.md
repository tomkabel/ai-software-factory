# Architecture and ownership

This diagram records the current product boundaries and the coordinator boundary selected by the remediation plan. The factory domain/application split is a target for milestones 3–5; the current CLI still combines those responsibilities.

```mermaid
flowchart LR
  operator["Operator / Claude Code"]
  plugin["Factory plugin: skills and hooks"]
  cli["Factory CLI"]
  state[("Coordinator checkout: factory/ records and Git history")]
  worker["Builder worktree: assigned product files"]
  gates["Local checks and hosted CI"]
  server["Product server: src/"]
  browser["Browser client: public/js/"]
  db[("Product SQLite database")]

  operator --> plugin --> cli
  cli --> state
  cli --> worker
  worker --> gates
  gates --> cli
  browser -->|HTTP JSON| server --> db
```

## State ownership

| State or responsibility | Owner | Other participants |
|---|---|---|
| Ticket, spec, run, approval and factory history | Designated coordinator checkout | Workers return artifacts; they do not write coordinator state |
| Product source changes | One admitted builder worktree | Coordinator inspects and merges the accepted change |
| Product persistence | `src/db.ts` and migrations | `src/server.ts` calls the database module |
| Browser view state and rendering | `public/js/` modules | `public/index.html` loads browser modules |
| Deterministic gate result | Check scripts and CI workflow | Coordinator consumes exit status and retained logs |
| Human acceptance | Operator | Model stations can recommend; they cannot substitute for acceptance |

The coordinator owns factory state and serializes publication. Workers own only their assigned product worktree. CI verifies a candidate revision; it does not own tickets, approvals, or merge decisions. Until the later milestones extract domain/application/adapter modules, `plugins/factory/scripts/cli.ts` remains the single mixed implementation boundary.

## History v1 bootstrap

`factory/history/v1/00000000.json` is the immutable, digested snapshot produced
by `migrate-ledger`. It contains the source revision, a digest for every v0
ticket, run, spec and kaizen input, lossless source bytes, Git-derived ticket
transitions, preserved raw run histories, explicit unknowns and the census at
the snapshot time. Imported approvals and outcomes do not authorize new work.
The reader rejects sequence gaps, digest-chain changes, duplicate record IDs,
unknown schemas and duplicate operation completion. Ticket Markdown and other
v0 files remain the active projections until the later history-writer cutover;
the bootstrap command alone does not activate replay-backed mutations.

## Import boundaries

- Product code may depend on its own layers and shared contracts. It must not import factory runtime code.
- Browser code under `public/` must not import server implementation under `src/`.
- Factory domain code must not depend on adapters. Adapters may implement ports consumed by domain/application code.
- New import cycles fail the architecture check.
- The existing `public/js/views/detail.js → public/js/views/list.js` edge is recorded as a diagnostic exception. It exists because detail rendering reuses `tagChip`; this check does not authorize adding more cross-view imports.
- Ca, Ce and instability are reported as diagnostics. They are not merge thresholds in this milestone.

## Contracts and verification

The browser/server contract is the JSON API served by `src/server.ts`; the factory CLI and its on-disk records are a separate contract. The deterministic check derives static imports from TypeScript's installed compiler API. A source-level exception is explicit and reviewable; cycles and prohibited direction changes are not grandfathered.

`maxRounds`, `maxDiffLines`, station model tiers, coordinator choice, and local merge/hosted CI policy each have a decision record in `docs/decisions/`. The decision coverage test requires the records and checks that the configured thresholds and model tiers match them.
