import { norm2 as lengthSquared } from "./index";

export function run(n: number, delta: number) {
  let total = 0;
  for (let i = 0; i < n; i++) total += lengthSquared(i & 255, delta);
  return total;
}
