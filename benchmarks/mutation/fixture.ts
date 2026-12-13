export function particle(x: number, y: number) {
  return { position: { x, y } };
}

export function advance(p: ReturnType<typeof particle>) {
  const pos = p.position;
  pos.x *= 0.99999;
  pos.x += pos.y;
  return p;
}

export function run(n: number, delta: number) {
  let total = 45;
  for (let i = 0; i < n; i++) {
    const p = particle(total, delta);
    const alias = p;
    advance(p);
    total = alias.position.x;
  }
  return total;
}
