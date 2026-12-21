export function read(input: Float64Array, index: number) {
  return input[index & 255];
}

export function run(n: number, delta: number) {
  const values = new Float64Array(256);
  for (let i = 0; i < 256; i++) values[i] = i * delta;
  let total = 0;
  for (let i = 0; i < n; i++) total += read(values, i);
  return total;
}
