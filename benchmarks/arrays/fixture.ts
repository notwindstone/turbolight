export function run(n: number, delta: number) {
  const values = new Float64Array(n);
  for (let i = 0; i < n; ++i) values[i] = i * delta;
  let total = 0;
  for (let i = 0; i < n; ++i) total += values[i] * 0.5;
  return total;
}
