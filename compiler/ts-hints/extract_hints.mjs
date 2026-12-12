#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compileUnit } from "./frontend.mjs";

// Transitional lowering for the existing d8 reader. Never merge facts
// from distinct declarations with the same debug name.
export function legacyHints(ir, input) {
  if (ir.version !== 1) throw new Error("Unsupported frontend IR version");
  const lines = [
    "# Turbolight TypeScript-derived static hints (speculative; not proven types)",
    "# Source: " + path.resolve(input).replace(/[\r\n]/g, " "),
    "# Consumed by V8 today: BINOP, CMPOP, PROP_LOAD, PROP_STORE, PROP_DEFINE, OBJECT_LITERAL",
    "# Recorded for future layout specialization: SHAPE",
  ];
  for (const { name, fields } of ir.shapes) {
    const spec = fields.map(f => f.name + ":" + f.type).join(",");
    if (spec) lines.push("SHAPE " + name + " " + spec.replace(/[\r\n]/g, " "));
  }
  const counts = new Map();
  for (const { name } of ir.functions) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const { name, sites } of ir.functions) {
    if (counts.get(name) !== 1) continue;
    const ordinals = new Map();
    const ambiguous = new Set(sites.filter(s => s.key && !s.prediction).map(s => s.key));
    for (const site of sites) {
      const { kind, op, prediction, fields, key } = site;
      if (kind === "allocation") {
        if (fields.some(f => f.prediction !== "Double")) continue;
        const spec = fields.map(f => f.name + ":" + f.prediction).join(",");
        lines.push(["OBJECT_LITERAL", name, spec].join(" "));
        for (const f of fields) lines.push(["PROP_DEFINE", name, f.name, f.prediction].join(" "));
      } else if (kind === "binary" || kind === "compare") {
        const ordinal = ordinals.get(op) ?? 0;
        ordinals.set(op, ordinal + 1);
        if (prediction) {
          lines.push([kind === "binary" ? "BINOP" : "CMPOP", name, op, ordinal, prediction].join(" "));
        }
      } else if (prediction === "Double" && !ambiguous.has(key)) {
        if (kind === "load") lines.push(["PROP_LOAD", name, key, prediction].join(" "));
        if (kind === "store" && site.binding?.captured) {
          lines.push(["PROP_STORE", name, key, prediction].join(" "));
        }
      }
    }
  }
  return lines.join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length < 1 || args.length > 2) {
    console.error("Usage: extract_hints.mjs <input.ts> [output.hints]");
    process.exit(1);
  }
  const output = legacyHints(compileUnit(args[0]).ir, args[0]);
  if (args[1]) fs.writeFileSync(args[1], output);
  else process.stdout.write(output);
}
