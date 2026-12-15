// Fixed 32-bit LCG. Give each generated program its own stream so adding
// another program cannot change the inputs for an existing seed and name.
export function randomStream(seed, stream = 0) {
  let state = (seed + Math.imul(stream, 0x9e3779b9)) >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
