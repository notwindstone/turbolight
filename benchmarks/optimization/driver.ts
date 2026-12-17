import { run } from "./fixture";
const rows: number[][] = [];
for (let i = 2; i < process.argv.length; i += 2) {
  const n = Number(process.argv[i]);
  const delta = Number(process.argv[i + 1]);
  const start = performance.now();
  const result = run(n, delta);
  rows.push([performance.now() - start, result]);
}
console.log(JSON.stringify(rows));
