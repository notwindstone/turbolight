// Layouts are predictions. Only the engine can verify a producer, receiver
// map and descriptor. The lookup keys are local to one checked program.
import { at, type FunctionIR, type ModuleIR, type Site, type VirtualObject } from "./ir.ts";

export type ShapeKey = { key: string; structural?: () => string | null };
type Access = Extract<Site, { kind: "load" | "store" }>;
export type LayoutParameter = { fn: FunctionIR; key: (index: number) => string | undefined };

export interface LayoutModule {
  ir: ModuleIR;
  contextualKeys: Map<number, string>;
  receivers: Map<Access, ShapeKey[] | null>;
}

export const maxFields = 252;
export const maxLayouts = 64;

export function literalFields({ virtualObjects: { shapes, values } }: ModuleIR, object: VirtualObject) {
  return at(shapes, object.shape).keys.map((name, i) => ({
    name, value: at(values, at(object.fields, i)),
  }));
}

export function encodeLayout(names: string[], reps: string) {
  return names.join(",") + (reps.includes("T") ? "|" + reps : "");
}

type Layout = { names: string[]; reps: string };
type Producers = Map<string, Map<string, Layout>>;

// Collect all producers before looking at any access, including across
// import cycles. Use the solved escape summaries, never traversal order.
function collect(modules: LayoutModule[], parameters: ReadonlyMap<string, LayoutParameter>) {
  const producers: Producers = new Map();
  const accesses = modules.map(({ ir, contextualKeys, receivers }) => {
    const taggedKeys = new Set<string>();
    for (const object of ir.virtualObjects.objects) {
      const fields = literalFields(ir, object);
      for (const { name, value } of fields) {
        if (value.type !== "number") taggedKeys.add(name);
      }
      if (!fields.length || fields.length > maxFields) continue;
      const names = fields.map(f => f.name);
      const reps = fields.map(f => f.value.type === "number" ? "D" : "T").join("");
      const structural = "struct:" + names.map((name, i) => name + ":" + reps[i]).sort().join(",");
      const keys = new Set([contextualKeys.get(object.id), structural]);
      // Containment alone doesn't require the private argument layout.
      let published = object.effects?.includes("unknown-call") ?? false;
      if (object.effects?.length) {
        for (const use of object.uses) {
          if (use.op !== "argument") continue;
          published = true;
          // An inferred literal can reach a declared reader, even when
          // another producer already supplied that declaration's layout.
          const target = parameters.get(use.target);
          if (target && at(target.fn.parameters, use.parameter).effects.includes("publish")) {
            keys.add(target.key(use.parameter));
          }
        }
      }
      const ordinary = encodeLayout(names, reps);
      const fallback = published ? "T".repeat(names.length) : undefined;
      for (const key of keys) {
        if (!key) continue;
        let layouts = producers.get(key);
        if (!layouts) producers.set(key, layouts = new Map());
        layouts.set(ordinary, { names, reps });
        if (fallback) layouts.set(encodeLayout(names, fallback), { names, reps: fallback });
      }
    }
    return { receivers, taggedKeys };
  });
  return { producers, accesses };
}

// Only choose a hint if every union arm has a producer. Above four maps
// the reducer requires one common field offset and representation.
export function selectLayout(producers: Producers, keys: ShapeKey[], field: string) {
  const layouts = new Set<string>();
  const fields = new Set<string>();
  let tagged = false;
  for (const { key, structural } of keys) {
    let candidates = producers.get(key);
    if (!candidates && structural) {
      const fallback = structural();
      if (fallback) candidates = producers.get(fallback);
    }
    if (!candidates?.size) return;
    for (const [layout, { names, reps }] of candidates) {
      if (layouts.has(layout)) continue;
      if (layouts.size === maxLayouts) return;
      layouts.add(layout);
      const index = names.indexOf(field);
      if (index < 0) return;
      if (reps[index] === "T") tagged = true;
      fields.add(index + ":" + reps[index]);
      if (layouts.size > 4 && fields.size !== 1) return;
    }
  }
  if (!layouts.size) return;
  return { shape: [...layouts].join(";"), prediction: tagged ? "Tagged" : "Double" } as const;
}

export function predictLayouts(modules: LayoutModule[], parameters: ReadonlyMap<string, LayoutParameter>) {
  const { producers, accesses } = collect(modules, parameters);
  for (const { receivers, taggedKeys } of accesses) {
    for (const [site, keys] of receivers) {
      if (!site.receiverShape && keys) {
        const hint = selectLayout(producers, keys, site.key);
        if (hint) {
          site.receiverShape = hint.shape;
          site.prediction ??= hint.prediction;
        }
      }
      if (site.key && !site.prediction && taggedKeys.has(site.key)) site.prediction = "Tagged";
    }
  }
}
