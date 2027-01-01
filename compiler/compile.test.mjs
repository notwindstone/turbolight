import assert from "node:assert/strict";
import test from "node:test";
import { parseCli } from "./compile.ts";

test("parseCli handles module mode, factory mode, flags and host overrides", () => {
  const mod = parseCli(["--explain", "--no-inline", "app.ts", "--module", "run,helper", "[]", "out"], {});
  assert.equal(mod.direct, true);
  assert.equal(mod.factory, "--module");
  assert.deepEqual(mod.names, ["run", "helper"]);
  assert.equal(mod.frozen, true);
  assert.equal(mod.explain, true);
  assert.equal(mod.privateBuffers, true);
  const args = ["app.ts", "--module", "run", "[]", "out"];
  assert.equal(parseCli(["--no-private-buffers", ...args]).privateBuffers, false);
  assert.throws(() => parseCli(["--no-private-buffers", "--private-buffers", ...args]), /Conflicting/);
  assert.equal(mod.inline, false);
  assert.equal(mod.unboxed, true);
  assert.match(mod.host, /v8\/out\/x64\.release\/runtime\/tlcompile$/);

  const envHost = parseCli(["app.ts", "make", "run", "[1]", "out"], { TURBOLIGHT_COMPILE_HOST: "/custom/tlcompile" });
  assert.equal(envHost.direct, false);
  assert.equal(envHost.host, "/custom/tlcompile");

  const flagHost = parseCli(["--host", "/flag/tlcompile", "--compat", "app.ts", "make", "run", "[1]", "out"], {
    TURBOLIGHT_COMPILE_HOST: "/custom/tlcompile",
  });
  assert.equal(flagHost.host, "/flag/tlcompile");
  assert.equal(flagHost.frozen, false);
});

test("parseCli rejects conflicting flags, unknown flags and invalid arguments", () => {
  assert.throws(() => parseCli(["--compat", "--frozen-intrinsics", "a.ts", "--module", "run", "[]", "out"]),
    /Conflicting intrinsics/);
  assert.throws(() => parseCli(["--unboxed-calls", "--no-unboxed-calls", "a.ts", "--module", "run", "[]", "out"]),
    /Conflicting scalar/);
  assert.throws(() => parseCli(["--unknown-flag", "a.ts", "--module", "run", "[]", "out"]));
  assert.throws(() => parseCli(["a.ts", "--module", "run", "[1]", "out"]), /Module mode requires \[\]/);
  assert.throws(() => parseCli(["a.ts", "--module", "run,run", "[]", "out"]), /unique function names/);
});

test("an edited compiler input or damaged bundle selects the source driver", async t => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createHash } = await import("node:crypto");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-bundle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(new URL("./bundle.mjs", import.meta.url), path.join(dir, "bundle.mjs"));
  const { currentDriver } = await import(path.join(dir, "bundle.mjs"));
  assert.equal(currentDriver(), "./compile.ts");
  const file = path.join(dir, "driver.mjs");
  const inputs = ["input.ts"];
  const code = "export const n = 1;";
  const digest = createHash("sha256").update(code).update(JSON.stringify(["input.ts", 1])).update("1").digest("hex");
  fs.writeFileSync(file, "//" + JSON.stringify({ inputs, digest }) + "\n" + code);
  const source = path.join(dir, inputs[0]);
  fs.writeFileSync(source, "1");
  assert.equal(currentDriver(), "./driver.mjs");
  fs.writeFileSync(source, "2");
  assert.equal(currentDriver(), "./compile.ts");
  fs.writeFileSync(source, "1");
  const valid = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, "!!" + valid.slice(2));
  assert.equal(currentDriver(), "./compile.ts");
  fs.writeFileSync(file, valid + "!");
  assert.equal(currentDriver(), "./compile.ts");
});
