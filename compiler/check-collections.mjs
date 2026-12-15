// Run separately from the unit suite. Requires a built runtime and Bun.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const bun = path.join(root, "tools/bun-linux-x64/bun");
const runner = path.join(root, "scripts/run_image.sh");
const compiler = path.join(root, "compiler/compile.mjs");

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
const numeric = ["[[]]", "[[0]]", "[[-0]]", "[[1,2,-3]]", "[[1.5,-2,3.75]]", "[[1e308,-1e308,0.5]]"];
let seed = 73041;
function random() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
}
for (let i = 0; i < 32; ++i) {
  const values = [0, 1, -1, 2 ** 31, 2 ** 45, -3.25, 4.75, random() * 1e7];
  const xs = Array.from({ length: 1 + Math.floor(random() * 20) },
    () => values[Math.floor(random() * values.length)]);
  numeric.push(JSON.stringify([xs]));
}
const mismatches = ['[[1,2,null,3]]', '[[1,2,"4"]]', '[[true,false]]', '[[{},2]]', '[[[3],1]]'];
const batches = [numeric, ...mismatches.map(input => [input])];
const inputs = batches.flat();

function check(dir, expression) {
  const source = path.join(dir, "pipeline.ts");
  fs.writeFileSync(source, `export function run(xs: number[]) {
    const result = ${expression};
    return Object.is(result, -0) ? "-0" : String(result);
  }`);
  const options = { cwd: dir, encoding: "utf8" };
  function compare(name, output) {
    const lines = output.trimEnd().split("\n");
    assert.equal(lines.length, inputs.length, name);
    inputs.forEach((input, i) => assert.equal(lines[i], expected[i], `${name} ${input} ${expression}`));
  }
  let expected;
  for (const profile of ["default", "compat"]) {
    const flags = profile === "compat" ? ["--compat"] : [];
    execFileSync(process.execPath, [compiler, ...flags, source, "--module", "run", "[]", profile], options);
    const script = path.join(dir, profile, "module.mjs");
    if (profile === "default") {
      fs.writeFileSync(path.join(dir, "reference.mjs"), `
        import { run } from "./default/module.mjs";
        for (const input of ${JSON.stringify(inputs)}) console.log(run(...JSON.parse(input)));
      `);
      expected = execFileSync(process.execPath, ["reference.mjs"], options).trimEnd().split("\n");
      assert.equal(expected.length, inputs.length);
      compare("Bun", execFileSync(bun, ["reference.mjs"], options));
    } else {
      assert.equal(fs.readFileSync(script, "utf8"), fs.readFileSync(path.join(dir, "default/module.mjs"), "utf8"));
    }
    const image = path.join(dir, profile, "app.tli");
    compare(profile, batches.map(batch => execFileSync(runner, [image, ...batch], options)).join(""));
  }
}

for (const expression of pipelines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-collections-"));
  try {
    check(dir, expression);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log(`${pipelines.length * inputs.length} cases agreed across Node, Bun and both Turbolight profiles.`);
