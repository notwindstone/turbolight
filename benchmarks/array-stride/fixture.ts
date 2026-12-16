const left = new Float64Array(262144);
for (let index = 0; index < left.length; ++index) {
  left[index] = index % 17;
}

export function run(n: number, delta: number) {
  let total = 0;
  for (let index = 0; index < n; index += 8) total += left[index];
  return total;
}
