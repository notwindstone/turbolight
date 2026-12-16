export function run(n: number, delta: number) {
  const values = new Float64Array(n);
  for (let i = 0; i < n; ++i) values[i] = i * delta;
  for (let i = 0; i < n; ++i) {
    const x = values[i];
    values[i] = (x * x - x) * delta;
  }
  let total = 0;
  for (let i = 0; i < n; ++i) total += values[i];
  return total;
}
