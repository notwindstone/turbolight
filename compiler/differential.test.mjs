import assert from "node:assert/strict";
import test from "node:test";
import { observe } from "./differential/observe.ts";
import { programs } from "./differential/programs.mjs";
import { compare, lines, requireNative, tiers } from "./differential/runner.mjs";

test("the differential oracle distinguishes primitive types and special numbers", () => {
  const values = [0, -0, NaN, Infinity, -Infinity, undefined, null, 1, 1n, "1",
    "undefined", true, "true", "", "a\nb\0"];
  const observations = values.map(value => observe(value));
  assert.equal(new Set(observations).size, values.length);
  assert.deepEqual(lines(observations.join("\n") + "\n", values.length), observations);
  assert.throws(() => observe({}), /primitive/);
  assert.throws(() => lines("only one\n", 2));
  assert.throws(() => lines("truncated", 1));
  assert.throws(() => lines("extra\nline\n", 1));
});

test("differential comparisons identify the call and distinguish reference disagreements", () => {
  const expected = [observe(1), observe(-0)];
  const wrong = [observe(1), observe(0)];
  const batch = ["[1]", "[-0]"];
  const results = { Node: expected, Bun: expected, default: expected, compat: expected };
  compare(results, batch);
  for (const profile of ["default", "compat"]) {
    assert.throws(() => compare({ ...results, [profile]: wrong }, batch),
      /Turbolight mismatch at call 2, input \[-0\]/);
  }
  assert.throws(() => compare({ ...results, Bun: wrong }, batch), /Reference disagreement/);
});

test("entry traces require the requested profile, native installation and intact bytecode", () => {
  const trace = "intrinsics=frozen freeze_us=0\nload_us=2 native=1\n" +
    "call_ns=7 native=1 feedback=0 unchanged=1\ncall_ns=13 native=0 feedback=0 unchanged=1\n";
  assert.deepEqual(tiers(trace, 2, "default"), [true, false]);
  requireNative([true, false], 1, "default");
  assert.throws(() => requireNative([true], 2, "default"), /Invalid native prefix/);
  assert.throws(() => requireNative([true, false], 2, "default"), /default lost native entry on batch call 2/);
  assert.throws(() => tiers(trace, 2, "compat"));
  assert.throws(() => tiers(trace, 3, "default"));
  assert.throws(() => tiers(trace.replace("native=1", "native=0"), 2, "default"));
  assert.throws(() => tiers(trace.replace("unchanged=1", "unchanged=0"), 2, "default"));
  assert.throws(() => tiers(trace.replace("feedback=0", "feedback=1"), 2, "default"));
});

test("seeds reproduce programs and inputs independently of case selection", () => {
  const first = programs(123);
  const second = programs(124);
  assert.deepEqual(programs(123), first);
  assert.notDeepEqual(first.map(p => p.source), second.map(p => p.source));
  assert.notDeepEqual(first.map(p => p.batches), second.map(p => p.batches));
  assert.equal(new Set(first.map(p => p.name)).size, first.length);
  for (const { batches } of first) {
    assert.ok(batches.length);
    for (const { calls, nativePrefix } of batches) {
      assert.ok(calls.length);
      assert.ok(nativePrefix >= 0 && nativePrefix <= calls.length);
      for (const input of calls) assert.ok(Array.isArray(JSON.parse(input)));
    }
  }
});
