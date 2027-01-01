import assert from "node:assert/strict";
import test from "node:test";
import { encodeLayout, predictLayouts, selectLayout } from "./layouts.ts";

function candidates(count, changeLast = {}) {
  const layouts = new Map();
  for (let i = 0; i < count; i++) {
    const layout = { names: ["x", "p" + i], reps: "DD", ...(i === count - 1 && changeLast) };
    layouts.set(encodeLayout(layout.names, layout.reps), layout);
  }
  return layouts;
}

test("layout policy counts distinct maps and checks offset and storage above four", () => {
  const select = (n, last) => {
    const maps = candidates(n, last);
    return selectLayout(new Map([["a", maps], ["b", maps]]), [{ key: "a" }, { key: "b" }], "x");
  };
  assert.equal(select(4, { reps: "TD" }).prediction, "Tagged");
  assert.equal(select(4, { names: ["y", "x"] }).prediction, "Double");
  assert.equal(select(5, { names: ["y", "x"] }), undefined);
  assert.equal(select(5, { reps: "TD" }), undefined);
  assert.equal(select(5, { reps: "DT" }).prediction, "Double");
  assert.equal(select(64).shape.split(";").length, 64);
  assert.equal(select(65), undefined);
  assert.equal(select(1, { names: ["y", "z"] }), undefined);
});

test("layout selection prefers declared producers and requires coverage of every union arm", () => {
  const producers = new Map([["decl", candidates(1)], ["struct", candidates(1, { reps: "TD" })]]);
  const named = { key: "decl", structural: () => assert.fail("redundant structural query") };
  const inferred = { key: "other", structural: () => "struct" };
  assert.deepEqual(selectLayout(producers, [named], "x"), { shape: "x,p0", prediction: "Double" });
  assert.deepEqual(selectLayout(producers, [named, inferred], "x"),
    { shape: "x,p0;x,p0|TD", prediction: "Tagged" });
  assert.equal(selectLayout(producers, [named, { key: "unknown" }], "x"), undefined);
});

test("only publishing parameters connect an inferred producer to a declared reader", () => {
  const object = { id: 0, shape: 0, fields: [0], effects: ["publish"],
    uses: [{ op: "argument", target: "relay", parameter: 1 }, { op: "argument", target: "relay", parameter: 0 }] };
  const producer = { ir: { virtualObjects: { shapes: [{ keys: ["x"] }], objects: [object],
    values: [{ type: "number" }] } }, receivers: new Map(), contextualKeys: new Map() };
  const read = { kind: "load", key: "x", prediction: null };
  const unrelated = { ...read };
  const consumer = { ir: { virtualObjects: { objects: [] } }, contextualKeys: new Map(),
    receivers: new Map([[read, [{ key: "decl:published" }]], [unrelated, [{ key: "decl:unused" }]]]) };
  const parameters = new Map([["relay", {
    fn: { parameters: [{ effects: ["unknown-path"] }, { effects: ["publish"] }] },
    key(index) {
      assert.equal(index, 1);
      return "decl:published";
    },
  }]]);
  predictLayouts([consumer, producer], parameters);
  assert.equal(read.receiverShape, "x;x|T");
  assert.equal(read.prediction, "Tagged");
  assert.equal(unrelated.receiverShape, undefined);
  assert.equal(unrelated.prediction, null);
});
