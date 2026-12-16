const output = new Float64Array(262144);

export function run(width: number, delta: number) {
  if (width === 0) {
    let checksum = 0;
    for (let index = 0; index < output.length; ++index) checksum += output[index];
    return checksum;
  }
  for (let row = 0; row < 16384; ++row) {
    for (let column = 0; column < width; ++column) {
      output[row * width + column] = row + column * delta;
    }
  }
  return output[16384 * width - 1];
}
