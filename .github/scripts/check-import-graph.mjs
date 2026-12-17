#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "../..");
const SOURCE_ROOTS = ["src", "public", "shared", "plugins/factory"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
// The detail view currently reuses the list renderer; keep this coupling visible without making it a gate.
const KNOWN_DIAGNOSTIC_EDGE = ["public/js/views/detail.js", "public/js/views/list.js"];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function parseArgs(args) {
  let root = DEFAULT_ROOT;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--root" && args[i + 1]) {
      root = path.resolve(args[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${args[i]}`);
    }
  }
  return root;
}

function walkSources(root) {
  const files = [];
  const visit = (directory) => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(absolute);
    }
  };

  for (const relativeRoot of SOURCE_ROOTS) visit(path.join(root, relativeRoot));
  return files.sort((a, b) => compare(toPosix(path.relative(root, a)), toPosix(path.relative(root, b))));
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function compilerOptions(root) {
  const configPath = path.join(root, "tsconfig.json");
  if (!fs.existsSync(configPath)) {
    return {
      allowImportingTsExtensions: true,
      allowJs: true,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      noEmit: true,
      target: ts.ScriptTarget.ES2023,
    };
  }

  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, root, { allowJs: true, noEmit: true }, configPath);
  if (parsed.errors.length) {
    throw new Error(parsed.errors.map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n")).join("\n"));
  }
  return {
    ...parsed.options,
    allowImportingTsExtensions: true,
    allowJs: true,
    noEmit: true,
  };
}

function isRuntimeImport(node) {
  if (ts.isImportDeclaration(node)) return !node.importClause?.isTypeOnly;
  return !node.isTypeOnly;
}

function moduleReferences(sourceFile) {
  const references = [];
  const add = (specifier, runtime) => {
    if (specifier && ts.isStringLiteralLike(specifier)) {
      references.push({ specifier: specifier.text, runtime });
    }
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier, isRuntimeImport(node));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, !node.isTypeOnly);
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (ts.isLiteralTypeNode(argument)) add(argument.literal, false);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const first = node.arguments[0];
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) add(first, true);
      else if (ts.isIdentifier(node.expression) && node.expression.text === "require") add(first, true);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return references;
}

function sourceFileFor(file) {
  const extension = path.extname(file).toLowerCase();
  const scriptKind = extension === ".tsx" ? ts.ScriptKind.TSX
    : extension === ".jsx" ? ts.ScriptKind.JSX
      : extension === ".js" || extension === ".mjs" || extension === ".cjs" ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const text = fs.readFileSync(file, "utf8");
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind);
}

function resolvedEdges(root, files, options) {
  const sourcePaths = new Set(files.map((file) => path.resolve(file)));
  const edges = [];
  for (const importer of files) {
    const sourceFile = sourceFileFor(importer);
    for (const reference of moduleReferences(sourceFile)) {
      const resolution = ts.resolveModuleName(reference.specifier, importer, options, ts.sys).resolvedModule;
      if (!resolution) continue;
      const target = path.resolve(resolution.resolvedFileName);
      if (!sourcePaths.has(target)) continue;
      edges.push({
        from: toPosix(path.relative(root, importer)),
        runtime: reference.runtime,
        specifier: reference.specifier,
        to: toPosix(path.relative(root, target)),
      });
    }
  }
  return edges.sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to) || compare(a.specifier, b.specifier));
}

function stronglyConnectedComponents(files, edges) {
  const outgoing = new Map(files.map((file) => [file, []]));
  for (const edge of edges) outgoing.get(edge.from)?.push(edge.to);
  for (const targets of outgoing.values()) targets.sort(compare);

  let nextIndex = 0;
  const indices = new Map();
  const lowLinks = new Map();
  const stack = [];
  const onStack = new Set();
  const components = [];

  const connect = (node) => {
    indices.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const target of outgoing.get(node) ?? []) {
      if (!indices.has(target)) {
        connect(target);
        lowLinks.set(node, Math.min(lowLinks.get(node), lowLinks.get(target)));
      } else if (onStack.has(target)) {
        lowLinks.set(node, Math.min(lowLinks.get(node), indices.get(target)));
      }
    }

    if (lowLinks.get(node) !== indices.get(node)) return;
    const component = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    component.sort(compare);
    if (component.length > 1 || (outgoing.get(node) ?? []).includes(node)) components.push(component);
  };

  for (const file of files) if (!indices.has(file)) connect(file);
  return components.sort((a, b) => compare(a[0], b[0]));
}

function rootFor(file) {
  return SOURCE_ROOTS.find((group) => file.startsWith(`${group}/`));
}

function isDomainPath(file) {
  return file.split("/").some((part) => part === "domain" || part === "domains");
}

function isAdapterPath(file) {
  return file.split("/").some((part) => part === "adapter" || part === "adapters");
}

function metrics(files, edges) {
  const groups = SOURCE_ROOTS;
  const result = groups.map((group) => {
    const incoming = new Set();
    const outgoing = new Set();
    for (const edge of edges) {
      const fromGroup = rootFor(edge.from);
      const toGroup = rootFor(edge.to);
      if (fromGroup === group && toGroup !== group) outgoing.add(edge.to);
      if (toGroup === group && fromGroup !== group) incoming.add(edge.from);
    }
    const ca = incoming.size;
    const ce = outgoing.size;
    const instability = ca + ce === 0 ? "n/a" : (ce / (ca + ce)).toFixed(3);
    return `${group}: files=${files.filter((file) => rootFor(file) === group).length}, Ca=${ca}, Ce=${ce}, I=${instability}`;
  });
  return result;
}

function check(root) {
  const files = walkSources(root);
  if (files.length === 0) throw new Error(`No source files found under ${root}`);
  const relativeFiles = files.map((file) => toPosix(path.relative(root, file)));
  const edges = resolvedEdges(root, files, compilerOptions(root));
  const cycles = stronglyConnectedComponents(relativeFiles, edges);
  const violations = [];
  const knownException = [];

  for (const edge of edges) {
    if (edge.from.startsWith("public/") && edge.to.startsWith("src/")) {
      violations.push(`public -> src: ${edge.from} -> ${edge.to}`);
    }
    if (["src", "public", "shared"].includes(rootFor(edge.from)) &&
      edge.to.startsWith("plugins/factory/") && edge.runtime) {
      violations.push(`product -> factory runtime: ${edge.from} -> ${edge.to}`);
    }
    if (isDomainPath(edge.from) && isAdapterPath(edge.to)) {
      violations.push(`domain -> adapter: ${edge.from} -> ${edge.to}`);
    }
    if (edge.from === KNOWN_DIAGNOSTIC_EDGE[0] && edge.to === KNOWN_DIAGNOSTIC_EDGE[1]) {
      knownException.push(edge);
    }
  }

  for (const component of cycles) violations.push(`import cycle among: ${component.join(", ")}`);

  console.log(`Import graph: ${files.length} source files, ${edges.length} resolved import edges.`);
  console.log(`Cycles detected: ${cycles.length}${cycles.length ? " (gate failure)" : " (none)"}.`);
  console.log("Coupling metrics (diagnostic only; no thresholds):");
  for (const line of metrics(relativeFiles, edges)) console.log(`  ${line}`);
  for (const edge of knownException) {
    console.log(`Known exception (diagnostic only): ${edge.from} -> ${edge.to}`);
  }
  for (const violation of violations.sort(compare)) console.error(`FAIL: ${violation}`);

  if (violations.length) {
    console.error(`Import architecture check failed with ${violations.length} violation(s).`);
    return 1;
  }
  console.log("Import architecture check passed.");
  return 0;
}

try {
  process.exitCode = check(parseArgs(process.argv.slice(2)));
} catch (error) {
  console.error(`Import architecture check could not run: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
