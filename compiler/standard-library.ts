import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "./typescript.ts";

// TypeScript 7.1.1-rc, ES2023 full. The library test checks the entire set
// together under our strict options. Reuse that result only when the exact
// same declarations see the same global scope. Never skip project .d.ts files.
const checkedLibrary = "0bfd8d285f912dc07f99c93bc3a02e639e974bcdf5ce0ac7cb805026a84677da";

// Only the ES2023 full wrapper and browser declarations are absent
// from the base project. ScriptHost extends Date, so it stays in both.
export const browserFiles = ["lib.es2023.full.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts",
  "lib.dom.asynciterable.d.ts", "lib.webworker.importscripts.d.ts"];

// The digest fixes the exact format. A test compares this set
// with the names of *all* declarations parsed by the pinned checker.
export function browserNames(text: string) {
  const declarations = /^(?:declare )?(?:var|const|function|namespace|interface|type) (\w+)/gm;
  return Array.from(text.matchAll(declarations), m => m[1]!);
}

function needsBrowser(source: ts.SourceFile, globals: Set<string>) {
  // This walk precedes diagnostics and includes type-only dependencies.
  // Keep deep expressions off the JS stack.
  const pending: ts.Node[] = [source];
  const enqueue = (child: ts.Node) => { pending.push(child); };
  while (pending.length) {
    const node = pending.pop()!;
    // import.meta has type ImportMeta. globalThis exposes the entire
    // ambient namespace, even through computed keys and mapped types.
    if (ts.isMetaProperty(node)) return true;
    if (ts.isIdentifier(node)) {
      if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) continue;
      if (globals.has(node.text)) return true;
    } else {
      node.forEachChild(enqueue);
    }
  }
  return false;
}

export function isolatedLibrary(api: ts.API, program: ts.Program, reduced = false) {
  const directory = fileURLToPath(ts.libraryDirectory);
  const library = [];
  const project = [];
  for (const file of program.getSourceFileNames()) {
    if (file.startsWith(directory) && /^lib\..*\.d\.ts$/.test(path.basename(file))) {
      library.push(file);
      continue;
    }
    // Scripts, JS, declaration files, namespaces and global augmentations
    // can change the meaning or validity of declarations in the library.
    if (!/\.m?ts$/.test(file) || file.endsWith(".d.ts") || file.endsWith(".d.mts")) return false;
    project.push(file);
  }
  const omitted = new Set(reduced ? browserFiles.map(file => path.join(directory, file)) : []);
  const globals = new Set(["globalThis"]);
  const hash = createHash("sha256");
  for (const file of [...library, ...omitted].sort()) {
    if (omitted.has(file) && !fs.existsSync(file)) return false;
    const content = fs.readFileSync(file);
    hash.update(path.basename(file)).update("\0").update(content).update("\0");
    if (omitted.has(file)) {
      for (const name of browserNames(content.toString())) globals.add(name);
    }
  }
  if (hash.digest("hex") !== checkedLibrary) return false;
  for (let start = 0; start < project.length; start += 128) {
    const batch = project.slice(start, start + 128);
    const files = api.batch(...batch.map(path => program.getSourceFile.gen(path)));
    for (const source of files) {
      if (!source || !ts.isExternalModule(source) || source.isDeclarationFile ||
          source.statements.some(s => ts.isModuleDeclaration(s) || ts.isNamespaceExportDeclaration(s))) return false;
      if (reduced && needsBrowser(source, globals)) return false;
    }
    const metadata = api.batch(...batch.map(path => program.getSourceFileMetadata.gen(path)));
    if (metadata.some(info => info?.isDefaultLibrary !== false)) return false;
  }
  return true;
}
