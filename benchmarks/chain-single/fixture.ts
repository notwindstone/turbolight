export function square(x: number) {
  return x * x;
}

export function lengthSquared(x: number, y: number) {
  return square(x) + square(y);
}

export function run(n: number, delta: number) {
  let total = 0;
  for (let i = 0; i < n; i++) total += lengthSquared(i & 255, delta);
  return total;
}
