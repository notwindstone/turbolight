import fs from "node:fs";
import { randomStream } from "./random.mjs";
import { collections } from "./collections.mjs";
import { invocation } from "../recovery.mjs";

// Singletons exercise every input on a fresh native entry. Longer batches
// explicitly state how many initial calls must leave that entry installed.
const independent = (inputs, nativeCount = 0) => inputs.map((input, i) => ({
  calls: [input], nativePrefix: i < nativeCount ? 1 : 0,
}));
const pairs = independent([
  "[0,-0]", "[-0,0]", "[-0,-0]", "[1,0]", "[-1,-0]", "[0.5,-2.25]",
  "[5e-324,-5e-324]", "[1e308,1e308]", "[2147483647,1]", "[-2147483648,-1]",
  "[4294967295,32]", "[9007199254740991,2]", '[1,"2"]', '["3",4]', "[null,1]",
  "[false,true]", "[[],1]", "[{},1]",
], 12);

// Compose bounded numeric expressions. Parameter order and grouping matter
// for floating-point arithmetic and for unexpected values with coercions.
function arithmetic(seed, depth) {
  const random = randomStream(seed, depth);
  function pick(items) {
    return items[Math.floor(random() * items.length)];
  }
  function expression(depth) {
    if (!depth) return pick(["x", "y", "x", "y", "0.5", "-1", "0"]);
    const op = pick(["+", "-", "*", "/", "%", ">>", ">>>", "^", "|", "&"]);
    return `(${expression(depth - 1)} ${op} ${expression(depth - 1)})`;
  }
  return {
    name: `arithmetic-${depth}`,
    source: `export function run(x: number, y: number) {
      return observe(${Array.from({ length: 6 }, () => expression(depth)).join(", ")});
    }`,
    batches: pairs,
  };
}

function numericView(type) {
  return {
    name: `numeric-view-${type}`,
    marker: "typed-loop step=1 bounds=3",
    source: `const input = new Float64Array([
      -1.75, -0, 0.5, 1.5, 2.5, 254.5, 255.5, 65535.75,
      2147483648, 4294967295, 4294967297, 16777217, 1e-45, 1e40, NaN, Infinity
    ]);
    const stored = new ${type}Array(16);
    const widened = new Float64Array(16);
    export function run(limit: number, scale: number) {
      for (let index = 0; index < limit; ++index) {
        stored[index] = input[index] * scale;
        widened[index] = stored[index] * 0.5;
      }
      return observe(${Array.from({ length: 16 }, (_, index) => `widened[${index}]`).join(", ")});
    }`,
    batches: [
      { calls: ["[16,1]", "[16,-1]", "[16,0]", "[7.5,0.25]", "[0,-0]"], nativePrefix: 5 },
      ...independent(["[17,1]", '[16,"2"]', '["3",1]']),
    ],
  };
}

// Keep the recursive group independent of observation and prevent the
// wrapper from inlining it.
const tree = fs.readFileSync(new URL("../../benchmarks/trees/fixture.ts", import.meta.url), "utf8");

const numericEdges = ["-0", "0", "Infinity", "-Infinity", "NaN", "2n", "Symbol()", '"4"', "undefined"];
const edgePairs = numericEdges.flatMap((_, i) => numericEdges.map((_, j) => JSON.stringify([i, j])));

const recurMiss = { name: "recur", ...invocation(1) };
const importedMiss = { name: "run", ...invocation(0) };
const quantityMiss = { name: "units", ...invocation(0) };

const fixtures = [
  {
    // The compiler knows the iterator prototype by an internal name. The
    // ambient declaration vanishes on emit and must not create a binding.
    name: "iterator-prototype-lookup",
    source: `declare const ArrayIteratorPrototype: object;
      export function run(x: number) {
        let lookup: string;
        try {
          lookup = ArrayIteratorPrototype === undefined ? "undefined" : "value";
        } catch (err) {
          lookup = err instanceof ReferenceError ? "ReferenceError" : "other";
        }
        const iter = [x].values();
        const first = iter.next();
        {
          const ArrayIteratorPrototype = x + 1;
          return observe(lookup, Object.hasOwn(globalThis, "ArrayIteratorPrototype"),
            ArrayIteratorPrototype, first.value, first.done, iter.next().done);
        }
      }`,
    batches: [{ calls: ["[3]", "[-1]"], nativePrefix: 2, execution: "native" }],
  },
  {
    // Identical function names in different scripts. Either or both can
    // deoptimize in a call, including after the entry resumes in Ignition.
    name: "invocation-linked-names", flags: ["--no-inline"],
    files: { "helper.ts": "export function run(x: number) { return x * 2; }" },
    source: `import { run as times } from "./helper";
      export function run(x: number, y: number) {
        return observe(x * 2, times(y));
      }`,
    batches: [
      { calls: ["[1,2]", '[1,"3"]', '["4",2]', '["5","6"]', "[3,4]"], nativePrefix: 5,
        execution: ["native", "native", invocation(0), invocation(0), "native"],
        helpers: [[], [importedMiss], [], [importedMiss], []] },
      { calls: ['[2,"3"]', "[3,4]"], nativePrefix: 2, execution: "native",
        helpers: [[importedMiss], []] },
    ],
  },
  // A failed order counts as an attempt, but only a successful reservation
  // can change the stock observed through a second import of the same item.
  ...[true, false].map(inline => ({
    name: inline ? "inventory-ledger" : "inventory-ledger-no-inline",
    ...(inline ? { marker: "inline-root=0 caller=run " } : { flags: ["--no-inline"] }),
    files: {
      "catalog.ts": `export const item = { stock: 48, packSize: 4 };
        export let attempts = 0;
        export function units(packs: number) {
          ++attempts;
          return packs * item.packSize;
        }`,
      "orders.ts": `import { item, units } from "./catalog";
        export function reserve(packs: number) {
          const quantity = units(packs);
          if (quantity > item.stock) throw "insufficient";
          item.stock -= quantity;
          return item;
        }`,
    },
    source: `import { item, attempts } from "./catalog";
      import { reserve } from "./orders";
      let conversions = 0;
      export function run(packs: number, invalid: boolean) {
        const request = invalid ? { valueOf() {
          ++conversions;
          throw "invalid";
        }} as unknown as number : packs;
        try {
          const reserved = reserve(request);
          return observe("ok", reserved === item, item.stock, attempts, conversions);
        } catch (reason) {
          return observe("reject", reason, item.stock, attempts, conversions);
        }
      }`,
    batches: [{
      calls: ["[1,false]", "[2,false]", '["3",false]', "[1,true]", "[7,false]", "[6,false]"],
      // Exercise reconstruction through both inlined calls, followed by a
      // separate reserve exit on the throwing conversion under Ignition.
      ...(inline ? {
        nativePrefix: 2, attached: [true, true, false, false, false, false],
        execution: ["native", "native", { recovery: "v8" }, "ignition", "ignition", "ignition"],
        helpers: [[], [], [], [{ name: "reserve", recovery: "v8" }], [], []],
      } : {
        // With separate bodies, both misses hit the numeric guard in units.
        nativePrefix: 6, execution: "native",
        helpers: [[], [], [quantityMiss], [quantityMiss], [], []],
      }),
    }],
  })),
  {
    name: "invocation-numeric-inputs",
    source: `let calls = 0;
      export function run(x: number, y: number) {
        const before = ++calls;
        const result = x * y;
        return observe(before, result, x === y);
      }`,
    batches: [{ calls: ["[2,3]", '[1,"-0"]', '["4",3]', '[[],"2"]', "[{},2]",
                        "[null,false]", "[]", "[-0,1]", '["x",0]', "[4,2]"],
                nativePrefix: 10,
                execution: ["native", invocation(1), invocation(0), invocation(0), invocation(0),
                            "native", "native", "native", invocation(0), "native"] }],
  },
  {
    name: "invocation-loop",
    source: `let effects = 0;
      export function run(n: number, x: number) {
        let sum = 0;
        for (let i = 0; i < n; ++i) {
          ++effects;
          sum += x * i;
        }
        return observe(sum, effects);
      }`,
    batches: [{ calls: ["[3,1]", '[0,"unused"]', '[2,"3"]', '["4",2]', "[3,2]",
                        "[1,{}]", "[0,2]", "[3,-1]"], nativePrefix: 8,
                execution: ["native", "native", invocation(1), invocation(0), "native",
                            invocation(1), "native", "native"] }],
  },
  {
    name: "invocation-expansion-limit",
    source: `export function run(x: number, y: number) {
        return observe(x + 1, x + 2, x + 3, x + 4, y + 5);
      }`,
    marker: "local-fallback=NumberAdd",
    batches: [{ calls: ["[1,2]", '["x","y"]', '[2,"3"]', "[3,4]", "[2,{}]", "[0,1]"],
                nativePrefix: 6,
                execution: ["native", invocation(1), invocation(1), "native", invocation(1), "native"] }],
  },
  {
    name: "invocation-recursive-call", flags: ["--no-inline"],
    source: `let effects = 0;
      export function recur(n: number, x: number): number {
        ++effects;
        if (n > 0) return 1 + recur(n - 1, x);
        return x * 2;
      }
      export function run(n: number, x: number) {
        return observe(recur(n, x), effects);
      }`,
    batches: [{ calls: ["[4,1]", '[3,"-4"]', "[1,5]", '[2,"abc"]', "[3,4]"], nativePrefix: 5,
                execution: "native", helpers: [[], [recurMiss], [], [recurMiss], []] }],
  },
  {
    name: "local-addition", marker: "local-fallback=NumberAdd",
    source: `export function run(x: unknown, y: unknown) {
        return observe((x as number) + (y as number), (x as number) + 1,
                       (x as string) === (y as string), (x as string) === "4");
      }`,
    batches: [{ calls: ["[1,2]", '["4",1]', "[2,2]", "[false,false]", "[null,null]",
                        '["4","4"]', "[{},[]]", "[-0,-0]", "[1e308,1e308]"], nativePrefix: 9, execution: "native" }],
  },
  {
    name: "local-strict-equality", marker: "local-fallback=NumberEqual",
    source: `export function run(kind: string) {
        const values: Record<string, unknown> = {
          nan: NaN, zero: -0, bigint: 0n, symbol: Symbol(),
          boxedNumber: new Number(0), boxedString: new String("0"), object: {
            valueOf() { throw "unexpected coercion"; }
          }
        };
        const x = values[kind] as number;
        const y = values[kind] as number;
        return observe(x === x, x !== y, 0 === x, (x as unknown as string) === "0");
      }`,
    batches: [{ calls: ['["nan"]', '["zero"]', '["bigint"]', '["symbol"]', '["object"]',
                        '["boxedNumber"]', '["boxedString"]', '["missing"]', '["zero"]'],
                nativePrefix: 9, execution: "native" }],
  },
  {
    name: "local-addition-joins", marker: "local-fallback=NumberAdd",
    source: `export function run(skip: boolean, x: number, prefix: string) {
        let log = "";
        const operand = { valueOf() { log += "v"; return x; } } as unknown as number;
        const result = skip ? 0 : x + 1;
        operand + 1;
        return observe(result, log, prefix.concat("b") === "ab");
      }`,
    batches: [{ calls: ['[false,1,"a"]', '[false,"4","c"]', '[true,"4","a"]', '[false,2,"a"]'],
                nativePrefix: 4, execution: "native" }],
  },
  {
    name: "local-addition-exceptions", marker: "local-fallback=NumberAdd",
    source: `export function run(which: string) {
        const x: unknown = which === "symbol" ? Symbol() : which === "bigint" ? 1n :
          which === "object" ? { valueOf() { return "2"; } } : 3;
        try { return observe((x as number) + 1); }
        catch (e) { return observe((e as Error).name); }
      }`,
    batches: [{ calls: ['["number"]', '["symbol"]', '["bigint"]', '["object"]', '["number"]'],
                nativePrefix: 5, execution: "native" }],
  },
  // Feed the same operands to guarded private code and a callback lowered
  // into the caller. Include a NaN comparison and an unordered recursion exit.
  {
    name: "shared-scalar-definitions", flags: ["--no-inline"], marker: "unboxed-call=choose ",
    source: `export function choose(x: number, y: number) {
        const d = x / y;
        return d >= 1 ? -(d ** 2) : x - y;
      }
      export function square(n: number, value: number): number {
        if (n >= 1) return square(0, -(value ** 2));
        return +value;
      }
      export function run(x: number, y: number) {
        const values = [x, y];
        const filtered = values.filter(v => v / v <= 1)
          .map(v => -(v ** 2)).reduce((a, b) => a - b, 0);
        return observe(choose(x, y), square(x / y, x), filtered);
      }`,
    batches: pairs,
  },
  {
    name: "shared-scalar-recovery", flags: ["--no-inline"],
    marker: "field-demand=10 parameters=1 results=1",
    source: `export function pack(x: number, y: number) {
        return {live: x, omitted: x === y ? 1 / y : -(y ** 2)};
      }
      export function read(p: ReturnType<typeof pack>) { return p.live; }
      export function run(x: number, y: number, replace: boolean) {
        if (replace) {
          // @ts-expect-error Replace the live binding after demand analysis.
          read = (p: ReturnType<typeof pack>) => p.omitted;
        }
        const p = pack(x, y);
        return observe(read(p));
      }`,
    batches: [
      { calls: ["[2,3,false]", "[0,-0,true]", "[1,2,false]"], nativePrefix: 1 },
      ...independent(["[1,2,true]", "[1,1,true]", '[0,"0",true]', "[1,-0,true]"]),
    ],
  },
  ...["x + 1", "x + 1 as number", "x + 1 satisfies number", "<number>x + 1"].map((expr, i) => ({
    name: `erased-private-call-${i}`, flags: ["--no-inline"], marker: "unboxed-call=inc ",
    source: `export function inc(x: number) { return ${expr}; }
      export function run(x: number) { return observe(inc(x)); }`,
    batches: [{ calls: ["[1]", '["4"]', "[2]"], nativePrefix: 3, execution: "native" }],
  })),
  {
    name: "private-target-alias", flags: ["--no-inline"], marker: "unboxed-call=inc ",
    source: `export function inc(x: number) { return x + 1; }
      export function run(x: number) {
        const f = inc;
        return observe(f(x));
      }`,
    batches: [{ calls: ["[1]", '["4"]', "[2]"], nativePrefix: 3, execution: "native" }],
  },
  ...["--no-inline", "--unboxed-calls"].map((flag, i) => ({
    name: `private-call-misses-${i}`, flags: [flag], marker: "region-fallback=call function=run ",
    source: `let calls = 0;
      export function add(a: number, b: number) { return a + b; }
      export function run(kind: string) {
        let log = "";
        const obj = { valueOf() {
          log += "v";
          if (kind === "throw") throw new Error();
          return log;
        } };
        const values: Record<string, any> = {
          bigint: 2n, symbol: Symbol(), number: 2, string: "4", alias: obj, throw: obj
        };
        const x = values[kind];
        try {
          const value = add((++calls, log += "a", x), (log += "b", x));
          return observe(value, calls, log);
        } catch (e) { return observe((e as Error).name, calls, log); }
      }`,
    batches: [{ calls: ['["number"]', '["string"]', '["alias"]', '["throw"]', '["symbol"]',
                        '["bigint"]', '["number"]'], nativePrefix: 7, execution: "native" }],
  })),
  {
    name: "private-arithmetic", flags: ["--no-inline"], marker: "region-fallback=call function=run ",
    source: `export function pass(x: number) { return x; }
      export function run(kind: string) {
        let log = "";
        const values: Record<string, any> = {
          number: 2.5, negative: -0, string: "4", bigint: 1n, symbol: Symbol(),
          object: { valueOf() { log += "v"; return "3"; } }
        };
        const x: number = values[kind];
        try {
          const value = (pass(x) - 1) / pass(x);
          return observe(value, log);
        } catch (e) { return observe((e as Error).name, log); }
      }`,
    batches: [{ calls: ['["number"]', '["string"]', '["object"]', '["bigint"]', '["symbol"]',
                        '["negative"]', '["number"]'], nativePrefix: 7, execution: "native" }],
  },
  {
    name: "private-call-chain", flags: ["--unboxed-calls"], marker: "region-fallback=call function=run ",
    source: `export function add(x: number, y: number) { return x + y; }
      const original = add;
      export function run(early: boolean, late: boolean, fail: boolean) {
        let log = "";
        const arg = { valueOf() {
          log += "v";
          if (fail) throw "stop";
          // @ts-expect-error Later loads must see the replacement.
          add = (a: number, b: number) => { log += "r"; return a - b; };
          return 5;
        } } as unknown as number;
        const x = early ? arg : 1;
        const y = late ? arg : 2;
        try {
          const first = add(x, 1);
          const second = add(first, y);
          return observe(add(second, first), first, second, log);
        } catch (e) { return observe(e, log); }
        finally {
          // @ts-expect-error Restore the original live binding.
          add = original;
        }
      }`,
    batches: [{ calls: ["[false,false,false]", "[true,false,false]", "[false,true,false]",
                        "[true,false,true]", "[false,true,true]", "[false,false,false]"],
                nativePrefix: 6, execution: "native" }],
  },
  ...["--no-inline", "--unboxed-calls"].map((flag, i) => ({
    name: `private-numeric-edges-${i}`, flags: [flag], marker: "region-fallback=call function=run ",
    source: `const values: any[] = [${numericEdges}];
      export function pass(x: number) { return x; }
      export function run(i: number, j: number) {
        const x: number = values[i], y: number = values[j];
        try { return observe(pass(x) + pass(y)); }
        catch (e) { return observe((e as Error).name); }
      }`,
    batches: [{ calls: edgePairs, nativePrefix: edgePairs.length, execution: "native" }],
  })),
  {
    name: "private-context-read", flags: ["--no-inline"], marker: "region-fallback=call function=run ",
    source: `export function add(x: number, y: number) { return x + y; }
      export function run(miss: boolean) {
        let captured = 1;
        const obj = { valueOf() { captured = 7; return 3; } };
        const x = miss ? obj as unknown as number : 3;
        const first = add(x, 1);
        // Loading observe would end the region at its temporal dead zone check.
        const second = add(first, captured);
        return observe(second, captured);
      }`,
    batches: [{ calls: ["[false]", "[true]", "[true]", "[false]"], nativePrefix: 4, execution: "native" }],
  },
  {
    name: "private-captured-after-coercion", flags: ["--no-inline"], marker: "unboxed-call=leaf ",
    source: `export function inc(x: number) { return x + 1; }
      export function leaf(x: number) { return x * 2; }
      const original = leaf;
      let calls = 0;
      function restore(x: number) {
        ++calls;
        // @ts-expect-error Restore the export after capturing the call target.
        leaf = original;
        return x;
      }
      export function run(mode: string) {
        const obj = { valueOf() {
          // @ts-expect-error Change the export before the second load.
          leaf = mode === "null" ? null : (x: number) => x - 1;
          return 2;
        } };
        const x = mode === "hit" ? 2 : obj as unknown as number;
        try {
          const first = inc(x);
          const second = leaf(restore(first));
          return observe(second, calls);
        } catch (e) { return observe((e as Error).name, calls); }
      }`,
    batches: [{ calls: ['["hit"]', '["replace"]', '["null"]', '["hit"]'], nativePrefix: 4, execution: "native" }],
  },
  {
    name: "private-changed-target", flags: ["--no-inline"], marker: "region-fallback=call function=run ",
    source: `let calls = 0;
      export function leaf(a: number, b: number) { return a + b; }
      const original = leaf;
      export function run(x: number, change: boolean) {
        const alias = leaf;
        // @ts-expect-error Use a non-callable target for the next invocation.
        leaf = change ? null : original;
        try { return observe(alias((++calls, x), x), calls); }
        catch (e) { return observe((e as Error).name, calls); }
      }`,
    batches: [{ calls: ["[1,false]", '["4",true]', "[3,false]", "[4,false]"], nativePrefix: 4, execution: "native" }],
  },
  {
    name: "closed-entry-misses", marker: "region-fallback=entry function=run ",
    source: `export function run(n: number, x: number): number {
        if (n <= 0) return x;
        return run(n - 1, x + 1);
      }`,
    batches: [{ calls: ["[1,2]", '[2,"4"]', '["1",3]', "[2,true]", "[1,null]", "[1,[]]",
                        "[2,4]"], nativePrefix: 7, execution: "native" }],
  },
  {
    name: "private-recover-omitted-field", flags: ["--no-inline"],
    marker: "field-demand=10 parameters=1 results=1",
    source: `let calls = 0;
      export function pack(x: number) {
        const twice = x * 2;
        return {"x": x, "extra": twice < 0 ? twice / 2 : twice * twice};
      }
      export function read(p: ReturnType<typeof pack>) { return p.x + 1; }
      export function run(x: number, replace: boolean) {
        if (replace) {
          // @ts-expect-error Reassign the live binding in JavaScript.
          read = (p: ReturnType<typeof pack>) => p.extra;
        }
        const p = pack(x);
        ++calls;
        return observe(read(p), calls);
      }`,
    batches: [{ calls: ["[1,false]", "[-3,true]", "[4,false]"], nativePrefix: 1,
                execution: ["native", { recovery: "v8" }, "ignition"] },
              { calls: ["[2,true]", "[-0,false]"], nativePrefix: 0,
                execution: [{ recovery: "v8" }, "ignition"] }],
  },
  {
    name: "linked-private-field-versions", flags: ["--no-inline"],
    marker: "writebacks=2 function=update",
    files: {
      "lib.ts": `export function make(x: number) {
          const point = { x: x as number, y: (x * 2) satisfies number };
          return point;
        }
        export function update(p: ReturnType<typeof make>) {
          const alias = p!;
          const before = alias.x;
          p.x += alias.y;
          alias.y = before - p.x;
          return before;
        }`,
    },
    source: `import { make, update } from "./lib";
      export function run(x: number) {
        const p = make(x);
        const old = update(p);
        return observe(old, p.x, p.y);
      }`,
    batches: [{ calls: ["[2]", "[-0]", "[1.5]", '["7"]', "[1]"], nativePrefix: 3 }],
  },
  {
    name: "discarded-property-effects", flags: ["--no-inline"],
    source: `let log = "";
      export function update(p: {x:number, unused:number}) {
        p.x++;
        const hidden = p.unused;
        p.x += 2;
      }
      export function run(x: number) {
        const p = {x, unused: 0};
        Object.defineProperty(p, "unused", {get() { log += p.x; throw "stop"; }});
        try { update(p); } catch (e) { return observe(log, e, p.x); }
        return observe("missed getter");
      }`,
    batches: [{ calls: ["[1]", "[2]"], nativePrefix: 0 }],
  },
  {
    name: "publication-live-join", flags: ["--no-inline"],
    source: `let saved: {x:number} | undefined;
      export function publish(p: {x:number}) { saved = p; p.x++; }
      export function run(x: number, choose: boolean) {
        const p = {x};
        const alias = choose ? p : {x: 0};
        if (x > 0) publish(p);
        return observe(alias === saved, p === saved, p.x, alias.x);
      }`,
    batches: [{ calls: ["[2,true]", "[3,false]", "[0,true]"], nativePrefix: 0 }],
  },
  ...[[], ["--unboxed-calls"]].map((flags, index) => ({
    name: `linked-published-mutation-${index}`, flags,
    marker: index ? "writebacks=1 function=bump" : undefined,
    files: {
      "lib.ts": `export type Point = { x:number, y:number };
        let saved: Point;
        export function bump(p: Point) { p.x++; }
        export function publish(p: Point) { saved = p; }
        export function read() { return saved.x; }`,
    },
    source: `import { bump, publish, read } from "./lib";
      export function run(x: number) {
        const p = { x, y: x };
        bump(p);
        publish(p);
        return observe(read());
      }`,
    batches: [{ calls: ["[1]", "[3]", "[4]"], nativePrefix: 3 }],
  })),
  ...["", "export function unused(x: number): Point { return {x, y:x}; }"].map((extra, index) => ({
    name: `linked-published-layout-${index}`, marker: "materialize-before-call=",
    files: {
      "lib.ts": `export type Point = { x:number, y:number };
        let saved: Point;
        export function publish(p: Point) { saved = p; }
        export function read() { return saved.x; }`,
    },
    source: `import { publish, read, type Point } from "./lib";
      ${extra}
      export function run(x: number, send: boolean) {
        const p = { x, y: x };
        if (send) publish(p);
        return observe(read());
      }`,
    batches: [{ calls: ["[1,true]", "[3,false]", "[4,true]"], nativePrefix: 3 }],
  })),
  {
    name: "esm-private-sibling",
    files: {
      "lib.ts": `function g(x: number) { return x + 1; }
        export function f(x: number) { return g(x); }`,
    },
    source: `import { f } from "./lib";
      export function run(x: number) { return observe(f(x)); }`,
    batches: [{ calls: ["[1]", "[2]", '["x"]', "[3]"], nativePrefix: 2 }],
  },
  ...["literal", "loop", "result", "local"].map(kind => {
    const helpers = `export function make(x: number) { return { x: x + 1, y: x * 2 }; }
      export function second(p: { x: number }) { p.x += 4; return String(p.x); }`;
    const body = `
      const p = ${kind === "result" ? "make(n)" : "{ x: n }"};
      const alias = p;
      if (n) cb(alias, ++effects);
      if (n) second(p);
      output += observe(p === saved, alias === saved, p.x, saved.x, effects);`;
    return {
      name: `esm-polymorphic-publication-${kind}`,
      flags: kind === "result" || kind === "local" ? ["--no-inline"] : [],
      marker: "materialize-before-call=",
      files: kind === "local" ? {} : { "lib.ts": helpers },
      source: `${kind === "local" ? helpers : 'import { make, second } from "./lib";'}
        type P = { x: number };
        let saved: P, effects = 0;
        export function a(p: P) { saved = p; }
        export function b(p: P) { saved = p; }
        function other(p: P, count: number) { saved = p; p.x += count; }
        export function use(cb: (p: P, count: number) => void, n: number) {
          let output = "";
          ${kind === "loop" ? `for (let i = 0; i < 2; ++i) { ${body} }` : body}
          return output;
        }
        // Predict two targets and keep use separate from the entry. The
        // third target must resume the call after evaluating its arguments.
        export function predict() { ${kind === "local" ? "use(b, 2); use(a, 1);" : "use(a, 1); use(b, 2);"} }
        ${kind === "local" ? "" : "const call = use;"}
        export function run(n: number) {
          return ${kind === "local" ? "use" : "call"}(n === 1 ? a : n === 2 ? b : other, n);
        }`,
      batches: [{ calls: ["[1]", "[2]", "[1]", "[3]", "[2]"], nativePrefix: 3 }],
    };
  }),
  {
    name: "esm-declared-publication",
    marker: "materialize-before-call=",
    files: {
      "lib.ts": `export type Point = { x: number, y: number };
        let saved: Point | undefined;
        export function publish(p: Point) { saved = p; p.x += 1; }
        export function read() { return saved ? saved.x : 0; }`,
    },
    source: `import { publish, read, type Point } from "./lib";
      export function run(x: number, send: boolean) {
        const p: Point = { x, y: x };
        if (send) publish(p);
        return observe(p.x, read());
      }`,
    batches: [{ calls: ["[1,true]", "[3,false]", "[4,true]", '["x",true]'], nativePrefix: 3 }],
  },
  {
    name: "esm-private-mutation", flags: ["--no-inline"],
    files: {
      "lib.ts": `export function make(x: number, y: number) { return { position: { x, y } }; }
        export function advance(p: ReturnType<typeof make>) {
          const pos = p.position;
          pos.x *= 2;
          pos.x += pos.y;
          return p;
        }`,
    },
    source: `import { make, advance } from "./lib";
      export function run(x: number, y: number) {
        const p = make(x,y);
        const alias = p.position;
        const result = advance(p);
        return observe(result === p, result.position === alias, alias.x, alias.y);
      }`,
    batches: [{ calls: ["[1,2]", "[-3,0.5]", '[1,"x"]', "[3,4]"], nativePrefix: 2 }],
  },
  ...[[], ["--no-inline"], ["--no-inline", "--no-unboxed-calls"]].map((flags, index) => ({
    name: `esm-number-fields-${index}`, flags,
    files: {
      "lib.ts": `export function sum(p: {a:number,b:number,c:number,d:number,e:number}) {
        return p.a + p.b * p.c + p.d - p.e;
      }`,
    },
    source: `import { sum } from "./lib";
      export function run(x: number, y: number) {
        return observe(sum({a:x,b:y,c:x,d:y,e:x}));
      }`,
    batches: [{ calls: ["[-4,2]", "[3.5,-1.25]", '[1,"x"]', "[0,2]"], nativePrefix: 2 }],
  })),
  {
    name: "esm-throwing-swap",
    files: {
      "lib.ts": `export function add(x: number) { return x + 1; }
        export let calls = 0;
        export function replace(x: number) {
          ++calls;
          // @ts-ignore Assign a live JS binding.
          add = (value: number) => value * 10;
          if (x < 0) throw x;
          return x;
        }`,
    },
    source: `import { add, replace, calls } from "./lib";
      export function run(x: number) {
        try { return observe(add(replace(x)), calls); }
        catch (e) { return observe(e, calls); }
      }`,
    batches: [{ calls: ["[2]", "[-1]", "[4]"], nativePrefix: 1 },
              { calls: ["[-2]", "[5]"], nativePrefix: 0 }],
  },
  {
    name: "esm-shape",
    files: {
      "types.ts": 'throw Error("erased"); export interface Point { x: number; y: number }',
      "read.ts": `import type { Point } from "./types";
        let reads = 0;
        export function read(p: Point) { ++reads; return p.x + p.y; }
        export function count() { return reads; }`,
    },
    source: `import type { Point } from "./types";
      import { read, count } from "./read";
      export function run(n: number, override: Point | null) {
        const point: Point = { y: n, x: n + 1 };
        return observe(read(override ?? point), count());
      }`,
    batches: [{ calls: ["[2,null]", "[3,null]", '[1,{"x":"x","y":4}]', "[0,null]"], nativePrefix: 2 }],
  },
  ...["direct", "barrel"].map(layout => ({
    name: `esm-chain-${layout}`,
    files: {
      "scalar.ts": `let calls = 0;
        export function square(x: number) { ++calls; return x * x; }
        export function count() { return calls; }`,
      "barrel.ts": 'export { square } from "./scalar";',
      "geometry.ts": `import { square } from "./${layout === "direct" ? "scalar" : "barrel"}";
        export function lengthSquared(x: number, y: number) { return square(x) + square(y); }`,
    },
    source: `import { lengthSquared } from "./geometry";
      import { count } from "./scalar";
      export function run(x: number, y: number) {
        return observe(lengthSquared(x, y), count());
      }`,
    batches: [{ calls: ["[3,4]", "[2,-1]", '[1,"6"]', "[0,5]"], nativePrefix: 2 }],
  })),
  {
    name: "esm-diamond",
    files: {
      "types.ts": 'throw Error("type-only dependency ran"); export type Count = number;',
      "state.ts": `export let count = 0;
        export let log = "S";
        export default function bump(n: number) { count += n; }
        export function record(s: string) { log += s; }`,
      "left.ts": 'import { record } from "./state"; record("L"); export * from "./state";',
      "right.js": 'import { record } from "./state.js"; record("R"); export {default as bump} from "./state.js";',
      "lib/index.ts": 'export * from "../left"; export * from "../right.js";',
      "side.ts": 'import {record} from "./state.ts"; record("!");',
    },
    source: `import type { Count } from "./types";
      import * as ns from "./lib";
      import { bump, count } from "./lib/index.js";
      import inc from "./state";
      import "./side";
      export function run(n: Count) {
        const before = count;
        bump(n);
        return observe(ns.log, before, ns.count, count, inc === bump, Object.keys(ns).join());
      }`,
    batches: [{ calls: ["[1]", "[4]", '["x"]', "[3]"], nativePrefix: 0 }],
  },
  {
    name: "esm-cycle",
    files: {
      "odd.ts": `import { even } from "./input";
        export function odd(n: number): boolean { return n !== 0 && even(n - 1); }`,
    },
    source: `import { odd } from "./odd";
      export function even(n: number): boolean { return n === 0 || odd(n - 1); }
      export function run(n: number) { return observe(even(n), odd(n)); }`,
    batches: independent(["[0]", "[3]", "[12]"], 3),
  },
  {
    name: "esm-live-call",
    files: {
      "op.ts": `export let calls = 0;
        export function first(n: number) { calls++; return n + 1; }
        export function second(n: number) { calls++; return n * 2; }
        export let op = first;
        export function swap(n: number) {
          op = op === first ? second : first;
          return n;
        }`,
    },
    source: `import { op, calls, swap } from "./op";
      export function run(n: number) { return observe(op(swap(n)), calls); }`,
    batches: [{ calls: ["[2]", "[3]", '["4"]', "[5]"], nativePrefix: 0 }],
  },
  ...["arrays", "array-private-reverse", "array-private-partial", "array-mirror", "array-private-f32",
      "array-private-pair", "array-private-publish"].map(name => ({
    name: `initialization-${name}`,
    marker: `private-buffer zero=${name === "array-private-partial" ? "required" : "elided"}`,
    source: fs.readFileSync(new URL(`../../benchmarks/${name}/fixture.ts`, import.meta.url), "utf8"),
    batches: [
      { calls: ["[0,2]", "[1,-1]", "[31,1.25]", "[32,-3]", "[7,0]", "[8,1e308]"], nativePrefix: 6 },
      ...independent(["[3.5,2]", '["4",1]', '[4,"2"]', "[null,1]", "[-0,1]", "[4,null]"]),
    ],
  })),
  {
    name: "private-grouped-arithmetic",
    marker: "private-loop lanes=2 simd=f64x2",
    source: `export function run(n: number, x: number, limit: number) {
      const values = new Float64Array(n);
      for (let i = 0; i < n; ++i) values[i] = i / x;
      for (let i = 0; i < n; ++i) values[i] = (values[i] - x) * x + 1;
      let total = 0;
      for (let i = 0; i < limit; ++i) total += values[i];
      return total;
    }`,
    batches: [
      { calls: ["[0,0,0]", "[1,2,1]", "[2,3,2]", "[3,-1,3]", "[6,0.1,6]",
                "[7,-0,7]", "[9,1e308,8]", "[32,1e-300,31]"], nativePrefix: 8 },
      ...independent(["[7,2,8]", "[8,2,2.5]", '[7,"2",7]', "[5,null,5]"]),
    ],
  },
  {
    name: "packed-private-precision",
    marker: "private-loop lanes=2 simd=f64x2",
    source: `export function run(n: number, x: number) {
      const Small = Float32Array;
      const Large = Float64Array;
      const a = new Small(n);
      const b = new Large(n);
      for (let i = 0; i < n; ++i) {
        b[i] = i * x;
        a[i] = b[i] + 1;
      }
      for (let i = 0; i < n; ++i) {
        b[i] = a[i] - b[i];
        a[i] = b[i] * x;
      }
      let total = 0;
      for (let i = 0; i < n; ++i) total += a[i] + b[i];
      return total;
    }`,
    batches: [
      { calls: ["[0,2]", "[1,2]", "[2,2]", "[3,16777216]", "[9,16777216]", "[8,0.1]",
                "[13,-0]", "[5,1e-45]", "[7,1e38]", "[17,-1e308]"], nativePrefix: 10 },
      ...independent(["[7.5,1]", '[7,"2"]', "[6,null]"]),
    ],
  },
  {
    name: "private-managed-continuation",
    flags: ["--no-inline", "--no-scalar-calls"],
    marker: "continuations=1",
    source: `let calls = 0;
    function finish(total: number, fail: boolean) {
      ++calls;
      if (fail) throw total;
      return total + calls;
    }
    export function run(n: number, scale: number, fail: boolean) {
      const values = new Float64Array(n);
      for (let index = 0; index < n; ++index) values[index] = index;
      let total = 0;
      for (let index = 0; index < n; ++index) total += values[index];
      try {
        return finish(total, fail) * scale;
      } catch (error) {
        return observe(error, calls);
      }
    }`,
    batches: [
      { calls: ["[0,2,false]", "[7,-1,false]", "[9,1,true]", "[5,2,false]"], nativePrefix: 2 },
      ...independent(['[4,"3",false]', "[3.5,2,true]", '["4",1,false]']),
    ],
  },
  {
    name: "private-independent-clearing",
    marker: "private-buffer zero=required",
    source: `export function run(n: number, limit: number) {
      const Left = Int16Array;
      const Right = Float64Array;
      const left = new Left(n);
      const right = new Right(n);
      for (let index = 0; index < n; ++index) left[index] = index;
      for (let index = 0; index < limit; ++index) right[index] = left[index] * 0.5;
      let total = 0;
      for (let index = 0; index < n; ++index) total += left[index] + right[index];
      return total;
    }`,
    batches: [
      { calls: ["[0,0]", "[33,33]", "[33,0]", "[33,3]", "[32771,32770]"], nativePrefix: 5 },
      ...independent(["[2,3]", "[5,2.5]", '["4",2]', '[3,"2"]']),
    ],
  },
  ...["Int8", "Uint8", "Uint8Clamped", "Int16", "Uint16", "Int32", "Uint32"].map(type => ({
    name: `private-${type}`,
    marker: "private-buffer zero=elided",
    source: `export function run(n: number, scale: number) {
      const values = new ${type}Array(n);
      const alias = values;
      for (let index = 0; index < n; ++index) alias[index] = index;
      let total = 0;
      for (let index = 0; index < n; ++index) total += values[index] * scale;
      return total;
    }`,
    batches: [
      { calls: ["[0,1]", "[1,-1]", "[257,0.5]", "[65539,-1.25]", "[7,1]"], nativePrefix: 5 },
      ...independent(["[3.5,1]", '["4",2]', '[3,"2"]']),
    ],
  })),
  ...["Int8", "Uint8", "Uint8Clamped", "Int16", "Uint16", "Int32", "Uint32", "Float32", "Float64"].map(numericView),
  {
    name: "private-reverse-mixed",
    marker: "domain=guarded",
    source: `export function run(n: number, start: number, end: number, scale: number) {
      const Small = Float32Array;
      const Large = Float64Array;
      const a = new Small(n);
      const b = new Large(n);
      for (let i = start * 1; i >= end; --i) {
        a[i] = i * scale;
        b[i] = a[i] - i;
      }
      let total = 0;
      for (let i = 0; i < n; ++i) total += b[i];
      return total;
    }`,
    batches: [
      { calls: ["[8,7,0,0.1]", "[7,6,0,-0.2]", "[9,7,2,1.3]", "[4,2,2,3]",
                "[4,0,1,1]", "[5,4,0.5,2]"], nativePrefix: 6 },
      ...independent(["[7,6.5,0,3]", "[7,7,0,2]", "[8,7,-1,2]", '[7,"6",0,2]']),
    ],
  },
  {
    name: "managed-reverse-overlap",
    marker: "managed-ranges views=2 disjoint-checks=1",
    source: `const bytes = new ArrayBuffer(2048);
      const input = new Float64Array(bytes, 8, 64);
      const shifted = new Float64Array(bytes, 0, 64);
      const separate = new Float64Array(bytes, 1024, 64);
      export function run(start: number, end: number, overlap: boolean) {
        const out = overlap ? shifted : separate;
        let i = start * 1;
        for (; i >= end; --i) out[i] = input[i] + i + 1;
        return observe(i, out[0], out[1], out[2], out[31], out[62], out[63]);
      }`,
    batches: [
      { calls: ["[63,0,false]", "[62,2,false]", "[63,0,true]", "[31,1,true]",
                "[2,2,false]", "[1,2,true]", "[7,0.5,true]"], nativePrefix: 7 },
      ...independent(["[64,0,true]", "[3,-1,false]", "[7.5,0,false]", '["7",0,true]']),
    ],
  },
  {
    name: "managed-floating-start",
    marker: "managed-loop lanes=2 simd=f64x2",
    source: `const values = new Float64Array(64);
      export function run(start: number, end: number) {
        let i = start * 1;
        for (; i < end; ++i) values[i] = 1 / i;
        return observe(i, values[0], values[1], values[31], values[62], values[63]);
      }`,
    batches: [
      { calls: ["[0,64]", "[-0,64]", "[-0,0]", "[1,64]", "[2,3]", "[3,3]",
                "[4,7.25]"], nativePrefix: 7 },
      ...independent(["[0.5,5]", "[-1,5]", "[60,65]", "[2147483648,1]", '[null,3]']),
    ],
  },
  {
    name: "managed-mixed-ranges",
    marker: "managed-ranges views=2 disjoint-checks=1",
    source: `const bytes = new ArrayBuffer(2048);
    const input = new Float32Array(bytes, 0, 64);
    const shifted = new Float64Array(bytes, 8, 64);
    const separate = new Float64Array(bytes, 1024, 64);
    export function run(n: number, overlap: boolean, scale: number) {
      const out = overlap ? shifted : separate;
      for (let i = 0; i < n; ++i) out[i] = input[i] * scale + 1;
      return observe(input[3], input[7], out[0], out[3], out[15], out[63]);
    }`,
    batches: [
      { calls: ["[64,false,2]", "[16,true,2]", "[31,false,0.5]", "[64,true,-1]",
                "[4.5,true,0.1]", "[0,false,0]"], nativePrefix: 6 },
      ...independent(["[65,true,1]", '[7,false,"2"]', '["7",true,1]']),
    ],
  },
  {
    name: "same-view-recurrence",
    marker: "same-iteration=1 carried=1 may-alias=0 unknown=0",
    source: `const values = new Float64Array(65);
    export function run(limit: number, seed: number) {
      values[0] = seed;
      for (let index = 0; index < limit; ++index) values[index + 1] = values[index] + 1;
      return observe(values[0], values[1], values[4], values[63], values[64]);
    }`,
    batches: [
      { calls: ["[64,1]", "[4,-1]", "[2.5,2]", "[0,4]"], nativePrefix: 4 },
      ...independent(["[65,1]", '["4",5]']),
    ],
  },
  {
    name: "mixed-view-overlap",
    marker: "same-iteration=1 carried=0 may-alias=1 unknown=0",
    source: `const buffer = new ArrayBuffer(32);
    const bytes = new Uint8Array(buffer, 1, 16);
    const words = new Uint16Array(buffer, 2, 8);
    export function run(limit: number, seed: number) {
      bytes[0] = seed;
      for (let index = 0; index < limit; ++index) words[index] = bytes[index] * 257;
      return observe(bytes[1], bytes[3], bytes[7], words[0], words[3], words[7]);
    }`,
    batches: [
      { calls: ["[8,129]", "[4.5,7]", "[8,255]", "[0,0]"], nativePrefix: 4 },
      { calls: ["[9,15]", "[0,0]"], nativePrefix: 0 },
    ],
  },
  {
    name: "private-buffer-restart",
    flags: ["--private-buffers"],
    marker: "private-buffer zero=required",
    source: `export function run(n: number, limit: number) {
      const values = new Float64Array(n);
      for (let index = 0; index < limit; ++index) values[index] = index;
      let total = 0;
      for (let index = 0; index < n; ++index) total += values[index];
      return total;
    }`,
    batches: [
      { calls: ["[32,32]", "[32,2]", "[32,0]", "[0,0]", "[524288,1]", "[16,16]"], nativePrefix: 6 },
      ...independent(["[8,9]", "[8,2.5]", "[3.5,2]", '["4",2]', "[null,0]", "[[1,2],0]", "[-0,0]"]),
    ],
  },
  {
    name: "private-numeric-composition",
    flags: ["--no-inline"],
    marker: "unboxed-call=split f64=2 result=f64,f64",
    source: `export function split(x: number, y: number) {
      return { left: (x - y) * 2 + x, right: y / (x + 1) - y };
    }
    export function combine(x: number, y: number) { return x / y + y; }
    export function run(x: number, y: number) {
      const first = split(x, y);
      const second = split(y, x);
      return observe(first.left, first.right, second.left, second.right,
        combine(first.left, second.right), combine(second.left, first.right));
    }`,
    batches: pairs,
  },
  {
    name: "computed-spread",
    source: `export function run(key: string) {
      let reads = 0;
      const symbol = Symbol();
      const source = { get x() { return ++reads }, [symbol]: 42 };
      const copy = { ...source, [key]: 7 };
      const methods = { [key]: () => reads };
      return observe(reads, copy.x, copy[symbol], (copy as Record<string, number>)[key],
        Object.getPrototypeOf(copy) === Object.prototype, methods[key].name);
    }`,
    batches: independent(['["x"]', '["__proto__"]', '["0"]'], 3),
  },
  {
    name: "regexp-literal",
    source: `export function run(text: string) {
      const pattern = /a+b/ig;
      return observe(pattern.test(text), pattern.lastIndex,
        pattern.test(text), pattern.lastIndex, text.replace(/a/g, "_"));
    }`,
    batches: [{ calls: ['["aabAB"]', '["aabAB"]', '["none"]'], nativePrefix: 3 }],
  },
  {
    name: "template-sites",
    source: `let previous: TemplateStringsArray | undefined;
    const tag = (parts: TemplateStringsArray) => parts;
    const inspect = (first: TemplateStringsArray, second: TemplateStringsArray) => {
      const same = previous === first;
      previous = first;
      return observe(same, first === second, first[0], first.raw[0], Object.isFrozen(first));
    };
    export function run() {
      const first = tag\`a\\n\`;
      const second = tag\`a\\n\`;
      return inspect(first, second);
    }`,
    batches: [{ calls: ["[]", "[]", "[]"], nativePrefix: 3 }],
  },
  {
    name: "local-classes",
    source: `export function run(n: number) {
      class A { get value() { return n } }
      class B extends A {
        #offset = 2;
        read() { return super.value + this.#offset }
      }
      const b = new B();
      const even = { [Symbol.hasInstance](value: B) { return value.read() % 2 === 0 } };
      return observe(b.read(), b instanceof A, b instanceof Object, b instanceof Array,
        b instanceof even);
    }`,
    batches: [{ calls: ["[4]", "[-3]"], nativePrefix: 2 }],
  },
  {
    name: "block-captures",
    source: `export function run(n: number) {
      let read = () => n;
      if (n > 0) {
        let local = n;
        read = () => ++local;
      }
      return observe(read(), read());
    }`,
    batches: independent(["[3]", "[-1]"], 2),
  },
  {
    name: "bigint-literals",
    source: `export function run(value: string) {
      const x = BigInt(value);
      return observe(x + 123456789012345678901234567890n, x * -3n, x === 0n);
    }`,
    batches: independent(['["0"]', '["-999999999999999999999999"]'], 2),
  },
  {
    name: "trees",
    source: tree.replace("export function run(", "export function total(") + `
      export function run(depth: number, x: number) {
        return observe(total(depth, x));
      }`,
    flags: ["--no-inline"],
    marker: "closed-call=total",
    batches: [
      { calls: ["[0,-0]", "[8,0.01]", "[14,0.01]", "[15,0.01]", "[17,0.5]", "[18,-1]", "[8,1]"], nativePrefix: 7 },
      { calls: ['[1,"x"]', "[2,0.5]"], nativePrefix: 2 },
      { calls: ["[17,0.01]", "[18,0.01]", '[2,"4"]', "[8,1]"], nativePrefix: 4 },
      { calls: ['[2,"4"]', "[18,0.01]", "[8,1]"], nativePrefix: 3 },
    ],
  },
  {
    name: "transitions",
    source: `const values = [1, 2, 3];
    export function run(x: number) {
      values[1] = x;
      const result = values.map(v => v + 1).reduce((a,b) => a+b, 0);
      return observe(result, values[0], values[1]);
    }`,
    marker: "collection-fusion stages=1",
    batches: [{ calls: ["[4]", "[2.25]", '["x"]', "[6]"], nativePrefix: 2 }],
  },
  {
    name: "containers",
    source: `export function run(xs: number[], key: number) {
      const counts = new Map<number, number>();
      const seen = new Set<number>();
      for (const x of xs) {
        counts.set(x, (counts.get(x) ?? 0) + 1);
        seen.add(x);
      }
      return observe(seen.size, counts.get(key), seen.has(key), counts.delete(key), counts.size);
    }`,
    batches: independent(["[[],0]", "[[0,-0,1],-0]", "[[2,2,4.5,2],2]", '[[1,"1"],"1"]', '[[null,null],null]'], 3),
  },
  {
    name: "throws",
    source: `export function probe(mode: number, x: number) {
      if (mode === 0) return new Uint8Array(x).length;
      if (mode === 1) return "key" in (x as unknown as object);
      if (mode === 2) throw x;
      return x;
    }
    export function run(mode: number, x: number) {
      let value;
      try {
        value = probe(mode, x);
      } catch (e) {
        return e instanceof Error ? observe("error", e.name) : observe("throw", e);
      }
      return observe("return", value);
    }`,
    batches: independent(["[0,2]", "[0,-1]", "[1,null]", '[1,{"key":0}]', "[2,-0]", '[2,"x"]', '[3,"x"]'], 7),
  },
  {
    name: "numbers",
    source: `export function run(x: number, y: number) {
      return observe(x + y, x - y, x * y, x / y, x % y, x < y, x === y,
        Math.abs(x), Math.sqrt(y), Math.trunc(x), x >>> y, x | 0);
    }`,
    batches: pairs,
  },
  {
    name: "aliases",
    source: `export function point(x: number, y: number) {
      return { position: { x, y } };
    }
    export function update(p: ReturnType<typeof point>) {
      const q = p.position;
      q.x *= q.y;
      q.y += q.x;
      return p;
    }
    export function run(x: number, y: number) {
      const p = point(x, y);
      const alias = p.position;
      const result = update(p);
      return observe(result === p, result.position === alias, alias.x, p.position.y);
    }`,
    batches: pairs,
  },
  {
    name: "publication",
    source: `let saved: { x: number, y: number } | undefined;
    export function publish(p: { x: number, y: number }) {
      saved = p;
      p.x += 1;
    }
    export function run(x: number, mask: number) {
      const p = { x, y: x * 2 };
      if (mask & 1) publish(p);
      p.x += p.y;
      if (mask & 2) publish(p);
      return observe(p.x, p === saved, saved?.x);
    }`,
    // Each batch is one module instance. Include both fresh and retained
    // identities and an input that violates the numeric prediction.
    batches: [0, 1, 2, 3].map(mask => ({
      calls: [`[1.25,${mask}]`, "[2,0]", '["x",3]', "[4,0]"], nativePrefix: 2,
    })),
  },
  {
    name: "versioned-overlap",
    marker: "typed-loop step=1",
    source: `const buffer = new ArrayBuffer(72);
    const input = new Float64Array(buffer, 0, 8);
    const output = new Float64Array(buffer, 8, 8);
    export function run(limit: number, delta: number) {
      input[0] = delta;
      let total = 0;
      for (let index = 0; index < limit; ++index) {
        output[index] = input[index] + delta;
        total += output[index];
      }
      return observe(total, output[0], output[3], output[7]);
    }`,
    batches: [
      { calls: ["[8,1]", "[3.5,-2]", "[7,0.25]", "[0,1]", "[-1,-0]", "[1,2]"], nativePrefix: 6 },
      ...independent(["[9,1]", "[8.1,-3]", '["4",1]', '[4,"2"]']),
    ],
  },
  {
    name: "nested-split-guards",
    marker: "trip-hoist=2 range-hoist=1",
    source: `export function run(rows: number, width: number, capacity: number) {
      const end = width - 0;
      let total = 0;
      for (let row = 0; row < rows; ++row) {
        const values = new Float64Array(capacity - row);
        total += values[0];
        for (let repeat = 0; repeat < 3; ++repeat) {
          for (let index = 0; index < end; ++index) {
            values[index] = index + repeat;
            total += values[index];
          }
        }
      }
      return observe(total);
    }`,
    batches: [
      { calls: ["[3,4,6]", "[2,2.5,4]", "[0,8,-1]", "[2,0,2]"], nativePrefix: 4 },
      ...independent(["[3,4,5]", "[2,8,7]", "[2,1,1]"]),
    ],
  },
  {
    name: "nested-floating-start",
    marker: "typed-loop step=-1 bounds=1 affine=0 trip-hoist=1",
    source: `const values = new Float64Array(16);
    export function run(rows: number, initial: number, stop: number) {
      const start = initial - 0;
      const end = stop - 0;
      let total = start - 1;
      for (let row = 0; row < rows; ++row) {
        for (let index = start; index >= end; --index) {
          values[index] = index * row;
          total += values[index];
        }
      }
      return observe(total, values[0], values[5]);
    }`,
    batches: [
      { calls: ["[3,7,0]", "[2,5,0.5]", "[3,-0,0]", "[0,4294967297,0]"], nativePrefix: 4 },
      ...independent(["[2,3.5,0]", "[2,16,1]", "[2,3,-1]"]),
    ],
  },
  {
    name: "translated-backward",
    marker: "typed-loop step=-2 bounds=1 affine=1",
    source: `const values = new Float64Array(16);
    export function run(limit: number, base: number) {
      let total = 0;
      for (let index = 7; index >= limit; index -= 2) {
        values[base + index] = index;
        total += values[base + index];
      }
      return observe(total, values[0], values[7], values[15]);
    }`,
    batches: [
      { calls: ["[0,8]", "[1,-1]", "[8,2147483647]", "[2.5,1]"], nativePrefix: 4 },
      ...independent(["[0,9]", "[0,-2]", "[0,2147483640]", "[0,2147483641]"]),
    ],
  },
  {
    name: "nested-rows",
    marker: "trip-hoist=1 range-hoist=0",
    source: `const output = new Float64Array(32);
    export function run(rows: number, width: number, pitch: number) {
      const end = width - 0;
      let total = 0;
      for (let row = 0; row < rows; ++row) {
        for (let column = 0; column < end; ++column) {
          const index = row * pitch + column;
          output[index] = output[index] + 1;
          total += output[index];
        }
      }
      return observe(total, output[0], output[3], output[15], output[31]);
    }`,
    batches: [
      { calls: ["[4,8,8]", "[3,3.5,2]", "[2,4,0]", "[0,4294967297,1]", "[4,-1,3]", "[2,0,-2147483648]"], nativePrefix: 6 },
      ...["[2,4,29]", "[3,4,-1]", "[2,4,2147483647]", "[3,4,1.5]", '[2,"4",3]'].map(call =>
        ({ calls: [call, "[0,0,0]"], nativePrefix: 0 })),
    ],
  },
  {
    name: "nested-changing-limit",
    marker: "trip-hoist=0 range-hoist=0",
    source: `const output = new Float64Array(16);
    export function run(rows: number, width: number) {
      let total = 0;
      for (let row = 0; row < rows; ++row) {
        const end = width - row;
        for (let column = 0; column < end; ++column) {
          output[column] = output[column] + 1;
          total += output[column];
        }
      }
      return observe(total, output[0], output[1], output[15]);
    }`,
    batches: [
      { calls: ["[4,4]", "[5,2.5]", "[0,17]", "[3,16]"], nativePrefix: 4 },
      ...independent(["[2,17]", '[2,"3"]', "[3,-0]"]),
    ],
  },
  {
    name: "versioned-affine",
    marker: "affine=2",
    source: `const values = new Float64Array(16);
    export function run(limit: number, stride: number, base: number) {
      let total = 0;
      for (let index = 0; index < limit; ++index) {
        values[index] = values[index] + index + 1;
        total += values[base + index * stride];
      }
      return observe(total, values[0], values[1], values[2], values[7]);
    }`,
    batches: [
      { calls: ["[8,2,1]", "[8,-2,15]", "[8,0,3]", "[0,1,1]", "[3.5,1,0]"], nativePrefix: 5 },
      ...independent(["[8,2,2]", "[8,-2,13]", "[3,2147483647,0]", "[3,0.5,0]", '[3,"1",0]']),
    ],
  },
  {
    name: "versioned-descending-affine",
    marker: "typed-loop step=-2 bounds=1 affine=2",
    source: `const values = new Float64Array(16);
    export function run(limit: number, base: number, stride: number) {
      values[3] = 4;
      let total = 0;
      for (let index = 7; index >= limit; index -= 2) total += values[base - index * stride];
      return observe(total);
    }`,
    batches: [
      { calls: ["[0,15,2]", "[1,0,-1]", "[0,16,2]"], nativePrefix: 3 },
      ...independent(["[0,17,2]", "[0,-2147483648,1]", "[0,1,-2147483648]", "[-1,15,2]"]),
    ],
  },
  {
    name: "versioned-sequential",
    marker: "typed-loop step=1",
    source: `const values = new Float64Array(16);
    export function run(start: number, end: number) {
      let index = start - 0;
      for (; index < end; ++index) values[index] = index * end;
      let total = 0;
      for (let other = end - 1; other >= 0; --other) total += values[other];
      return observe(index, total, values[0], values[7]);
    }`,
    batches: [
      { calls: ["[2,16]", "[-0,0]", "[-0,8]", "[10,4]"], nativePrefix: 4 },
      ...independent(["[2.5,8]", "[2,7.5]", "[0,17]", "[-1,8]"]),
    ],
  },
  {
    name: "versioned-backward",
    marker: "typed-loop step=-1",
    source: `const values = new Float64Array(16);
    export function run(start: number, limit: number) {
      let index = start - 0;
      for (; index >= limit; --index) values[index] = index * start;
      return observe(index, values[0], values[1], values[7], values[15]);
    }`,
    batches: [
      { calls: ["[15,0]", "[7,1.5]", "[3,8]", "[-0,0]"], nativePrefix: 4 },
      ...independent(["[7.5,1]", "[3,-1]", "[16,0]", "[4294967297,4294967295]", '["4",0]']),
    ],
  },
  {
    name: "versioned-stride",
    marker: "typed-loop step=3",
    source: `const values = new Float64Array(11);
    export function run(limit: number, delta: number) {
      let index = 1;
      let total = 0;
      for (; index < limit; index += 3) {
        values[index] += delta;
        total += values[index];
      }
      return observe(index, total, values[1], values[4], values[7], values[10]);
    }`,
    batches: [
      { calls: ["[11,1]", "[12,2]", "[7.25,-3]", "[4,0.5]", "[1,0]"], nativePrefix: 5 },
      ...independent(["[14,2]", "[13.1,-2]", "[0,-0]"]),
    ],
  },
  {
    name: "typed-indices",
    marker: "typed-index counters=3",
    source: `export function run(limit: number, stride: number) {
      const values = new Float64Array(16);
      let updates = 0;
      for (let row = 0; row < limit; ++row) {
        for (let col = 0; col < 4; col += 2) {
          values[0] += 1;
          const index = row * stride + col;
          values[index] += ++updates;
        }
      }
      let sum = 0;
      for (let pos = 15; pos >= 0; --pos) sum = sum * 2 + values[pos];
      return observe(sum, updates, values[0], values[2]);
    }`,
    batches: independent(["[4,4]", "[2.5,3]", "[0,1]", "[3,0]", "[3,-0]", "[3,0.5]",
      "[3,-2]", "[3,2147483647]", "[3,4294967296]", '[3,"2"]', '["2",3]', "[5,4]"], 4),
  },
  {
    name: "typed-arrays",
    source: `export function run(i: number, x: number) {
      const a = new Float64Array([1, 2, 3]);
      const b = new Uint8ClampedArray(3);
      a[i] = x;
      b[i] = a[i] + 0.5;
      return observe(a[i], b[i], a[0], a[1], a[2], b[0], b[1], b[2]);
    }`,
    batches: independent(["[0,-0]", "[1,254]", "[2,255.5]", "[-1,2]", "[3,10]",
      "[0.5,2]", '["1",12]', '["-0",8]', '[1,"4"]', "[1,null]"], 3),
  },
  {
    name: "sparse",
    marker: "collection-fusion stages=2",
    source: `export function run(xs: number[], mask: number) {
      for (let i = 0; i < xs.length; ++i) {
        if (mask & (1 << i)) delete xs[i];
      }
      const picked = xs.filter(x => x >= 0).map((x,i) => x*10+i).reduce((a,b) => a-b, 1);
      const mapped = xs.map((x,i) => x+i);
      const reversed = mapped.toReversed();
      const sorted = mapped.toSorted((x,y) => x-y);
      const count = xs.toReversed().reduce((a,b) => a+1, 0);
      return observe(picked, reversed.join("/"), sorted.join("/"),
        0 in reversed, 3 in sorted, 1 in mapped, count);
    }`,
    batches: independent([[1, 2, -3, 4], [0, -1, 2, 3], [1.5, 2, -3, 0], [1, "2", -3, 4]]
      .flatMap(xs => Array.from({ length: 16 }, (_, mask) => JSON.stringify([xs, mask]))), 1),
  },
  {
    name: "coercion",
    source: `export function run(mode: number) {
      let log = "";
      const xs = [
        { valueOf() {
          log += "A";
          if (mode === 1) xs.length = 1;
          if (mode === 2) xs[1] = { valueOf() { log += "C"; return 100; } };
          return 1;
        }},
        { valueOf() { log += "B"; return 2; } }
      ];
      const value = mode === 3
        ? xs.filter(x => +x > 0).map(x => +x).reduce((a,b) => a+b, 0)
        : xs.map(x => +x+1).reverse().reduce((a,b) => a*10+b, 0);
      return observe(value, log, xs.length);
    }`,
    batches: independent(["[0]", "[1]", "[2]", "[3]"]),
  },
  {
    name: "exceptions",
    source: `export function run(stop: number) {
      let log = "";
      const xs = [1, 2, 3].map(n => ({ get value() {
        log += n;
        if (n === stop) throw new RangeError("stop");
        return n;
      }}));
      try {
        const value = xs.map(x => x.value).reduce((a,b) => a+b, 0);
        return observe("return", value, log);
      } catch (error) {
        return observe("throw", (error as Error).name, log);
      }
    }`,
    batches: independent(["[0]", "[1]", "[2]", "[3]"], 4),
  },
];

export function programs(seed) {
  return [...fixtures, ...[1, 2, 3].map(depth => arithmetic(seed, depth)), ...collections(seed)];
}
