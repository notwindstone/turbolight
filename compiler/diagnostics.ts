import fs from "node:fs";
import path from "node:path";
import type { TimingAccumulators } from "typescript/sync";
import schema from "./diagnostic-schema.json" with { type: "json" };

type Kind = keyof typeof schema.events;
type EngineEvent = {
  [K in Kind]: { kind: K } & Record<keyof (typeof schema.events)[K], number>
}[Kind];

export function parseEvents(text: string): EngineEvent[] {
  const fields = new Map(Object.entries(schema.events).map(([kind, spec]) => [kind, Object.entries(spec)]));
  return text.trimEnd().split("\n").map((line, i) => {
    const event = JSON.parse(line);
    const spec = fields.get(event?.kind);
    if (!spec || Object.keys(event).length !== spec.length + 1 ||
        !spec.every(([key, type]) => Number.isSafeInteger(event[key]) &&
          (type === "int" || (type === "uint" && event[key] >= 0)))) {
      throw new Error(`Invalid compiler diagnostic at line ${i + 1}`);
    }
    return event as EngineEvent;
  });
}

type Phase = keyof typeof schema.buildPhases | keyof typeof schema.frontendPhases;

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
    const report = { version: schema.version, modules, elapsedMs, phases: this.phases,
      typescript: this.typescript, reusedUpdates: this.reusedUpdates, native: totals, events };
    fs.writeFileSync(path.join(path.dirname(this.eventPath), "diagnostics.json"), JSON.stringify(report) + "\n");
    fs.unlinkSync(this.eventPath);
  }
}
