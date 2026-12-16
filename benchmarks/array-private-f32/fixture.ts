export function run(n: number, delta: number) {
  const values = new Float32Array(n);
  for (let index = 0; index < n; ++index) values[index] = index * delta;
  let total = 0;
  for (let index = 0; index < n; ++index) total += values[index] * 0.5;
  return total;
}
