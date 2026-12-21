export function offset(x: number, y: number) { return x + y; }

export function replace() {
  // @ts-expect-error JS permits reassignment of the exported declaration.
  offset = (x: number, y: number) => x - y;
}

export function run(n: number, delta: number) {
  let total = 0;
  for (let i = 0; i < n; i++) total += offset(i & 255, delta);
  return total;
}
