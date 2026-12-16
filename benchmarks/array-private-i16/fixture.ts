export function run(n: number, delta: number) {
  const values = new Int16Array(n);
  for (let index = 0; index < n; ++index) values[index] = index;
  let total = 0;
  for (let index = 0; index < n; ++index) total += values[index] * delta;
  return total;
}
