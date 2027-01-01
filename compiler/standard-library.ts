import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "./typescript.ts";

// TypeScript 7.1.1-rc, ES2023 full. The library test checks the entire set
// together under our strict options. Reuse that result only when the exact
// same declarations see the same global scope. Never skip project .d.ts files.
const checkedLibrary = "0bfd8d285f912dc07f99c93bc3a02e639e974bcdf5ce0ac7cb805026a84677da";

export function isolatedLibrary(api: ts.API, program: ts.Program) {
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
  for (let start = 0; start < project.length; start += 128) {
    const batch = project.slice(start, start + 128);
    const files = api.batch(...batch.map(path => program.getSourceFile.gen(path)));
    if (files.some(source => !source || !ts.isExternalModule(source) || source.isDeclarationFile ||
        source.statements.some(s => ts.isModuleDeclaration(s) || ts.isNamespaceExportDeclaration(s)))) return false;
    const metadata = api.batch(...batch.map(path => program.getSourceFileMetadata.gen(path)));
    if (metadata.some(info => info?.isDefaultLibrary !== false)) return false;
  }
  const hash = createHash("sha256");
  for (const file of library.sort()) {
    hash.update(path.basename(file)).update("\0").update(fs.readFileSync(file)).update("\0");
  }
  return hash.digest("hex") === checkedLibrary;
}
