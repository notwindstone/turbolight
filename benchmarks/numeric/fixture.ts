export function run(n: number, delta: number) {
  let total = 45;
  for (let i = 0; i < n; i++) total = total * 0.99999 + delta;
  return total;
}
