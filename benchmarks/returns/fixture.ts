// Both inputs and results cross a non-inlined call boundary.
export function step(x: number, delta: number) {
  return { scaled: x * 0.99999, increment: delta };
}

export function run(n: number, delta: number) {
  let total = 45;
  for (let i = 0; i < n; i++) {
    const pair = step(total, delta);
    total = pair.scaled + pair.increment;
  }
  return total;
}
