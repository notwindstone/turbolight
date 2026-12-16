export let published = 0;

export function run(n: number, delta: number) {
  const values = new Float64Array(n);
  for (let index = 0; index < n; ++index) values[index] = index * delta;
  let total = 0;
  for (let index = 0; index < n; ++index) total += values[index];
  published = total;
  return total;
}
