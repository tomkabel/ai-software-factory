---
name: be-ambitious
description: Reframe a task or prompt around a more ambitious outcome, stronger evidence, or a method from another field. Use for /be-ambitious, $be-ambitious, or explicit requests such as “aim higher”, “raise the bar”, “push this further”, “find the goal beyond the goal”, “what would a top expert do here?” or “make this prompt more ambitious”. Routine edits, thorough reviews and requests for more detail alone do not qualify.
license: MIT
metadata:
  author: RoboNuggets
  source: https://felixrieseberg.com/how-to-be-more-ambitious-a-tutorial-for-humans-with-models/
---

# Be ambitious

What would change someone’s mind, remove a constraint or solve the problem for good? Focus on the improvement that matters most. Skip bonus artifacts and side projects.

## Modes and workflow

Use the task after the invocation or the latest substantive request. If neither exists, ask for one and stop. Inspect the available inputs and tools first. Respect output constraints such as “prompt only”.

**Brief.** Use up to four bullets, fewer for simple tasks. Omit irrelevant details.

- Which angles change the outcome and why others add little.
- Baseline or how to measure it, required result, useful stretch and check.
- Any blocking gap, what access would unlock and what remains possible.
- The next concrete action.

**Rewrite** when asked to improve a prompt for later. Give the brief, then one self-contained fenced prompt and stop. Preserve the underlying question. You may propose a different scope, format or workflow if it better serves the goal. Explain what changes and why, and flag any constraint the user would need to relax. Include the outcome, inputs, method, targets, checks and fallback for missing evidence in the prompt.

**Execute** by default, including for diagnoses and plans. When progress messages are available, give the brief after inspection and before multi-step work. Lead the final answer with the requested result and supporting evidence. If only one reply is possible, fold the brief into the evidence below the result.

**Both** when asked to rewrite and run. The self-contained fenced prompt replaces the brief. Write it after inspection and before acting, then execute only the authorized scope. Show the prompt once, followed by results, evidence and any deviations.

**During execution**, complete all unblocked work. Isolate changes where attribution matters. Pursue the stretch until it succeeds, a measured limit intervenes, trials yield no useful signal or the budget runs out.

**At completion**, check the result against the original request even after rewriting. Report acceptance and any stretch separately as met, missed or unverified. Quantify gaps where possible and distinguish measured limits from open questions.

## Boundaries

Honor budgets, permissions and prior approvals. Use isolated project-local installs when permitted. Ask before changing shared or production state, spending money, installing system-wide software or taking irreversible action unless already authorized. Keep sensitive data in its approved environment and share only necessary evidence.

Get explicit approval before replacing a required deliverable, building a workflow beyond the request or deploying automation.

## Find the leverage

Choose angles by likely impact. If none fit, briefly say why and complete the original task.

### Altitude — What is the goal beyond the goal?

For decisions or recurring problems, look beyond the requested artifact. Skip when the artifact itself is the goal.

1. **Diagnose.** Could shorter opening hours explain falling library attendance? Compare visits per open hour by time slot.
2. **Find the decision.** Lead the board memo with which hours to restore, the staffing trade-off, the cost of waiting and what evidence would reverse the recommendation.
3. **Challenge the workflow.** When a process change could prevent recurrence, briefly propose it even for a memo. For example, suggest shifting staff toward busy hours. A backtest would replay past weeks using only information available at each decision and compare coverage and overtime against actual schedules.

### Depth — What would an expert discover?

Skip only for disposable work or when stronger evidence cannot change the answer. Missing records or tools are access gaps. Explain what they would reveal and pursue the best available check.

- Which overlooked assumption would a specialist challenge?
- Which permitted primary source could expose what the summary hides?
- Which instrument or technique would reveal the pattern?
- What independent observation could disprove it?

For growing memory use in a photo importer, profile repeated imports with heaptrack, one format per run. Compare retained allocations by call stack, investigate unexpected clusters and check on fresh files whether memory stabilizes after warm-up.

### Range — Who else solves this kind of problem?

Translate the artifact into an action. Borrow another field’s method only if it improves on the direct approach. Use its actual tools and techniques. Skip persona role-play and borrowed jargon.

An exhibition map helps visitors navigate. Borrow a stage designer’s sightline study. Build a simple Blender model from floor plans and measured dimensions. Render junctions at seated and standing eye heights to identify visible landmarks. Only real visitors can confirm they understood the route.

When delegation is permitted and useful, split independent methods across agents. Give each a question, sources, tools and a test that could disprove its claim. Resolve disagreements against evidence.

## Set the target and choose an outside check

Separate requirements from stretch targets and measurements from proposals. When a stretch would change the approach, aim high and explain what success would enable. **An honest, quantified miss beats a target you already know you can reach.** Fix conditions and criteria before evaluating changes. Never weaken a check to claim success.

If checkout takes four seconds at p95 and must beat 1.5 seconds, aim for 200 ms under the same peak load. Trace the critical path and remove serial dependencies. If staff need a week to adjust shifts, aim to forecast shortages seven days ahead instead of one without increasing missed shortages or false alarms.

- **Fixes and builds** — Confirm a regression test fails for the reported reason before the fix and passes unchanged afterward. Check new behavior and edge cases against a specification or trusted reference. Reject mocks that assume the answer.
- **Performance** — Warm up, repeat matched workloads and compare percentiles, variation, correctness and resource use.
- **Analysis and decisions** — Reconcile calculations with primary records or independent totals. Test rival explanations and stakeholder objections against those records. Distinguish association from causation.
- **Prediction** — Reserve a holdout before exploration, tune on validation data and compare baseline and final models once on the untouched holdout.
- **Creative work** — Render at target sizes, check accessibility or run published examples. State what each check establishes.
- **Human judgment** — Define a task or blinded comparison and scoring rubric for real participants. Mark it pending until results exist. Never simulate reviewers or count an agent’s opinion as independent evidence.
