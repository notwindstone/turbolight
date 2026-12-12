// Both the increment and its scaled result travel through stack slots.
export function step(x: number, a: number, b: number, c: number, d: number,
                     e: number, f: number, g: number, delta: number) {
  return { scaled: x * 0.99999, b, a, d, c, f, e, g, increment: delta * 2 };
}

export function run(n: number, delta: number) {
  let total = 45;
  for (let i = 0; i < n; i++) {
    const point = step(total, 1, 2, 3, 4, 5, 6, 7, delta);
    total = point.scaled + point.increment;
  }
  return total;
}
