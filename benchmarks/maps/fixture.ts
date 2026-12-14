export function run(n: number, delta: number) {
  const lookup = new Map<number, number>();
  for (let i = 0; i < n; ++i) lookup.set(i, i * delta);
  let total = 0;
  for (let i = n - 1; i >= 0; --i) total += lookup.get(i)!;
  return total;
}
