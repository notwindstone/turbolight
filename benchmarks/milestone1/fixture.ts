"use strict";

export interface OuterState {
  value: number;
}

interface InnerPair {
  x: number;
  y: number;
}

export interface MilestoneFixture {
  outer: OuterState;
  run: (iterations: number, delta: number) => number;
}

/**
 * Milestone 1 fixture:
 * - Captures a mutable outer object (`outer`) whose numeric field (`value`)
 *   is initialized as a non-Smi float64 and mutated immediately so its map
 *   uses V8's specialized mutable Double field (internal mutable HeapNumber).
 * - Allocates a strictly local, non-escaping inner object (`inner`) inside
 *   the hot loop so top-tier V8 scalar replacement / escape analysis can
 *   eliminate the allocation completely and perform unboxed float64 math.
 */
export function makeMilestoneFixture(initial: number): MilestoneFixture {
  const outer: OuterState = { value: 0.5 };
  outer.value = initial;

  function run(iterations: number, delta: number): number {
    let total: number = 0.0;
    for (let i: number = 0; i < iterations; i = i + 1) {
      const current: number = outer.value;
      const inner: InnerPair = {
        x: current * 0.999 + delta,
        y: (current - delta) * 0.25,
      };
      const next: number = inner.x - inner.y * 0.125;
      outer.value = next;
      total = total + next;
    }
    return total;
  }

  return { outer, run };
}
