export function particle(x: number, delta: number) {
  return {
    position: { x: x * 0.99999, y: delta },
    velocity: { x: 1, y: 2 },
    active: true
  };
}

export function run(n: number, delta: number) {
  let total = 45;
  for (let i = 0; i < n; i++) {
    const p = particle(total, delta);
    total = p.position.x + p.position.y;
  }
  return total;
}
