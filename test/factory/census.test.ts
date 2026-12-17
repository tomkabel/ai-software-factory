import assert from "node:assert/strict";
import { test } from "node:test";
import { census, type CensusInputRow } from "../../plugins/factory/scripts/census.ts";

const DAY = 24 * 60 * 60 * 1000;

function row(id: string, overrides: Partial<CensusInputRow> = {}): CensusInputRow {
  return {
    id,
    status: "ready",
    intakeAt: "2026-12-01T00:00:00.000Z",
    statusAt: null,
    outcomeAt: null,
    historyConfidence: "known",
    currentStatusHasStarted: false,
    events: [],
    cost: { kind: "missing" },
    ...overrides,
  };
}

function merged(id: string, outcomeAt: string, cost = 1): CensusInputRow {
  return row(id, {
    status: "merged",
    outcomeAt,
    currentStatusHasStarted: true,
    events: [{ stage: "build" }, { stage: "evaluate", verdict: "PASS" }, { stage: "merge", result: "merged" }],
    cost: { kind: "known", usd: cost },
  });
}

function rejected(id: string, outcomeAt: string, cost = 1): CensusInputRow {
  return row(id, {
    status: "rejected",
    outcomeAt,
    currentStatusHasStarted: true,
    events: [{ stage: "dispatch" }, { stage: "build" }, { stage: "evaluate", verdict: "FAIL" }],
    cost: { kind: "known", usd: cost },
  });
}

function independentWilson(successes: number, total: number): { low: number; high: number } | null {
  if (total === 0) return null;
  const z = 1.959963984540054;
  const observed = successes / total;
  const zSquared = z ** 2;
  const scale = 1 + zSquared / total;
  const midpoint = observed + zSquared / (2 * total);
  const spread = z * Math.sqrt((observed * (1 - observed) / total) + zSquared / (4 * total ** 2));
  return { low: (midpoint - spread) / scale, high: (midpoint + spread) / scale };
}

function close(actual: number, expected: number, epsilon = 1e-12): void {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} differs from ${expected}`);
}

test("T-006 exact millisecond maturation changes the known three-run fixture from 2/2 to 2/3", () => {
  const terminalAt = "2026-12-02T20:58:40.397Z";
  const fixture = [
    merged("T-002", terminalAt),
    merged("T-011", "2026-12-02T20:52:32.832Z"),
    row("T-006", {
      status: "needs-human",
      statusAt: "2026-12-02T21:12:36.743Z",
      currentStatusHasStarted: true,
      events: [
        { stage: "build" },
        { stage: "needs-human" },
        { stage: "build" },
        { stage: "needs-human" },
      ],
      cost: { kind: "known", usd: 3 },
    }),
  ];

  const before = census(fixture, "2026-12-09T21:12:36.742Z");
  assert.deepEqual([before.m1.numerator, before.m1.denominator], [2, 2]);
  assert.equal(before.counts.pending, 1);

  const at = census(fixture, "2026-12-09T21:12:36.743Z");
  assert.deepEqual([at.m1.numerator, at.m1.denominator], [2, 3]);
  assert.equal(at.classifications.find(({ id }) => id === "T-006")?.classification, "eligible");
  const expected = independentWilson(2, 3)!;
  close(at.m1.wilson95!.low, expected.low);
  close(at.m1.wilson95!.high, expected.high);
  assert.equal(at.m1.wilson95!.low.toFixed(3), "0.208");
  assert.equal(at.m1.wilson95!.high.toFixed(3), "0.939");
});

test("PLAN known answers give six-ticket 2/6 and seven-ticket 2/7 censuses", () => {
  const terminals = [
    merged("T-002", "2026-12-02T20:58:40.397Z"),
    merged("T-011", "2026-12-02T20:52:32.832Z"),
    rejected("T-001", "2026-12-01T10:00:00.000Z"),
    rejected("T-003", "2026-12-01T11:00:00.000Z"),
    rejected("T-004", "2026-12-01T12:00:00.000Z"),
    rejected("T-005", "2026-12-01T13:00:00.000Z"),
  ];
  const t006 = row("T-006", {
    status: "needs-human",
    statusAt: "2026-12-02T21:12:36.743Z",
    currentStatusHasStarted: true,
    events: [{ stage: "build" }, { stage: "needs-human" }, { stage: "build" }, { stage: "needs-human" }],
    cost: { kind: "known", usd: 2 },
  });

  const six = census(terminals, "2026-12-08T23:59:59.999Z");
  assert.deepEqual([six.m1.numerator, six.m1.denominator], [2, 6]);
  assert.equal(six.m1.wilson95!.low.toFixed(3), "0.097");
  assert.equal(six.m1.wilson95!.high.toFixed(3), "0.700");

  const seven = census([...terminals, t006], "2026-12-09T21:12:36.743Z");
  assert.deepEqual([seven.m1.numerator, seven.m1.denominator], [2, 7]);
  assert.equal(seven.m1.wilson95!.low.toFixed(3), "0.082");
  assert.equal(seven.m1.wilson95!.high.toFixed(3), "0.641");
});

test("classifications are mutually exclusive across pending, never-started, outside-window and unknown timing", () => {
  const asOf = "2026-12-16T00:00:00.000Z";
  const result = census([
    row("pending", { status: "building", statusAt: "2026-12-10T00:00:00.001Z", currentStatusHasStarted: true }),
    row("never", { status: "ready", currentStatusHasStarted: false }),
    merged("old", "2026-11-16T00:00:00.000Z"),
    row("unknown-history", { status: "building", statusAt: "2026-12-01T00:00:00.000Z", currentStatusHasStarted: true, historyConfidence: "unknown" }),
    row("unknown-time", { status: "building", statusAt: "not-a-time", currentStatusHasStarted: true }),
  ], asOf);

  assert.deepEqual(result.classifications.map(({ classification }) => classification), [
    "pending", "not-started", "outside-window", "unknown", "unknown",
  ]);
  assert.deepEqual(result.counts, { eligible: 0, pending: 1, "not-started": 1, "outside-window": 1, unknown: 2 });
  assert.equal(result.m1.denominator, 0);
  assert.equal(result.m1.rate, null);
  assert.equal(result.m1.wilson95, null);
  assert.equal(result.m6.usdPerMerged, null);
});

test("terminal outcomes are immediately eligible and re-entry uses only the current status interval", () => {
  const result = census([
    merged("terminal", "2026-12-15T23:59:59.999Z"),
    row("reentered", {
      status: "needs-human",
      statusAt: "2026-12-15T00:00:00.000Z",
      currentStatusHasStarted: true,
      events: [
        { stage: "needs-human", at: "2026-12-01T00:00:00.000Z" },
        { stage: "status", to: "building", at: "2026-12-10T00:00:00.000Z" },
        { stage: "needs-human", at: "2026-12-15T00:00:00.000Z" },
      ],
    }),
  ], "2026-12-16T00:00:00.000Z");

  assert.equal(result.classifications[0]?.classification, "eligible");
  assert.equal(result.classifications[1]?.classification, "pending");
  assert.equal(result.classifications[1]?.eligibleAt, "2026-12-22T00:00:00.000Z");
});

test("M1 requires exactly one build, zero needs-human entries, and merged status", () => {
  const at = "2026-12-10T00:00:00.000Z";
  const result = census([
    merged("success", "2026-12-05T00:00:00.000Z"),
    row("two-builds", { ...merged("ignored", "2026-12-05T00:00:00.000Z"), id: "two-builds", events: [{ stage: "build" }, { stage: "build" }] }),
    row("human", { ...merged("ignored", "2026-12-05T00:00:00.000Z"), id: "human", events: [{ stage: "build" }, { stage: "needs-human" }] }),
    rejected("rejected", "2026-12-05T00:00:00.000Z"),
  ], at);

  assert.deepEqual([result.m1.numerator, result.m1.denominator], [1, 4]);
  assert.equal(result.pipeline.merged, 3);
  assert.equal(result.pipeline.rejected, 1);
  assert.equal(result.pipeline.humanAssisted, 1);
});

test("M6 keeps missing, invalid and true-zero costs distinct and includes unsuccessful attempted work", () => {
  const result = census([
    merged("merged-known", "2026-12-05T00:00:00.000Z", 4),
    rejected("failed-zero", "2026-12-05T00:00:01.000Z", 0),
    row("failed-missing", { ...rejected("x", "2026-12-05T00:00:02.000Z"), id: "failed-missing", cost: { kind: "missing" } }),
    row("failed-invalid", { ...rejected("y", "2026-12-05T00:00:03.000Z"), id: "failed-invalid", cost: { kind: "invalid", raw: "NaN" } }),
  ], "2026-12-10T00:00:00.000Z");

  assert.deepEqual(result.m6, {
    knownSubtotalUsd: 4,
    known: 2,
    total: 4,
    mergedDenominator: 1,
    usdPerMerged: null,
    missing: 1,
    invalid: 1,
    trueZero: 1,
  });
  assert.equal(result.pipeline.attempted, 4);
  assert.equal(result.pipeline.dispatchAttempts, 3);
});

test("M6 computes per-merged cost only when every eligible cost is known", () => {
  const result = census([
    merged("one", "2026-12-05T00:00:00.000Z", 3),
    rejected("two", "2026-12-05T00:00:01.000Z", 2),
  ], "2026-12-10T00:00:00.000Z");
  assert.equal(result.m6.knownSubtotalUsd, 5);
  assert.equal(result.m6.usdPerMerged, 5);
  assert.deepEqual([result.m6.known, result.m6.total, result.m6.mergedDenominator], [2, 2, 1]);
});

test("rolling window is open on the left and closed on the right", () => {
  const asOf = "2026-12-16T00:00:00.000Z";
  const start = new Date(Date.parse(asOf) - 30 * DAY).toISOString();
  const result = census([
    merged("left", start),
    merged("right", asOf),
  ], asOf);
  assert.equal(result.classifications[0]?.classification, "outside-window");
  assert.equal(result.classifications[1]?.classification, "eligible");
});

test("contract is versioned and asOf must be an explicit UTC instant", () => {
  const result = census([], "2026-12-16T00:00:00.000Z");
  assert.equal(result.contract, "factory.census");
  assert.equal(result.version, 1);
  assert.throws(() => census([], "2026-12-16T00:00:00.000+01:00"), /UTC instant ending in Z/);
});
