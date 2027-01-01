// The release runner reports the dispatch tier before a call, all deopts
// during it, then whether native code remains attached after settlement.
// Only the last observation is the differential runner's nativePrefix.
const eventPattern = /^deopt=(deopt-eager|deopt-lazy|deopt-lazy-after-fastcall) function=(.*) exit=(-?\d+) input=(-?\d+) reason="([^"]*)" resume=(ignition|continuation) offset=(-?\d+) recovery=(invocation|coordinated|v8) call=(\d+) owner=(entry|helper|outside)$/;

// The installed InputGuard stores two uint16_t fields. Only these eager
// numeric checks can supply a verified argument, even on a coordinated exit.
const inputReasons = new Set(["not a Number", "not a heap number", "not a Number or Oddball"]);

export function parseTrace(stderr, count, profile) {
  const calls = [], outside = [];
  let mode, loadUs, current;
  let events = [];
  function invalid(line) {
    throw new Error(`Invalid trace at call ${calls.length + 1} of ${count}: ${line}`);
  }
  for (const line of stderr.split("\n")) {
    if (line.startsWith("intrinsics=")) {
      const match = /^intrinsics=(frozen|compatible) freeze_us=0$/.exec(line);
      if (!match || mode) invalid(line);
      mode = match[1] === "frozen" ? "default" : "compat";
      if (profile !== undefined && profile !== mode) invalid(line);
    } else if (line.startsWith("load_us=")) {
      const match = /^load_us=(\d+) native=1$/.exec(line);
      if (!match || !mode || loadUs !== undefined) invalid(line);
      loadUs = Number(match[1]);
    } else if (line.startsWith("deopt=")) {
      const match = eventPattern.exec(line);
      if (!match || current) invalid(line);
      const [, kind, name, exit, input, reason, resume, offset, recovery, id, owner] = match;
      const event = { kind, name, exit: Number(exit), input: Number(input),
        reason, resume, offset: Number(offset), recovery, owner };
      if (!reason || event.input < -1 || !Number.isSafeInteger(event.exit) ||
          !Number.isSafeInteger(event.offset)) invalid(line);
      if (event.input >= 0 && (kind !== "deopt-eager" || !inputReasons.has(reason) ||
          event.input > 0xffff || event.exit < 0 || event.exit > 0xffff)) invalid(line);
      if (recovery === "invocation" && (resume !== "ignition" ||
          event.input < 0 || event.offset < 0)) invalid(line);
      if (owner === "outside") {
        if (id !== "0" || events.length) invalid(line);
        outside.push(event);
      } else {
        if (loadUs === undefined || Number(id) !== calls.length + 1) invalid(line);
        events.push(event);
      }
    } else if (line.startsWith("call=")) {
      const match = /^call=(\d+) dispatch=(turbofan|ignition|generic|other) deopts=(\d+)$/.exec(line);
      if (!match || current || loadUs === undefined || Number(match[1]) !== calls.length + 1 ||
          Number(match[3]) !== events.length || calls.length >= count) invalid(line);
      current = { dispatch: match[2], events };
      events = [];
    } else if (line.startsWith("call_ns=")) {
      const match = /^call_ns=(\d+) native=([01]) feedback=0 unchanged=1$/.exec(line);
      if (!match || !current) invalid(line);
      calls.push({ ...current, ns: Number(match[1]), attached: match[2] === "1" });
      current = undefined;
    }
  }
  if (current || events.length || calls.length !== count || !Number.isSafeInteger(loadUs))
    invalid("incomplete or unexpected calls");
  return { profile: mode, loadUs, calls, outside };
}

export function invocation(input) {
  return { recovery: "invocation", input };
}

function matches(event, expected) {
  return event && expected && typeof expected === "object" &&
    Object.keys(expected).length > 0 &&
    Object.entries(expected).every(([key, value]) => Object.hasOwn(event, key) && event[key] === value);
}

function executed(call, expected) {
  const exits = call.events.filter(e => e.owner === "entry");
  switch (expected) {
    case "native": return call.dispatch === "turbofan" && !exits.length;
    case "ignition": return call.dispatch === "ignition" && !exits.length;
    // Reserved for a positive marker from generic dispatch in M4.
    case "generic": return call.dispatch === "generic" && !exits.length;
    default: return call.dispatch === "turbofan" && exits.length === 1 && matches(exits[0], expected);
  }
}

// An execution assertion concerns the entry only, including recursive
// activations of that same function. Specify helpers to check their exits
// independently, in order, including calls with no helper exits.
export function checkRecovery({ calls, profile }, expected) {
  for (const key of Object.keys(expected)) {
    if (!["calls", "nativePrefix", "attached", "execution", "helpers"].includes(key))
      throw new Error(`Unknown recovery assertion ${key}`);
  }
  let { nativePrefix, attached, execution, helpers } = expected;
  if (attached !== undefined && nativePrefix === undefined) nativePrefix = 0;
  if (!Number.isInteger(nativePrefix) || nativePrefix < 0 || nativePrefix > calls.length)
    throw new Error(`Invalid native prefix ${nativePrefix} for ${calls.length} calls`);
  if (execution === "native") execution = Array(calls.length).fill("native");
  for (const [label, expected] of Object.entries({ attached, execution, helpers })) {
    if (expected !== undefined && (!Array.isArray(expected) || expected.length !== calls.length))
      throw new Error(`Expected ${calls.length} ${label} assertions in ${profile}`);
  }
  for (const [i, call] of calls.entries()) {
    function fail(label, expected) {
      throw new Error(`${profile} batch call ${i + 1} expected ${label} ${JSON.stringify(expected)}, observed ${JSON.stringify(call)}`);
    }
    if (i < nativePrefix && !call.attached)
      throw new Error(`${profile} lost native entry on batch call ${i + 1}`);
    if (attached && call.attached !== attached[i]) fail("post-call attachment", attached[i]);
    if (execution && !executed(call, execution[i])) fail("entry execution", execution[i]);
    if (helpers) {
      const want = helpers[i];
      const actual = call.events.filter(e => e.owner === "helper");
      if (!Array.isArray(want) || actual.length !== want.length ||
          !actual.every((event, j) => matches(event, want[j]))) fail("helper exits", want);
    }
  }
}
