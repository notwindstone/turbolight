const left = new Float64Array(4096);
const right = new Float64Array(4096);
const output = new Float64Array(4096);
for (let index = 0; index < left.length; ++index) {
  left[index] = index % 17;
  right[index] = index % 13;
}

export function run(n: number, delta: number) {
  if (n === 0) {
    let checksum = 0;
    for (let index = 0; index < output.length; ++index) checksum += output[index];
    return checksum;
  }
  for (let row = 0; row < n; ++row) {
    for (let inner = 0; inner < n; ++inner) {
      const value = left[row * n + inner];
      for (let col = 0; col < n; ++col) output[row * n + col] += value * right[inner * n + col];
    }
  }
  return output[n * n - 1];
}
