import { at, type ModuleIR, type Unit } from "./ir.ts";

// Each isolate must parse and link the whole input. Amortize that cost
// across enough native bodies, and cap the number of copies even on big
// machines. The largest body can limit useful parallelism on its own.
export function partition(weights: number[], jobs: number, bodiesPerItem: number) {
  const limit = Math.min(jobs, Math.floor(weights.length * bodiesPerItem / 128));
  if (limit < 2) return "";
  let largest = 0;
  let total = 0;
  for (const [i, weight] of weights.entries()) {
    total += weight;
    if (weight > at(weights, largest)) largest = i;
  }
  const count = Math.min(limit, Math.ceil(total / at(weights, largest)));
  if (count < 2) return "";
  const load = Array<number>(count).fill(0);
  const assignment = Array<number>(weights.length);
  // Place the largest body first, then balance in linear time. Keep the
  // initializer and each entry at their original indices in the image.
  function place(i: number) {
    const slot = load.indexOf(Math.min(...load));
    load[slot] = at(load, slot) + at(weights, i);
    assignment[i] = slot;
  }
  place(largest);
  for (let i = 0; i < weights.length; i++) if (i !== largest) place(i);
  return assignment.join("");
}

function cost(ir: ModuleIR) {
  return 1 + ir.moduleSites.length + ir.moduleCalls.length;
}

export function entryAssignment(ir: ModuleIR, names: string[], jobs: number) {
  if (jobs < 2 || names.length < 255) return "";
  const costs = new Map(ir.functions.map(f => [f.id, 1 + f.sites.length + f.calls.length]));
  const byName = new Map(ir.exports.map(e => [e.name, costs.get(e.id)]));
  return partition([cost(ir), ...names.map(name => byName.get(name) ?? 1)], jobs, 1);
}

export function graphAssignment(units: Unit[], jobs: number) {
  if (jobs < 2 || units.length < 128) return "";
  const weights = units.map(({ ir }) => cost(ir) +
    ir.functions.reduce((sum, f) => sum + 1 + f.sites.length + f.calls.length, 0));
  return partition(weights, jobs, 2);
}

// Runs in tlcompile. Only the main isolate returns the linked namespace.
// Isolates see the same immutable inputs, use private binding sessions
// and write disjoint files. A worker must acknowledge a complete batch.
export const parallelDriver = `
  function emitParallel(assignment, input) {
    function emit(input, mask, worker) {
      try {
        let result;
        if (input.manifest) {
          const paths = JSON.parse(read(input.manifest));
          const sources = paths.map(([name, path]) => [name, read(path)]);
          result = Turbolight.compileGraph(sources, true, paths.map(([, path]) => path), mask);
        } else {
          result = Turbolight.cacheModule(read(input.source), input.output, false, input.names, mask);
        }
        if (worker) postMessage(true);
        else return result;
      } catch (error) {
        if (!worker) throw error;
        postMessage(String(error));
      }
    }
    const mask = id => Array.from(assignment, c => +c === id ? "1" : "0").join("");
    const workers = [];
    try {
      for (let i = 1; assignment.includes(String(i)); i++) {
        workers.push(new Worker(emit, {type: "function", arguments: [input, mask(i), true]}));
      }
      const result = emit(input, mask(0), false);
      for (const worker of workers) {
        const ok = worker.getMessage();
        if (ok !== true) throw Error("Native emission failed: " + ok);
      }
      return result;
    } finally {
      for (const worker of workers) worker.terminateAndWait();
    }
  }
`;
