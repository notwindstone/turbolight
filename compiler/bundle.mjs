// Build the compiler itself once. Each invocation still creates a new
// TypeScript program and runs both V8 compilation stages on the inputs.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const directory = import.meta.dirname;
const driver = path.join(directory, "driver.mjs");

function fingerprint(inputs, code, read = fs.readFileSync) {
  const digest = createHash("sha256").update(code);
  for (const name of inputs) {
    const content = read(path.resolve(directory, name));
    digest.update(JSON.stringify([name, content.length])).update(content);
  }
  return digest.digest("hex");
}

// Source checkouts without Bun and edits made since the last build can
// always run the TypeScript entry directly under the pinned Node.
export function currentDriver() {
  try {
    const bytes = fs.readFileSync(driver);
    if (bytes.toString("utf8", 0, 2) !== "//") return "./compile.ts";
    const newline = bytes.indexOf(10);
    const { inputs, digest } = JSON.parse(bytes.toString("utf8", 2, newline));
    if (fingerprint(inputs, bytes.subarray(newline + 1)) === digest) return "./driver.mjs";
  } catch {
    // No bundle, corrupt output or an input was removed.
  }
  return "./compile.ts";
}

if (process.argv[1] === fileURLToPath(import.meta.url) && currentDriver() !== "./driver.mjs") {
  if (process.argv.includes("--check")) process.exit(1);
  process.chdir(directory);
  // Hash exactly what the bundler read. A source edit while Bun runs
  // must never certify old code against a newer input.
  const files = new Map();
  function capture(file) {
    const bytes = fs.readFileSync(file);
    files.set(file, bytes);
    return bytes;
  }
  for (const name of ["bundle.mjs", "package.json", "bun.lock", "tsconfig.json",
                      "node_modules/@jridgewell/sourcemap-codec/package.json", "node_modules/typescript/package.json"]) {
    capture(path.resolve(name));
  }
  const result = await Bun.build({
    entrypoints: ["./compile.ts"], target: "node",
    plugins: [{
      name: "compiler-inputs",
      setup(build) {
        build.onLoad({ filter: /\.(?:ts|m?js|json)$/ }, ({ path: file }) => ({
          contents: capture(file), loader: file.endsWith(".ts") ? "ts" : file.endsWith(".json") ? "json" : "js",
        }));
      },
    }],
  });
  if (!result.success) throw new AggregateError(result.logs, "Compiler bundle failed");
  const inputs = [...files.keys()].map(file => path.relative(directory, file)).sort();
  const code = (await result.outputs[0].text()).replace(/^#!.*\n/, "");
  const digest = fingerprint(inputs, code, file => files.get(file));
  if (digest !== fingerprint(inputs, code)) throw new Error("Compiler inputs changed while bundling");
  const temp = driver + "." + process.pid;
  fs.writeFileSync(temp, "//" + JSON.stringify({ inputs, digest }) + "\n" + code, { flag: "wx" });
  fs.renameSync(temp, driver);
}
