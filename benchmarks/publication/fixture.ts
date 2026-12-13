type Point = { x: number, y: number };
let saved: Point | undefined;

export function publish(p: Point) {
  saved = p;
  p.x += 1;
}

export function run(n: number, delta: number) {
  let total = 45;
  for (let i = 0; i < n; i++) {
    const p = { x: total * 0.99999, y: delta };
    const alias = p;
    if (i < 1) publish(p);
    if (i < 2) publish(alias);
    total = p.x + alias.y;
  }
  return total + (saved ? saved.x : 0);
}
