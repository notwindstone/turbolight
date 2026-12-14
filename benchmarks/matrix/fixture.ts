export function run(n: number, delta: number) {
  const a = new Float64Array(n * n);
  const b = new Float64Array(n * n);
  const c = new Float64Array(n * n);
  for (let i = 0; i < n * n; ++i) {
    a[i] = (i % 17) * delta;
    b[i] = i % 13;
  }
  for (let i = 0; i < n; ++i) {
    for (let k = 0; k < n; ++k) {
      const x = a[i * n + k];
      for (let j = 0; j < n; ++j) c[i * n + j] += x * b[k * n + j];
    }
  }
  let total = 0;
  for (let i = 0; i < n * n; ++i) total += c[i];
  return total;
}
