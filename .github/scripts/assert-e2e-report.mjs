import { readFileSync } from "node:fs";
import { basename } from "node:path";

const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
const required = new Map([
  ["detail.spec.ts", 6], ["reader.spec.ts", 5], ["search.spec.ts", 5],
  ["shell.spec.ts", 6], ["states.spec.ts", 6], ["states.spec.ts › on a narrow screen", 2],
  ["status.spec.ts", 4], ["tags.spec.ts", 3],
]);
const passed = new Map();

function visit(suite, file, ancestors = []) {
  const groups = [file, ...ancestors];
  for (const spec of suite.specs || []) {
    if (spec.tests.length > 0 && spec.tests.every((test) => test.results.at(-1)?.status === "passed")) {
      for (const group of groups) passed.set(group, (passed.get(group) ?? 0) + 1);
    }
  }
  for (const child of suite.suites || []) {
    const parent = ancestors.at(-1) ?? file;
    visit(child, file, [...ancestors, `${parent} › ${child.title}`]);
  }
}

for (const suite of report.suites || []) visit(suite, basename(suite.file));
const missing = [...required].filter(([group, minimum]) => (passed.get(group) ?? 0) < minimum);
if (missing.length) {
  for (const [group, minimum] of missing) {
    console.error(`${group}: ${passed.get(group) ?? 0} passing e2e tests, expected at least ${minimum}`);
  }
  process.exit(1);
}
console.log(`Passing e2e tests reported for: ${[...required.keys()].join(", ")}`);
