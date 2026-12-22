import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { planSource, readLedger, readSources, type LedgerTicket } from "../../plugins/factory/scripts/intake.ts";
import { FactoryRepo } from "./harness.ts";

const ledger: LedgerTicket[] = [
  { id: "T-001", title: "Hand-filed", status: "merged", source: "manual" },
  { id: "T-002", title: "From plan", status: "ready", source: "plan#A" },
];
const item = (key: string, extra: Record<string, unknown> = {}) => ({ key, title: `Title ${key}`, body: "Behaviour.\n- done (check: true)", ...extra });

test("intake plan: filed keys are skipped, new keys are filed, links and dependencies resolve", () => {
  const planned = planSource("plan", { contractVersion: 1, items: [
    item("plan#A"), item("plan#B", { existing: "T-001" }), item("plan#C", { dependsOn: ["plan#A", "plan#B"] }),
    item("plan#D", { dependsOn: ["plan#C"] }),
  ] }, ledger);
  assert.deepEqual(planned.map((p) => [p.key, p.action, p.id ?? null]), [
    ["plan#A", "filed", "T-002"], ["plan#B", "linked", "T-001"], ["plan#C", "new", null], ["plan#D", "new", null],
  ]);
});

test("intake plan: malformed items are reported, not filed", () => {
  const planned = planSource("plan", { contractVersion: 1, items: [
    item("other#X"), item("plan#E", { title: "two\nlines" }), item("plan#F", { existing: "T-999" }),
    item("plan#G", { dependsOn: ["plan#later"] }), item("plan#H"), item("plan#H"), item("plan#I", { existing: "T-002" }),
  ] }, ledger);
  assert.deepEqual(planned.map((p) => p.action), ["invalid", "invalid", "invalid", "invalid", "new", "invalid", "invalid"]);
  assert.throws(() => planSource("plan", { items: [] }, ledger), /contractVersion/);
});

test("intake config: names are validated and unique", () => {
  assert.deepEqual(readSources('{"sources":[{"name":"plan","command":"echo"}]}'), [{ name: "plan", command: "echo" }]);
  assert.throws(() => readSources('{"sources":[{"name":"Plan","command":"echo"}]}'), /name/);
  assert.throws(() => readSources('{"sources":[{"name":"p","command":"a"},{"name":"p","command":"b"}]}'), /duplicate/);
});

test("intake end to end: dry run writes nothing, apply files once, a second apply files nothing", () => {
  const repo = new FactoryRepo();
  try {
    const items = { contractVersion: 1, items: [
      item("plan#one", { existing: "T-001" }), item("plan#two", { dependsOn: ["plan#one"], priority: 2 }), item("plan#three", { dependsOn: ["plan#two"] }),
    ] };
    repo.write("plan.json", JSON.stringify(items));
    repo.write("factory/intake.json", JSON.stringify({ sources: [{ name: "plan", command: "cat plan.json" }] }));
    repo.git("add", "."); repo.git("commit", "-qm", "intake source");
    repo.cli(["coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD"), "--json"]);

    const dry = repo.cli(["intake", "--json"]);
    assert.equal(dry.status, 0, dry.stderr);
    const drySource = JSON.parse(dry.stdout).data.sources[0];
    assert.equal(drySource.notRun, true, "dry run must not execute source commands");
    assert.deepEqual(drySource.items, []);
    assert.equal(readLedger(repo.root).length, 3, "dry run must not file tickets");

    const applied = repo.cli(["intake", "--apply", "--json"]);
    assert.equal(applied.status, 0, applied.stderr + applied.stdout);
    const after = readLedger(repo.root);
    assert.deepEqual(after.slice(3).map((t) => [t.id, t.source, t.status]), [["T-004", "plan#two", "ready"], ["T-005", "plan#three", "ready"]]);
    assert.match(readFileSync(join(repo.root, "factory/tickets/T-005.md"), "utf8"), /^depends_on: \[T-004\]$/m);
    assert.match(readFileSync(join(repo.root, "factory/tickets/T-004.md"), "utf8"), /^depends_on: \[T-001\]$/m);
    assert.equal(repo.git("status", "--porcelain"), "");

    const again = repo.cli(["intake", "--apply", "--json"]);
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout).data.sources[0].items.map((p: { action: string }) => p.action), ["linked", "filed", "filed"]);
    assert.equal(readLedger(repo.root).length, 5, "second apply must be a no-op");
  } finally {
    repo.dispose();
  }
});

test("intake: a failing source command fails the run without filing", () => {
  const repo = new FactoryRepo();
  try {
    repo.write("factory/intake.json", JSON.stringify({ sources: [{ name: "plan", command: "echo boom >&2; exit 4" }] }));
    const run = repo.cli(["intake", "--apply"]);
    assert.equal(run.status, 1);
    assert.match(run.stdout, /ERROR command exited 4: boom/);
    assert.equal(readLedger(repo.root).length, 3);
  } finally {
    repo.dispose();
  }
});
