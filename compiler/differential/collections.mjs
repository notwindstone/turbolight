import { randomStream } from "./random.mjs";

// Keep each expression in its own entry so an earlier deopt cannot hide
// a bad specialization. Include both fusible and ordinary JS pipelines.
const pipelines = [
  "xs.map(x => +x + 0.125).reduce((a,b) => a - b, 0)",
  "xs.map(x => 1 / x).toReversed().reduce((a,b) => a + b, 0)",
  "xs.filter(x => x <= 0).map((x,i) => x * i + 0.25).reduce((a,b) => a + b, 1)",
  "xs.map(x => x % 3).reverse().reduce((a,b) => a * 3 + b, 1)",
  "xs.filter(x => x).map((x,i) => x / (i + 1)).filter(x => x < 1).map((x,i) => i - x).reduce((a,b) => a + b, 0)",
  "xs.filter(x => x === 0).map(x => -x).reduce((a,b) => b, 1)",
  "xs.map(x => x * x).filter(x => x >= 1).toReversed().reduce((a,b) => b / a, 1)",
  "xs.map((x,i) => x + i).reverse().reduce((a,b) => a - b, 0)",
  "xs.map(x => x > 0 ? x : 0).reduce((a,b) => a + b, 0)",
  "xs.map(x => x + 1).reduce((a,b,i) => a * i + b, 0)",
  "xs.map(function(x) { return x * 2; }).reduce((a,b) => a + b, 0)",
  "xs.map(x => x - 1).filter((x,i) => i % 2 === 0).toSorted((x,y) => x-y).reduce((a,b) => a + b, 0)",
];

// Use JSON text for the runner and both reference engines. Stringifying
// negative zero would change it before any of the engines saw it.
const edges = ["[[]]", "[[0]]", "[[-0]]", "[[1,2,-3]]", "[[1.5,-2,3.75]]", "[[1e308,-1e308,0.5]]"];

export function collections(seed) {
  const numeric = [...edges];
  const random = randomStream(seed);
  for (let i = 0; i < 32; ++i) {
    const values = [0, 1, -1, 2 ** 31, 2 ** 45, -3.25, 4.75, random() * 1e7];
    const xs = Array.from({ length: 1 + Math.floor(random() * 20) },
      () => values[Math.floor(random() * values.length)]);
    numeric.push(JSON.stringify([xs]));
  }
  const mismatches = ['[[1,2,null,3]]', '[[1,2,"4"]]', '[[true,false]]', '[[{},2]]', '[[[3],1]]'];
  // Only batch calls that must stay native. Keep speculative failures
  // isolated so an earlier fallback cannot mask a later bug.
  const batches = [
    { calls: numeric, nativePrefix: numeric.length },
    ...mismatches.map(input => ({ calls: [input], nativePrefix: 0 })),
  ];
  return pipelines.map((expression, i) => ({
    name: `collection-${i + 1}`,
    source: `export function run(xs: number[]) { return observe(${expression}); }`,
    batches,
    ...(i === 0 && { marker: "collection-fusion stages=1" }),
  }));
}
