# ADR 001: Rework round limit

- Status: Retain the configured value for deterministic implementation; unvalidated as a convergence threshold.
- Decision: Keep `maxRounds: 2`. Count every build attempt, including an attempt after merge conflict, against the same ticket budget.
- Context: The existing config sets two rounds. The audit found one historical rework, and it followed a merge conflict and size escalation rather than an evaluator FAIL. That observation does not establish that two rounds are sufficient.
- Alternatives: One round reduces rework cost but can stop recoverable work early. More than two rounds may help convergence but increases cost and can repeat a bad loop. An unbounded loop removes a useful stop condition.
- Rationale: Preserve the established bounded behavior while milestone 1 establishes deterministic gates. This is a safety bound, not a claim of calibrated optimality.
- Revisit when: Supervised runs record round count, reason for rework, successful recovery and labor per ticket. Reconsider only if repeated, reviewable evidence shows the cap blocks useful recovery without hiding recurring failures.
- Evidence: `factory/config.json`; `audit/ai-software-factory-audit-v3.md` Pr7; `PLAN.md` §5b.
