# ADR 003: Station model tiers

- Status: Preserve current routing provisionally; effectiveness unvalidated.
- Decision: Retain `builder: sonnet`, `spec-writer: opus`, `evaluator: opus` and `approver: opus`. Do not describe different tiers from the same vendor as independent evaluation.
- Context: The existing agent definitions assign these tiers. The evaluator reads the builder's worktree, both models are from one vendor, and the audit found no matched independent evaluation of the tier choice. Deterministic milestones do not require live model calls.
- Alternatives: Use one tier for all stations for simpler operations and comparable behavior. Use a lower-cost tier for all stations to reduce spend while accepting unknown quality effects. Introduce another vendor for evaluation to test correlated failure, at added integration and evaluation cost.
- Rationale: Avoid changing live model behavior during deterministic gate work. The current assignment is a provisional routing choice, not evidence of evaluator independence or superior quality.
- Revisit when: A separately approved, budgeted, blinded comparison has matched cases, human preferences, quality outcomes and actual costs across model families. A model change also requires explicit operator authorization and regression evidence.
- Evidence: `plugins/factory/agents/{builder,spec-writer,evaluator,approver}.md`; `audit/ai-software-factory-audit-v3.md` Pr4 and C2–C4; `PLAN.md` §§1, 5c.
