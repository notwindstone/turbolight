export function run(n: number, delta: number) {
  const values = new Float64Array(n);
  for (let index = n - 1; index >= 0; --index) values[index] = index * delta;
  let total = 0;
  for (let index = 0; index < n; ++index) total += values[index];
  return total;
}
