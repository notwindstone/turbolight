import fs from "node:fs";
import path from "node:path";
import type { TimingAccumulators } from "typescript/sync";

const fields = {
  "decoded-module": ["module"],
  "indexed-exports": ["module", "slots"],
  "bound-function": ["script", "id"],
  binding: ["root", "caller", "operand", "module", "slot", "start", "end", "predictions"],
  inline: ["root", "owner", "module", "id"],
  emission: ["id", "bindNs", "optimizeNs", "serializeNs"],
} as const;

type Kind = keyof typeof fields;
type EngineEvent = {
  [K in Kind]: { kind: K } & Record<(typeof fields)[K][number], number>
}[Kind];

export function parseEvents(text: string): EngineEvent[] {
  return text.trimEnd().split("\n").map((line, i) => {
    const event = JSON.parse(line);
    if (typeof event?.kind !== "string" || !Object.hasOwn(fields, event.kind) ||
        !fields[event.kind as Kind].every(key => Number.isSafeInteger(event[key]) &&
          (!key.endsWith("Ns") || event[key] >= 0))) {
      throw new Error(`Invalid compiler diagnostic at line ${i + 1}`);
    }
    return event as EngineEvent;
  });
}

type Phase = "frontend" | "program" | "check" | "emit" | "symbols" | "types" | "typeNames" |
  "sites" | "cacheProcess" | "nativeProcess" | "package";

// Timings are inclusive. Repeated queries and per-module phases accumulate
// in the same build. A disabled build never reads the clock.
export function measure<T>(report: Diagnostics | undefined, phase: Phase, run: () => T, items = 1): T {
  if (!report) return run();
  const start = performance.now();
  const result = run();
  const ms = performance.now() - start;
  const total = report.phases[phase] ??= { ms: 0, calls: 0, items: 0 };
  total.ms += ms;
  total.calls++;
  total.items += items;
  return result;
}

export class Diagnostics {
  readonly phases: Partial<Record<Phase, { ms: number; calls: number; items: number }>> = {};
  readonly start = performance.now();
  reusedUpdates = 0;
  readonly eventPath: string;
  typescript?: TimingAccumulators;

  constructor(dir: string) {
    this.eventPath = path.join(dir, "events.jsonl");
  }

  finish(modules: number, bodies: number) {
    const elapsedMs = performance.now() - this.start;
    if (!fs.existsSync(this.eventPath)) throw new Error("Compiler host did not emit requested diagnostics");
    const events = parseEvents(fs.readFileSync(this.eventPath, "utf8"));
    const totals = { bindMs: 0, optimizeMs: 0, serializeMs: 0, bodies: 0 };
    for (const event of events) {
      if (event.kind !== "emission") continue;
      totals.bodies++;
      totals.bindMs += event.bindNs / 1e6;
      totals.optimizeMs += event.optimizeNs / 1e6;
      totals.serializeMs += event.serializeNs / 1e6;
    }
    if (totals.bodies !== bodies) throw new Error("Incomplete compiler emission diagnostics");
    const report = { version: 1, modules, elapsedMs, phases: this.phases,
      typescript: this.typescript, reusedUpdates: this.reusedUpdates, native: totals, events };
    fs.writeFileSync(path.join(path.dirname(this.eventPath), "diagnostics.json"), JSON.stringify(report) + "\n");
    fs.unlinkSync(this.eventPath);
  }
}
