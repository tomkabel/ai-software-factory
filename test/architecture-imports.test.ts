import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checker = path.join(repoRoot, ".github/scripts/check-import-graph.mjs");

function runFixture(files: Record<string, string>) {
  const root = mkdtempSync(path.join(os.tmpdir(), "import-graph-fixture-"));
  try {
    for (const [relativePath, contents] of Object.entries(files)) {
      const destination = path.join(root, relativePath);
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, contents, "utf8");
    }
    const result = spawnSync(process.execPath, [checker, "--root", root], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(result.error, undefined, result.error?.message);
    return result;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertViolation(files: Record<string, string>, diagnostic: RegExp) {
  const result = runFixture(files);
  assert.equal(result.status, 1, `expected an architecture failure\n${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, diagnostic);
}

test("import graph rejects a newly introduced import cycle", () => {
  assertViolation({
    "src/a.ts": 'import "../shared/c.ts";\n',
    "src/b.ts": 'import "./a.ts";\n',
    "shared/c.ts": 'import "../src/b.ts";\n',
  }, /FAIL: import cycle among: shared\/c\.ts, src\/a\.ts, src\/b\.ts/);
});

test("import graph rejects public code importing src", () => {
  assertViolation({
    "public/js/app.ts": 'import "../../src/server.ts";\n',
    "src/server.ts": "export const server = true;\n",
  }, /FAIL: public -> src: public\/js\/app\.ts -> src\/server\.ts/);
});

test("import graph rejects product runtime imports of factory code", () => {
  assertViolation({
    "src/server.ts": 'import {} from "../plugins/factory/runtime.ts";\n',
    "plugins/factory/runtime.ts": "export function run() {}\n",
  }, /FAIL: product -> factory runtime: src\/server\.ts -> plugins\/factory\/runtime\.ts/);
});

test("import graph rejects domain imports of adapters", () => {
  assertViolation({
    "plugins/factory/domain/policy.ts": 'import { git } from "../adapters/git.ts";\nexport { git };\n',
    "plugins/factory/adapters/git.ts": "export const git = {};\n",
  }, /FAIL: domain -> adapter: plugins\/factory\/domain\/policy\.ts -> plugins\/factory\/adapters\/git\.ts/);
});

test("import graph accepts a normal source fixture", () => {
  const result = runFixture({
    "src/server.ts": 'import type { FactoryConfig } from "../plugins/factory/runtime.ts";\nexport const server: FactoryConfig = { enabled: true };\n',
    "public/js/app.js": "export const app = true;\n",
    "plugins/factory/runtime.ts": "export interface FactoryConfig { enabled: boolean }\n",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Import architecture check passed\./);
});

test("import graph reports the known detail-to-list edge without failing", () => {
  const result = runFixture({
    "public/js/views/detail.js": 'import { renderList } from "./list.js";\nexport const render = renderList;\n',
    "public/js/views/list.js": "export const renderList = () => {};\n",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Known exception \(diagnostic only\): public\/js\/views\/detail\.js -> public\/js\/views\/list\.js/);
});
