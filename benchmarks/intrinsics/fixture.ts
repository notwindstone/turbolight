// Exercise frozen global and method loads inside the measured loop.
export function run(n: number, delta: number) {
  let total = 0;
  for (let i = 0; i < n; i++) total += Math.sqrt(i + delta);
  return total;
}
