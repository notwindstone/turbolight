export function particle(x: number, y: number) {
  return { position: { x, y }, mass: x * 2 };
}

export function advance(p: ReturnType<typeof particle>) {
  return {
    position: {
      x: p.position.x < 0 ? 0 - p.position.x : p.position.x * 0.99999,
      y: p.position.y
    },
    extra: p.position.y * 3
  };
}

export function score(p: ReturnType<typeof advance>) {
  return p.position.x + p.position.y;
}

export function run(n: number, delta: number) {
  let total = 45;
  for (let i = 0; i < n; i++) {
    total = score(advance(particle(total, delta)));
  }
  return total;
}
