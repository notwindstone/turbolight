export function run(n: number, delta: number) {
  const Left = Float32Array;
  const Right = Float64Array;
  const left = new Left(n);
  const right = new Right(n);
  for (let index = 0; index < n; ++index) {
    left[index] = index * delta;
    right[index] = index + delta;
  }
  let total = 0;
  for (let index = 0; index < n; ++index) total += left[index] * right[index];
  return total;
}
