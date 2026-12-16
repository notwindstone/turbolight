const output = new Float64Array(262144);

export function run(n: number, delta: number) {
  if (n === 0) {
    let checksum = 0;
    for (let index = 0; index < output.length; ++index) checksum += output[index];
    return checksum;
  }
  for (let index = n - 1; index >= 0; --index) output[index] = index * delta;
  return output[n - 1];
}
