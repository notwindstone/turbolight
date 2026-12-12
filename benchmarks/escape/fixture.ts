interface Pair {
  x: number;
  y: number;
}

export function score(pair: Pair) {
  return pair.x * 0.99999 + pair.y;
}

export function run(n: number, delta: number) {
  let total = 45;
  for (let i = 0; i < n; i++) {
    const pair = { x: total, y: delta };
    total = score(pair);
  }
  return total;
}
