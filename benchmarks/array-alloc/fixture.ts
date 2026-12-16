export let latest: Float64Array;

export function run(n: number, delta: number) {
  latest = new Float64Array(n);
  return latest.length + latest[n - 1];
}
