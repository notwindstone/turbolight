// The initializer runs once. Each iteration crosses a function boundary.
let bias = 0;
for (let i = 0; i < 10; i++) bias += i;

export function step(x: number, delta: number) {
  return x * 0.99999 + delta;
}

export function run(n: number, delta: number) {
  let sum = bias;
  for (let i = 0; i < n; i++) sum = step(sum, delta);
  return sum;
}
