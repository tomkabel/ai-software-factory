import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FactoryRepo } from "./harness.ts";

const oldCli = process.argv[2];
assert.ok(oldCli, "pass the absolute path to the pre-fix factory CLI");
const executable = resolve(oldCli);
const repo = new FactoryRepo("true", executable);
const scratch = mkdtempSync(join(tmpdir(), "factory-3a-negative-"));

try {
  const state = join(repo.root, ".git/factory-coordinator");
  const transient = repo.cli(["operation-begin"], executable);
  assert.equal(transient.status, 0, transient.stderr);
  const recovered = repo.cli(["operation-recover"], executable);
  assert.equal(recovered.status, 0, recovered.stderr);
  console.log("transient reservation: begin=0, immediate recovery=0");

  const writer = join(state, "writer.lock");
  writeFileSync(writer, "");
  const emptyWriter = repo.cli(["operation-recover"], executable);
  assert.notEqual(emptyWriter.status, 0);
  assert.match(emptyWriter.stderr, /malformed/);
  console.log(`empty writer lock: recovery=${emptyWriter.status} (${emptyWriter.stderr.trim()})`);
  rmSync(writer);

  const recovery = join(state, "recovery.lock");
  writeFileSync(recovery, JSON.stringify({ pid: 999999999, start: "1", nonce: "dead-fixture" }));
  const staleRecovery = repo.cli(["operation-recover"], executable);
  assert.notEqual(staleRecovery.status, 0);
  assert.match(staleRecovery.stderr, /recover|lock|exist/i);
  console.log(`stale recovery lock: recovery=${staleRecovery.status} (${staleRecovery.stderr.trim()})`);
  rmSync(recovery);

  const clone = join(scratch, "clone");
  repo.git("clone", "--quiet", "--no-hardlinks", repo.root, clone);
  const firstState = join(repo.root, ".git/factory-coordinator");
  const cloneState = join(clone, ".git/factory-coordinator");
  assert.notEqual(firstState, cloneState);
  const secondRegistration = repo.cli(["coordinator-register"], executable, { cwd: clone });
  assert.equal(secondRegistration.status, 0, secondRegistration.stderr);
  const [first, second] = [repo.root, clone].map((cwd) => repo.cli(["operation-begin"], executable, { cwd }));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  console.log("independent clones: second registration=0, both reservations=0");
} finally {
  rmSync(scratch, { recursive: true, force: true });
  repo.dispose();
}
