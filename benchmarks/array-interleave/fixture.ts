const input = new Float64Array(524288);
const output = new Float64Array(262144);
for (let index = 0; index < input.length; ++index) input[index] = index % 17;

export function run(n: number, delta: number) {
  if (n === 0) {
    let checksum = 0;
    for (let index = 0; index < output.length; ++index) checksum += output[index];
    return checksum;
  }
  for (let index = 0; index < n; ++index) {
    output[index] = input[2 * index] + input[2 * index + 1];
  }
  return output[n - 1];
}
