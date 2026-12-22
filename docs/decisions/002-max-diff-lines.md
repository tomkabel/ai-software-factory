# ADR 002: Diff-size escalation threshold

- Status: Retain the configured guardrail; calibration deferred.
- Decision: Keep `maxDiffLines: 400`. Crossing the limit escalates a change for human review; it is not permission to split changes to evade review.
- Context: The current config uses 400 lines. Historical ticket T-006 reached 539 lines and was escalated. The available history does not show that 400 is a calibrated risk boundary.
- Alternatives: A lower threshold catches smaller broad changes but creates more review work. A higher threshold reduces escalations but admits larger changes. Removing the threshold discards a simple signal.
- Rationale: Preserve the current conservative, reversible threshold while the deterministic gate work proceeds. Keep size as one escalation signal alongside protected paths, checks and human review.
- Revisit when: Record diff size, escalation reason, reviewer findings, false alarms and escaped defects for supervised changes. Reassess only after multiple independently reviewed cases span both sides of the threshold.
- Evidence: `factory/config.json`; `audit/ai-software-factory-audit-v3.md` Pr7 and P3-4; `PLAN.md` §5b.
- Evidence: optional `maxTestDiffLines` (`plugins/factory/scripts/git-changes.ts`, `test/factory/git-changes.test.ts`) caps test files separately so `maxDiffLines` can measure non-test change alone; it is unset in the shipped configs, so their behaviour is unchanged.
