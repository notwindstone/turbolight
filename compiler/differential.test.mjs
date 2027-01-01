import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { observe } from "./differential/observe.ts";
import { programs } from "./differential/programs.mjs";
import { compare, lines, shardPrograms } from "./differential/runner.mjs";
import { checkRecovery, invocation, parseTrace } from "./recovery.mjs";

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

test("the differential CLI rejects a false native claim and saves both profiles for replay", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-negative-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "negative.mjs");
  const runner = new URL("./differential/runner.mjs", import.meta.url);
  fs.writeFileSync(script, `
    import { main } from "${runner}";
    main(() => [{
      name: "negative",
      source: "export function run(x: number, y: number) { return observe(x * y); }",
      batches: [{ calls: ["[2,3]", '[2,"4"]', "[3,4]"], nativePrefix: 3, execution: "native" }],
    }]);
  `);
  const result = spawnSync(process.execPath, [script], { env: { ...process.env, TMPDIR: dir }, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /default batch call 2 expected entry execution "native"/);
  const failure = fs.readdirSync(dir).find(name => name.startsWith("tl-diff-"));
  const report = JSON.parse(fs.readFileSync(path.join(dir, failure, "failure.json")));
  assert.equal(report.phase, "recovery default");
  assert.equal(report.batchIndex, 0);
  assert.equal(report.replay, `${process.execPath} ${script} --case negative --seed 73041`);
  for (const profile of ["default", "compat"]) {
    const trace = parseTrace(report.traces[profile], 3, profile);
    checkRecovery(trace, { nativePrefix: 3, execution: ["native", invocation(1), "native"] });
    assert.throws(() => checkRecovery(trace, report.batch), /batch call 2/);
  }
});

test("differential shards partition a seed without changing programs or splitting batches", () => {
  const all = programs(123);
  const shards = Array.from({ length: 5 }, (_, i) => shardPrograms(all, `${i + 1}/5`));
  assert.deepEqual(shardPrograms(all, "1/1"), all);
  assert.deepEqual(shards.flat().sort((a, b) => a.name.localeCompare(b.name)),
                   all.toSorted((a, b) => a.name.localeCompare(b.name)));
  for (const bad of ["0/2", "3/2", "2/0", "1.5/2", "1", "1/10000"])
    assert.throws(() => shardPrograms(all, bad), /--shard/);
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
