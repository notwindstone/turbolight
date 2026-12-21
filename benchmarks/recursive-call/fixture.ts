export function sum(x: number, delta: number): number {
  return x <= 0 ? delta : x + sum(x - 1, delta);
}

export function run(n: number, delta: number) {
  let total = 0;
  for (let i = 0; i < n; i++) total += sum(i & 7, delta);
  return total;
}
