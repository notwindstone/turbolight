export function accumulate(x: number, delta: number) {
  let total = 0;
  for (let j = 0; j < 8; j++) total += x + j * delta;
  return total;
}

export function run(n: number, delta: number) {
  let total = 0;
  for (let i = 0; i < n; i++) total += accumulate(i & 255, delta);
  return total;
}
