# ADR 001: Rework round limit

- Status: Retain the configured value for deterministic implementation; unvalidated as a convergence threshold.
- Decision: Keep `maxRounds: 2`. Count every build attempt, including an attempt after merge conflict, against the same ticket budget.
- Context: The existing config sets two rounds. The audit found one historical rework, and it followed a merge conflict and size escalation rather than an evaluator FAIL. That observation does not establish that two rounds are sufficient.
- Environment failures (amendment, 24.12.2026): the evaluator may return `BLOCKED` when it found no defect but could not collect the evidence (a held lock, a missing tool, a denied permission). `BLOCKED` sends the ticket to a person and never starts another build. `check` failures do not use a round either: the `SubagentStop` gate returns them to the same builder, up to three times. Amended 31.12.2026: it also returns `BLOCKED` for a break it reproduced when the environment kept it from checking whether the default branch has the same break.
- Measured, 24.12.2026: in the MATx backtests 10 tickets got a second build and 7 of them then passed or were approved. The other 3 failed on an e2e environment that could not run (2) or a ticket that contradicted itself (1), so a third round would not have helped. Of 23 recorded inspection FAILs (backtests and live), 6 reported no code defect, only evidence that could not be collected.
- Alternatives: One round reduces rework cost but can stop recoverable work early. More than two rounds may help convergence but increases cost and can repeat a bad loop. An unbounded loop removes a useful stop condition.
- Rationale: Preserve the established bounded behavior while milestone 1 establishes deterministic gates. This is a safety bound, not a claim of calibrated optimality.
- Revisit when: Supervised runs record round count, reason for rework, successful recovery and labor per ticket. Reconsider only if repeated, reviewable evidence shows the cap blocks useful recovery without hiding recurring failures.
- Evidence: `factory/config.json`; `audit/ai-software-factory-audit-v3.md` Pr7; `PLAN.md` §5b.
