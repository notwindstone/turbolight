export let latest: Float64Array;

export function run(n: number, delta: number) {
  latest = new Float64Array(n);
  for (let index = 0; index < n; index += 512) latest[index] = index + delta;
  return latest.length + latest[0] + latest[n - 1];
}
