const input = new Float32Array(262144);
const output = new Float32Array(262144);
for (let index = 0; index < input.length; ++index) input[index] = index % 17 - 8;

export function run(n: number, delta: number) {
  if (n === 0) {
    let checksum = 0;
    for (let index = 0; index < output.length; ++index) checksum += output[index];
    return checksum;
  }
  for (let index = 0; index < n; ++index) output[index] = input[index] * delta;
  return output[n - 1];
}
