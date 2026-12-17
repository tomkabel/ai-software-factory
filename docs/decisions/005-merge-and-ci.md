# ADR 005: Local merge ownership and hosted CI

- Status: Accepted for deterministic release qualification.
- Decision: Keep the serial local coordinator responsible for merge ownership. Use hosted CI as an additional clean-checkout verification gate, with local rehearsals for fast feedback. A release requires both local and hosted evidence on the candidate revision.
- Context: The existing merge path is local and serial. CI was not previously configured. Local runs can validate behavior while hosted authentication or availability is blocked, but they cannot establish that hosted jobs pass.
- Alternatives: Use local checks alone, which leaves the hosted workflow unverified. Move merge ownership to a hosted queue, which adds a service dependency without measured queue pressure. Treat hosted CI as informational, which weakens release evidence.
- Rationale: Keep the core factory policy local and buy commodity repeatable execution through CI. Separate merge authority from test execution. Do not buy or adopt a hosted merge queue without measured queue delay and a source-backed comparison.
- Revisit when: Measure queue wait and concurrency across supervised operation. If those data show material contention, compare hosted queue options using current official product documentation and test the ownership, cancellation and rollback model before adoption.
- Evidence: `PLAN.md` §§1 and 1b–1c; `audit/ai-software-factory-audit-v3.md` §D.7; `.github/workflows/check.yml`.
