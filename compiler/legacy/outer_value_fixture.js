"use strict";

function makeOuterValueFixture(initial) {
  const outer = { value: 0.5 };
  outer.value = initial;

  function run(iterations, delta) {
    let total = 0.0;
    for (let i = 0; i < iterations; i = i + 1) {
      const current = outer.value;
      const next = current * 0.999 + delta;
      outer.value = next;
      total = total + next;
    }
    return total;
  }

  return { outer, run };
}

if (typeof globalThis !== "undefined") {
  globalThis.makeOuterValueFixture = makeOuterValueFixture;
}
