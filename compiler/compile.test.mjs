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
