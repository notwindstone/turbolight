const output = new Float64Array(262144);

export function run(n: number, delta: number) {
  output.fill(0, 0, n);
  for (let index = 0; index < n; ++index) output[index] = index * delta;
  let total = 0;
  for (let index = 0; index < n; ++index) total += output[index] * 0.5;
  return total;
}
