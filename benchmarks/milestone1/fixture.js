"use strict";

/**
 * Exact type-stripped JS equivalent of fixture.ts for d8, Node.js, and Bun.
 */
function makeMilestoneFixture(initial) {
  const outer = { value: 0.5 };
  outer.value = initial;

  function run(iterations, delta) {
    let total = 0.0;
    for (let i = 0; i < iterations; i = i + 1) {
      const current = outer.value;
      const inner = {
        x: current * 0.999 + delta,
        y: (current - delta) * 0.25,
      };
      const next = inner.x - inner.y * 0.125;
      outer.value = next;
      total = total + next;
    }
    return total;
  }

  return { outer, run };
}

if (typeof globalThis !== "undefined") {
  globalThis.makeMilestoneFixture = makeMilestoneFixture;
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = { makeMilestoneFixture };
}
