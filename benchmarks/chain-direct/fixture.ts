import { lengthSquared } from "./geometry";

export function run(n: number, delta: number) {
  let total = 0;
  for (let i = 0; i < n; i++) total += lengthSquared(i & 255, delta);
  return total;
}
