"use strict";

export interface OuterState {
  value: number;
}

export interface OuterValueFixture {
  outer: OuterState;
  run: (iterations: number, delta: number) => number;
}

/**
 * Focused minimal fixture for captured mutable outer.value read + write
 * without the unrelated cold inner object literal.
 */
export function makeOuterValueFixture(initial: number): OuterValueFixture {
  const outer: OuterState = { value: 0.5 };
  outer.value = initial;

  function run(iterations: number, delta: number): number {
    let total: number = 0.0;
    for (let i: number = 0; i < iterations; i = i + 1) {
      const current: number = outer.value;
      const next: number = current * 0.999 + delta;
      outer.value = next;
      total = total + next;
    }
    return total;
  }

  return { outer, run };
}
