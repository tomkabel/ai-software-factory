export const CENSUS_CONTRACT = "factory.census" as const;
export const CENSUS_VERSION = 1 as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = 30 * DAY_MS;
const MATURITY_MS = 7 * DAY_MS;
const WILSON_Z_95 = 1.959963984540054;

export type CensusClass = "eligible" | "pending" | "not-started" | "outside-window" | "unknown";
export type HistoryConfidence = "known" | "unknown";

export interface CensusRunEvent {
  stage: string;
  at?: string;
  to?: string;
  result?: string;
  verdict?: string;
}

export type CostClassification =
  | { kind: "known"; usd: number }
  | { kind: "missing" }
  | { kind: "invalid"; raw?: unknown };

export interface CensusInputRow {
  id: string;
  status: string;
  intakeAt?: string | null;
  statusAt?: string | null;
  outcomeAt?: string | null;
  historyConfidence: HistoryConfidence;
  currentStatusHasStarted: boolean;
  events: readonly CensusRunEvent[];
  cost: CostClassification;
}

export interface CensusClassification {
  id: string;
  classification: CensusClass;
  reason: string;
  eligibleAt: string | null;
  buildCount: number;
  needsHumanCount: number;
  dispatchAttempts: number;
  evaluationCount: number;
  cost: CostClassification;
}

export interface WilsonInterval {
  low: number;
  high: number;
}

export interface CensusResult {
  contract: typeof CENSUS_CONTRACT;
  version: typeof CENSUS_VERSION;
  asOf: string;
  window: { startExclusive: string; endInclusive: string };
  classifications: CensusClassification[];
  counts: Record<CensusClass, number>;
  pipeline: {
    intake: number;
    eligible: number;
    attempted: number;
    inspected: number;
    firstPassAccepted: number;
    merged: number;
    rejected: number;
    humanAssisted: number;
    dispatchAttempts: number;
    acceptedBuildEvents: number;
  };
  m1: {
    numerator: number;
    denominator: number;
    rate: number | null;
    wilson95: WilsonInterval | null;
  };
  m6: {
    knownSubtotalUsd: number;
    known: number;
    total: number;
    mergedDenominator: number;
    usdPerMerged: number | null;
    missing: number;
    invalid: number;
    trueZero: number;
  };
}

function instant(value: string | Date, label: string): number {
  if (value instanceof Date) {
    const time = value.getTime();
    if (!Number.isFinite(time)) throw new TypeError(`${label} must be a valid UTC instant`);
    return time;
  }
  if (!value.endsWith("Z")) throw new TypeError(`${label} must be a UTC instant ending in Z`);
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new TypeError(`${label} must be a valid UTC instant`);
  return time;
}

function optionalInstant(value: string | null | undefined): number | null {
  if (value == null) return null;
  if (!value.endsWith("Z")) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function iso(time: number): string {
  return new Date(time).toISOString();
}

function isTerminal(status: string): boolean {
  return status === "merged" || status === "rejected";
}

function countNeedsHuman(events: readonly CensusRunEvent[]): number {
  return events.filter((event) => event.stage === "needs-human" || (event.stage === "status" && event.to === "needs-human")).length;
}

function classify(row: CensusInputRow, asOfMs: number, windowStartMs: number): CensusClassification {
  const buildCount = row.events.filter((event) => event.stage === "build").length;
  const needsHumanCount = countNeedsHuman(row.events);
  const dispatchAttempts = row.events.filter((event) => event.stage === "dispatch").length;
  const evaluationCount = row.events.filter((event) => event.stage === "evaluate").length;
  const base = { id: row.id, buildCount, needsHumanCount, dispatchAttempts, evaluationCount, cost: row.cost };

  if (row.historyConfidence !== "known") {
    return { ...base, classification: "unknown", reason: "timing history is unverifiable", eligibleAt: null };
  }

  if (isTerminal(row.status)) {
    const outcomeMs = optionalInstant(row.outcomeAt);
    if (outcomeMs == null) {
      return { ...base, classification: "unknown", reason: "terminal outcome time is missing or invalid", eligibleAt: null };
    }
    if (outcomeMs > asOfMs) {
      return { ...base, classification: "unknown", reason: "terminal outcome occurs after the as-of instant", eligibleAt: iso(outcomeMs) };
    }
    if (outcomeMs <= windowStartMs) {
      return { ...base, classification: "outside-window", reason: "terminal outcome is outside the rolling 30-day window", eligibleAt: iso(outcomeMs) };
    }
    return { ...base, classification: "eligible", reason: `terminal ${row.status} outcome is verifiable`, eligibleAt: iso(outcomeMs) };
  }

  if (!row.currentStatusHasStarted) {
    return { ...base, classification: "not-started", reason: "current ticket has never started", eligibleAt: null };
  }

  const statusMs = optionalInstant(row.statusAt);
  if (statusMs == null) {
    return { ...base, classification: "unknown", reason: "current status interval start is missing or invalid", eligibleAt: null };
  }
  if (statusMs > asOfMs) {
    return { ...base, classification: "unknown", reason: "current status interval starts after the as-of instant", eligibleAt: null };
  }

  const maturityMs = statusMs + MATURITY_MS;
  if (maturityMs > asOfMs) {
    return { ...base, classification: "pending", reason: "current started status interval has not reached seven continuous days", eligibleAt: iso(maturityMs) };
  }
  if (maturityMs <= windowStartMs) {
    return { ...base, classification: "outside-window", reason: "current status interval matured outside the rolling 30-day window", eligibleAt: iso(maturityMs) };
  }
  return { ...base, classification: "eligible", reason: "current started status interval has reached seven continuous days", eligibleAt: iso(maturityMs) };
}

function wilson95(successes: number, total: number): WilsonInterval | null {
  if (total === 0) return null;
  const p = successes / total;
  const z2 = WILSON_Z_95 * WILSON_Z_95;
  const denominator = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denominator;
  const radius = (WILSON_Z_95 / denominator) * Math.sqrt((p * (1 - p) / total) + (z2 / (4 * total * total)));
  return { low: Math.max(0, center - radius), high: Math.min(1, center + radius) };
}

export function census(input: readonly CensusInputRow[], asOf: string | Date): CensusResult {
  const asOfMs = instant(asOf, "asOf");
  const windowStartMs = asOfMs - WINDOW_MS;
  const classifications = input.map((row) => classify(row, asOfMs, windowStartMs));
  const eligibleRows = input.filter((_, index) => classifications[index]?.classification === "eligible");
  const eligibleClasses = classifications.filter((entry) => entry.classification === "eligible");

  const counts: Record<CensusClass, number> = {
    eligible: 0,
    pending: 0,
    "not-started": 0,
    "outside-window": 0,
    unknown: 0,
  };
  for (const entry of classifications) counts[entry.classification] += 1;

  let m1Numerator = 0;
  let attempted = 0;
  let inspected = 0;
  let merged = 0;
  let rejected = 0;
  let humanAssisted = 0;
  let dispatchAttempts = 0;
  let acceptedBuildEvents = 0;

  let knownSubtotalUsd = 0;
  let known = 0;
  let missing = 0;
  let invalid = 0;
  let trueZero = 0;

  for (let index = 0; index < eligibleRows.length; index += 1) {
    const row = eligibleRows[index]!;
    const entry = eligibleClasses[index]!;
    const hasAttempt = entry.buildCount > 0 || entry.dispatchAttempts > 0;
    if (hasAttempt) attempted += 1;
    if (entry.evaluationCount > 0) inspected += 1;
    dispatchAttempts += entry.dispatchAttempts;
    acceptedBuildEvents += entry.buildCount;
    if (row.status === "merged") merged += 1;
    if (row.status === "rejected") rejected += 1;
    if (entry.needsHumanCount > 0) humanAssisted += 1;

    const firstPass = row.status === "merged" && entry.buildCount === 1 && entry.needsHumanCount === 0;
    if (firstPass) m1Numerator += 1;

    if (row.cost.kind === "known") {
      if (!Number.isFinite(row.cost.usd) || row.cost.usd < 0) {
        invalid += 1;
      } else {
        known += 1;
        knownSubtotalUsd += row.cost.usd;
        if (row.cost.usd === 0) trueZero += 1;
      }
    } else if (row.cost.kind === "missing") {
      missing += 1;
    } else {
      invalid += 1;
    }
  }

  const denominator = eligibleRows.length;
  const allEligibleCostKnown = known === denominator;

  return {
    contract: CENSUS_CONTRACT,
    version: CENSUS_VERSION,
    asOf: iso(asOfMs),
    window: { startExclusive: iso(windowStartMs), endInclusive: iso(asOfMs) },
    classifications,
    counts,
    pipeline: {
      intake: input.length,
      eligible: denominator,
      attempted,
      inspected,
      firstPassAccepted: m1Numerator,
      merged,
      rejected,
      humanAssisted,
      dispatchAttempts,
      acceptedBuildEvents,
    },
    m1: {
      numerator: m1Numerator,
      denominator,
      rate: denominator === 0 ? null : m1Numerator / denominator,
      wilson95: wilson95(m1Numerator, denominator),
    },
    m6: {
      knownSubtotalUsd,
      known,
      total: denominator,
      mergedDenominator: merged,
      usdPerMerged: allEligibleCostKnown && merged > 0 ? knownSubtotalUsd / merged : null,
      missing,
      invalid,
      trueZero,
    },
  };
}
