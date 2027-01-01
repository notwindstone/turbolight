import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { cacheFlags } from "./flags.ts";
import { checkRecovery, invocation, parseTrace } from "./recovery.mjs";
import {
  checkEntryExecution, checkNativeEntryCalls, compileFixture, frozenEnv,
  host,
} from "./test-support.mjs";

for (const profile of [[], ["--compat"]]) {
  const options = ["--explain", "--no-inline", ...profile];
  const mode = profile.length ? "compat" : "frozen";
  for (const policy of ["--no-inline", "--unboxed-calls"]) {
    test(`private calls keep intermediate doubles unboxed across a miss (${mode} ${policy})`, t => {
      const { diagnostics, run } = compileFixture(t, `
        export function mul(x: number) { return x * 1.5; }
        export function run(x: number) { return mul(mul(mul(mul(x)))); }
      `, "--module", "run", ["--explain", ...profile, policy]);
      assert.equal(diagnostics.match(/unboxed-call=mul /g)?.length, 4, diagnostics);
      assert.match(diagnostics, /region-fallback=call function=run /);
      const result = run("[1.125]", '["4"]', "[2.25]");
      checkNativeEntryCalls(result, ["5.6953125", "20.25", "11.390625"]);
      const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => m[1]);
      assert.deepEqual([bytes[0], bytes[2]], ["12", "12"], result.stderr);
    });
  }

  test(`private calls merge early and late misses with live aliases (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function add(x: number, y: number) { return x + y; }
      export function run(x: number, y: number, z: number) {
        const first = add(x, 0.125);
        const second = add(first, y);
        const third = add(second, z);
        return add(third, first);
      }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/region-fallback=call function=run /g)?.length, 4, diagnostics);
    const result = run("[1,2,3]", '[1,2,"3"]', '[1,"2",3]', '["1",2,3]', "[1,2,3]");
    checkNativeEntryCalls(result, ["7.25", "3.12531.125", "1.125231.125", "10.1252310.125", "7.25"]);
    assert.equal(result.stderr.match(/^young_bytes=12$/gm)?.length, 2, result.stderr);
  });

  test(`local Number guards keep inlined results unboxed (${mode})`, t => {
    const { run } = compileFixture(t, `
      export function square(x: number) { return x * x; }
      export function run(x: number, y: number) { return square(x) + square(y); }
    `, "--module", "run", profile);
    const result = run("[1.25,2.25]", "[2.5,0.5]");
    checkNativeEntryCalls(result, ["6.625", "6.5"]);
    assert.match(result.stderr, /inlinees=[1-9]\d*\b/);
    const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => m[1]);
    assert.deepEqual(bytes, ["12", "12"], result.stderr);
  });

  test(`arithmetic consumes private results without boxing them (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function inc(x: number) { return x + 1; }
      export function run(x: number, y: number) {
        return (inc(x) + inc(y)) * 2;
      }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/unboxed-call=inc /g)?.length, 2, diagnostics);
    const result = run("[0.25,1.5]", '["4",1]', '[1,"4"]', "[0.25,1.5]");
    checkNativeEntryCalls(result, ["7.5", "824", "482", "7.5"]);
    const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => m[1]);
    assert.deepEqual([bytes[0], bytes[3]], ["12", "12"], result.stderr);
  });

  test(`private fallback shares the split budget and preserves later deoptimization (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      let calls = 0;
      export function inc(x: number) { return x + 1; }
      export function run(x: number, y: number) {
        const a = inc((++calls, x));
        const b = x + 2;
        const c = inc(x);
        const d = x + 3;
        return [a, b, c, d, inc((++calls, y)), calls].join("/");
      }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/region-fallback=call function=run /g)?.length, 2, diagnostics);
    const result = run('["x",0]', '[0,"y"]', "[1,2]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "x1/x2/x1/x3/1/2\n1/2/1/3/y1/4\n2/3/2/4/3/6\n");
    checkEntryExecution(result, ["native", invocation(1), "native"]);
  });

  test(`private fallback preserves aliased arguments, throws and later effects (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function join(x: number, y: number) { return x + y; }
      export function run(fail: boolean, scale: number) {
        let log = "";
        const arg = {
          valueOf() {
            log += "v";
            if (fail) throw "stop";
            return log;
          }
        } as unknown as number;
        let result;
        try { result = join((log += "L", arg), (log += "R", arg)); }
        catch (e) { result = e; }
        finally { log += "f"; }
        return [result, log, scale - 1].join("/");
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /region-fallback=call function=run /);
    checkNativeEntryCalls(run("[false,1]", "[true,2]", "[false,3]"),
      ["LRvLRvv/LRvvf/0", "stop/LRvf/1", "LRvLRvv/LRvvf/2"]);
    const later = run('[false,"3"]');
    assert.equal(later.stdout, "LRvLRvv/LRvvf/2\n", later.stderr);
    checkEntryExecution(later, [invocation(1)]);
  });

  for (const policy of [[], ["--no-inline"]]) {
    test(`closed region fallback runs original arithmetic once (${mode} ${policy[0] ?? "inline"})`, t => {
      const { diagnostics, image, run } = compileFixture(t, `
        export function run(n: number, x: number): number {
          if (n <= 0) return x;
          return run(n - 1, x + 1);
        }
      `, "--module", "run", ["--explain", ...profile, ...policy]);
      assert.match(diagnostics, /closed-call=run functions=1/);
      assert.match(diagnostics, /region-fallback=entry function=run at=0/);
      assert.doesNotMatch(diagnostics, /local-fallback=|region-fallback=call/);
      checkNativeEntryCalls(run("[2,2]", '[2,"4"]', '["2",2]', "[2,null]", "[1,4]"),
        ["4", "411", "4", "2", "5"]);
      const output = execFileSync(host, [...cacheFlags, "-e", `
        const app = Turbolight.loadImage(arguments[0]);
        let log = "";
        const n = { valueOf() { log += "n"; return 1; } };
        const x = { valueOf() { log += "x"; throw n; } };
        try { app.run(n, x); }
        catch (e) { print(e === n, log, Turbolight.isOptimized(app.run)); }
        print(app.run(n, n), log, app.run(2, 1), Turbolight.isOptimized(app.run));
      `, "--", image], { env: profile.length ? process.env : frozenEnv, encoding: "utf8" });
      assert.equal(output, "true nnx true\n2 nnxnnn 3 true\n");
    });
  }

  test(`scalar definitions compose across calls, recursion and fusion (${mode})`, async t => {
    const { image, diagnostics, run } = compileFixture(t, `
      export function pick(x: number, y: number) {
        const d = x / y;
        return d >= 1 ? -(d ** 2) : x - y;
      }
      export function again(n: number, x: number): number {
        if (n <= 0) return x;
        return again(--n, -(x ** 2));
      }
      export function run(x: number, y: number) {
        const xs = [x, y];
        const sum = xs.map(v => -(v ** 2)).reduce((a, b) => a - b, 0);
        return [pick(x, y), 1 / again(2, x), sum].join(",");
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /unboxed-call=pick f64=2 result=f64/);
    assert.match(diagnostics, /closed-call=again functions=1 record-bytes=0/);
    assert.equal(diagnostics.includes("collection-fusion stages=1"), !profile.length, diagnostics);
    const reference = await import(pathToFileURL(path.join(path.dirname(image), "module.mjs")).href);
    const inputs = ["[0,0]", "[-0,1]", "[2,2]", "[3,2]", "[1,2]", "[1e308,2]", '["4",1]', "[1,-1]"];
    const result = run(...inputs);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, inputs.map(input => reference.run(...JSON.parse(input)) + "\n").join(""));
    // Frozen fusion fails on a computed element. In compat the direct
    // input check in the scalar call is eligible for invocation recovery.
    const compat = profile.length > 0;
    checkRecovery(parseTrace(result.stderr, inputs.length), {
      attached: inputs.map((_, i) => i < 6 || compat),
      execution: [...Array(6).fill("native"), compat ? invocation(0) : { recovery: "v8" },
                  compat ? "native" : "ignition"],
      helpers: inputs.map(() => []).with(6, [{ name: "pick", ...invocation(0) }]),
    });
  });

  test(`dead arithmetic still requires a proof before a private call (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      let log = "";
      export function first(x: number, y: number) {
        const ignored = -(y ** 2);
        return x === 0 ? 1 / x : x;
      }
      export function run(fail: boolean) {
        const arg = { valueOf() {
          log += "v";
          if (fail) throw new RangeError();
          return 4;
        }};
        try {
          const value = first(-0, (log += "a", arg as unknown as number));
          return value + "/" + log;
        } catch (e) {
          return (e as Error).name + "/" + log;
        }
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /unboxed-call=first f64=2 result=f64/);
    assert.match(diagnostics, /region-fallback=call function=run /);
    // The public helper's exponentiation can itself deoptimize. With a
    // borrowed object, coordinated recovery must still include this caller.
    for (const [calls, log] of [
      [["[false]", "[true]", "[false]"], ["-Infinity/av", "RangeError/avav", "-Infinity/avavav"]],
      [["[true]"], ["RangeError/av"]],
    ]) {
      const result = run(...calls);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, log.join("\n") + "\n");
      checkRecovery(parseTrace(result.stderr, calls.length), {
        attached: calls.map(() => false),
        execution: calls.map(() => "ignition").with(0, { kind: "deopt-lazy", recovery: "v8" }),
        helpers: calls.map(() => []).with(0, [{ name: "first", input: 1, recovery: "coordinated" }]),
      });
    }
  });

  for (const policy of ["--no-inline", "--unboxed-calls"]) {
    test(`private fallback allows independent helper deoptimization (${mode} ${policy})`, t => {
      const { diagnostics, image, run } = compileFixture(t, `
        export function times(x: number) { return x * 2; }
        export function run(x: number) { return times(x); }
      `, "--module", "run,times", ["--explain", ...profile, policy]);
      assert.match(diagnostics, /region-fallback=call function=run /);
      const result = run("[1]", '["4"]', "[2]");
      checkNativeEntryCalls(result, ["2", "8", "4"], [[], [{ name: "times", ...invocation(0) }], []]);
      const output = execFileSync(host, [...cacheFlags, "-e", `
        const a = Turbolight.loadImage(arguments[0]);
        for (const x of [1, "4", 2, "5"]) {
          print(a.run(x), Turbolight.isOptimized(a.run), Turbolight.isOptimized(a.times));
        }
      `, "--", image], { env: profile.length ? process.env : frozenEnv, encoding: "utf8" });
      assert.equal(output, "2 true true\n8 true true\n4 true true\n10 true true\n");
    });
  }

  test(`private call budget ends before a fifth input miss (${mode})`, t => {
    // Pure multiplication cannot produce a non-number on four numeric hits.
    // Supply the unexpected value as an independent operand of call five.
    const { diagnostics, run } = compileFixture(t, `
      export function mul(x: number, y: number) { return x * y; }
      export function run(x: number, y: number) {
        return mul(mul(mul(mul(mul(x, 1.5), 1.5), 1.5), 1.5), y);
      }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/unboxed-call=mul /g)?.length, 5, diagnostics);
    const result = run("[1.125,1.5]", '[2,"4"]', "[1,2]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "8.54296875\n40.5\n10.125\n");
    checkEntryExecution(result, ["native", invocation(1), "native"], [[], [{ name: "mul", ...invocation(1) }], []]);
    assert.equal(result.stderr.match(/^young_bytes=(\w+)$/m)?.[1], "24", result.stderr);
  });

  test(`three calls and two additions share the expansion budget (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function inc(x: number) { return x + 1; }
      export function run(x: number, y: number, z: number) { return inc(x) + inc(y) + inc(z); }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/region-fallback=call function=run /g)?.length, 3, diagnostics);
    const result = run("[1,2,3]", '[1,2,"4"]', "[1,2,3]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "9\n541\n9\n");
    checkRecovery(parseTrace(result.stderr, 3), { attached: [true, false, false],
      execution: ["native", { recovery: "v8" }, "ignition"] });
  });

  test(`a declined private call joins without charging for a second emission (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function inc(x: number) { return x + 1; }
      export function mul(x: number) { return x * 2; }
      export function run(x: number, y: number) {
        const first = inc(x);
        const middle = (mul as any)(first, 0);
        return inc(inc(inc(y))) + "/" + middle;
      }
    `, "--module", "run", options);
    assert.doesNotMatch(diagnostics, /unboxed-call=mul /);
    assert.equal(diagnostics.match(/guard-call=mul caller=run /g)?.length, 1, diagnostics);
    assert.equal(diagnostics.match(/region-fallback=call function=run /g)?.length, 4, diagnostics);
    checkNativeEntryCalls(run("[1,2]", '["4","5"]', "[2,3]"), ["5/4", "5111/82", "6/6"]);
  });

  test(`three-way joins retain only unanimous module bindings (${mode})`, t => {
    for (const last of ["leaf", "other"]) {
      const { diagnostics, run } = compileFixture(t, `
        export function leaf(x: number) { return x + 1; }
        export function other(x: number) { return x - 1; }
        const original = leaf;
        export function run(path: number, x: number) {
          let fn;
          if (path === 0) fn = leaf;
          else if (path === 1) fn = leaf;
          else fn = ${last};
          // @ts-expect-error The selected target was already loaded.
          leaf = path === 1 ? other : original;
          return fn(x);
        }
      `, "--module", "run", options);
      assert.equal(diagnostics.includes("unboxed-call=leaf "), last === "leaf", diagnostics);
      checkNativeEntryCalls(run("[0,3]", "[1,4]", "[0,5]", "[2,6]"),
        ["4", "5", "4", last === "leaf" ? "7" : "5"]);
    }
  });

  test(`wide signatures check middle, unused and final stack arguments (${mode})`, t => {
    const slots = Array.from({ length: 252 }, (_, i) => i);
    const args = slots.map(i => ({ 127: "middle", 128: "a", 250: "b", 251: "last" })[i] ?? i);
    const { diagnostics, run } = compileFixture(t, `
      export function wide(${slots.map(i => `x${i}: number`)}) { return x1 + x127 + x251; }
      export function run(middle: number, a: number, b: number, last: number) {
        return wide(${args});
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /aggregate-call=wide inputs=D{252} outputs=D stack-in=[1-9]/);
    assert.match(diagnostics, /region-fallback=call function=run /);
    const guarded = [...diagnostics.matchAll(/region-guard=Number function=run at=\d+ input=(\d+)/g)];
    assert.deepEqual(guarded.map(m => Number(m[1])), [127, 128, 250, 251], diagnostics);
    const result = run("[2,3,3,4]", '[2,"unused",3,4]', '[2,3,"unused",4]',
                       '["x",3,3,4]', '[2,3,3,"4"]', "[3,4,4,5]");
    checkNativeEntryCalls(result, ["7", "7", "7", "1x4", "34", "9"]);
    const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => m[1]);
    assert.deepEqual([bytes[0], bytes[1], bytes[2], bytes[5]], ["0", "0", "0", "0"], result.stderr);
  });
}

test("private fallback checks the final stack argument and leaves numeric hits allocation-free", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function mix(a:number,b:number,c:number,d:number,e:number,
                        f:number,g:number,h:number,i:number,j:number) {
      return a + b + c + d + e + f + g + h + i + j;
    }
    export function run(x: number) { return mix(1,2,3,4,5,6,7,8,9,x); }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /aggregate-call=mix inputs=DDDDDDDDDD outputs=D stack-in=[1-9]/);
  assert.match(diagnostics, /region-fallback=call function=run /);
  const result = run("[1]", '["4"]', "[2]");
  checkNativeEntryCalls(result, ["46", "454", "47"]);
  assert.equal(result.stderr.match(/^young_bytes=0$/gm)?.length, 2, result.stderr);
});

test("a scalar proof rejects hidden effects and unsupported helper calls", t => {
  const { diagnostics, run } = compileFixture(t, `
    let count = 0;
    export function leaf(x: number) { return x % 3; }
    export function recur(n: number, x: number): number {
      if (n <= 0) return x;
      return recur(n - 1, x % n);
    }
    export function run(x: number, y: number) {
      const xs = [x, y];
      const sum = xs.map(v => { ++count; return -(v ** 2); }).reduce((a, b) => a + b, 0);
      const mod = [x, y].map((v, i) => v % (i + 3)).reduce((a, b) => a + b, 0);
      return [sum, count, mod, leaf(xs[0]), recur(2, xs[0])].join(",");
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.doesNotMatch(diagnostics, /unboxed-call=leaf|closed-call=recur/);
  assert.equal(diagnostics.match(/collection-fusion stages=1/g)?.length, 1, diagnostics);
  const result = run("[5,7]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "-74,2,5,2,0\n");
});

test("a private call follows bytecode definitions through locals and erased receivers", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function pack(this: void, v: number) {
      const twice = v! * 2;
      const pair = {a: twice, b: twice - (v as number)};
      return pair;
    }
    export function use(p: ReturnType<typeof pack>) {
      const x = p.a;
      return x + p["b"];
    }
    export function run(v: number) { return (use as typeof use)(pack(v)!); }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=pack f64=1 result=f64,f64/);
  assert.match(diagnostics, /unboxed-call=use f64=2 result=f64/);
  const result = run("[4]", '["5"]', "[6]");
  assert.equal(result.stdout, "12\n15\n18\n", result.stderr);
});

test("private arguments and returns use bytecode when literal hints are absent", t => {
  const { run, diagnostics, ir } = compileFixture(t, `
    export function pack(x: number) { return {"x": x, "y": x + 1}; }
    export function sum(p: ReturnType<typeof pack>) { return p.x + p.y; }
    export function run(x: number) {
      const other = {"x": x, "y": x + 1};
      return sum(pack(x)) + sum(other);
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.ok(!ir.generatedSites.some(s => s.operation.startsWith("literal:")));
  assert.match(diagnostics, /unboxed-call=pack f64=1 result=f64,f64/);
  assert.equal(diagnostics.match(/unboxed-call=sum f64=2 result=f64/g)?.length, 2, diagnostics);
  const result = run("[1]", '["4"]', "[2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "6\n441441\n10\n");
});

test("bytecode rejects hidden effects, unsupported control flow and shared result identities", t => {
  const { run, diagnostics } = compileFixture(t, `
    let captured = 1;
    export function state(x: number) { return x + captured; }
    export function hidden(x: number) { ++captured; return x * 2; }
    export function defaults(x = 1) { return x + 1; }
    export function nested(x: number) { return hidden(x); }
    export function pair(x: number) { const a = {x}; return {a, b: a}; }
    export function branch(x: number) { if (x < 0) ++captured; return x; }
    export function run(x: number) {
      const p = pair(x);
      return [state(x), defaults(x), nested(x), branch(x), captured, p.a === p.b].join();
    }
  `, "--module", "run", ["--no-inline", "--explain"]);
  assert.doesNotMatch(diagnostics, /unboxed-call=|aggregate-call=/);
  const result = run("[2]", "[-1]");
  assert.equal(result.stdout, "3,3,4,2,2,true\n1,0,-2,-1,4,true\n", result.stderr);
});

test("over-budget paths and unguarded dead property reads keep the JS call", t => {
  const fields = Array.from({ length: 253 }, (_, i) => `k${i}`);
  const { diagnostics, run } = compileFixture(t, `
    export function wide(p: { ${fields.map(f => f + ": number").join(";")} }) {
      return ${fields.map(f => "p." + f).join(" + ")};
    }
    export function unsafe(p: {x:number, child:object}) {
      const discarded = p.child;
      p.x++;
      return p.x;
    }
    export function run(x: number) {
      const p = {x, child: {}};
      return unsafe(p) + wide({${fields.map(f => f + ": x").join(",")}});
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.doesNotMatch(diagnostics, /unboxed-call=|aggregate-call=|writebacks=/);
  const result = run("[2]");
  assert.equal(result.stdout, "509\n", result.stderr);
});

for (const [operand, expected] of [
  ["n", "9 true true\n11 true true\n17 true true\n"],
  // The multiplication checks a computed string. Retirement must redirect
  // the caller's relocated dispatch handle to the interpreted helper.
  ["(n + 0)", "9 true true\n101 true false\n17 true false\n"],
]) {
  test(`a relocated dispatch handle follows the helper after a miss on ${operand}`, t => {
    const { image } = compileFixture(t, `
      export function make() {
        function twice(n: number) { return ${operand} * 2; }
        function run(n: number) { return twice(n) + 1; }
        return { run, twice };
      }`, "make", "run,twice");
    const output = execFileSync(host, [...cacheFlags, "-e", `
      const f = Turbolight.loadImage(arguments[0]);
      for (const n of [4, "5", 8])
        print(f.run(n), Turbolight.isOptimized(f.run), Turbolight.isOptimized(f.twice));
    `, "--", image], { env: frozenEnv, encoding: "utf8" });
    assert.equal(output, expected);
  });
}
