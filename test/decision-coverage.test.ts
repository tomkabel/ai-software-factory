import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const decisionsRoot = path.join(repoRoot, "docs/decisions");
const configs = ["factory/config.json", "plugins/factory/templates/config.json"];
const thresholdRecords = {
  maxRounds: "001-max-rounds.md",
  maxDiffLines: "002-max-diff-lines.md",
};

function readDecision(file: string): string {
  const decision = readFileSync(path.join(decisionsRoot, file), "utf8");
  for (const field of ["Decision", "Alternatives", "Rationale", "Revisit when"]) {
    assert.ok(decision.includes(`\n- ${field}: `), `${file} needs a ${field} entry`);
  }
  return decision;
}

test("factory threshold defaults remain covered by decision records", () => {
  for (const configPath of configs) {
    const config = JSON.parse(readFileSync(path.join(repoRoot, configPath), "utf8"));
    for (const [key, file] of Object.entries(thresholdRecords)) {
      assert.ok(Number.isSafeInteger(config[key]), `${configPath} must configure an integer ${key}`);
      assert.ok(readDecision(file).includes(`\`${key}: ${config[key]}\``),
        `${configPath}: update ${file} for ${key}: ${config[key]}`);
    }
  }
});

test("station model tiers and workflow decisions remain documented", () => {
  const modelDecision = readDecision("003-model-tiers.md");
  for (const station of ["builder", "spec-writer", "evaluator", "approver"]) {
    const source = readFileSync(path.join(repoRoot, `plugins/factory/agents/${station}.md`), "utf8");
    const model = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1].match(/^model: (\S+)$/m)?.[1];
    assert.ok(model, `No model tier found for ${station}`);
    assert.ok(modelDecision.includes(`\`${station}: ${model}\``),
      `Update 003-model-tiers.md for ${station}: ${model}`);
  }
  readDecision("004-coordinator.md");
  readDecision("005-merge-and-ci.md");
});

test("the pull request review gate is documented and ships disabled", () => {
  const decision = readDecision("007-pull-request-review-gate.md");
  for (const term of ["`pullRequests`", "`pr-sync`", "Merge", "Close", "`kaizen:", "`review:"]) {
    assert.ok(decision.includes(term), `007 must describe ${term}`);
  }
  const template = JSON.parse(readFileSync(path.join(repoRoot, "plugins/factory/templates/config.json"), "utf8"));
  assert.ok(Object.hasOwn(template, "pullRequests"), "the template must list pullRequests");
  assert.equal(template.pullRequests, null, "the template ships the PR gate disabled");
});

test("the supervised canary opt-in is documented and ships disabled", () => {
  const decision = readDecision("006-supervised-canary.md");
  assert.ok(decision.includes("`supervisedCanary`"), "006 must name the supervisedCanary key");
  for (const configPath of configs) {
    const config = JSON.parse(readFileSync(path.join(repoRoot, configPath), "utf8"));
    if (configPath.startsWith("plugins/")) {
      assert.ok(Object.hasOwn(config, "supervisedCanary"), `${configPath} must list supervisedCanary`);
    }
    const canary = config.supervisedCanary ?? null;
    if (canary === null) continue;
    assert.equal(canary.stopAt, "approved", `${configPath}: supervisedCanary.stopAt`);
    assert.ok(decision.includes("`stopAt`") || decision.includes('"stopAt": "approved"'),
      `${configPath}: 006 must describe stopAt`);
  }
  assert.equal(JSON.parse(readFileSync(path.join(repoRoot, "plugins/factory/templates/config.json"), "utf8")).supervisedCanary, null,
    "the template must ship supervisedCanary: null");
});
