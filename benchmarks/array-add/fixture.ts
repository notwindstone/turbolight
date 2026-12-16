const left = new Float64Array(262144);
const right = new Float64Array(262144);
const output = new Float64Array(262144);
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
  for (let index = 0; index < n; ++index) output[index] = left[index] + right[index];
  return output[n - 1];
}
