import assert from "node:assert/strict";
import test from "node:test";
import { checkRecovery, invocation, parseTrace } from "./recovery.mjs";

const load = "intrinsics=frozen freeze_us=0\nload_us=2 native=1\n";
const exit = 'deopt=deopt-eager function=run exit=1 input=1 reason="not a Number or Oddball" ' +
  'resume=ignition offset=2 recovery=invocation call=2 owner=entry\n';
const call = (id, count, native = 1, dispatch = "turbofan") =>
  `call=${id} dispatch=${dispatch} deopts=${count}\nyoung_bytes=0\n` +
  `call_ns=7 native=${native} feedback=0 unchanged=1\n`;
const trace = load + call(1, 0) + exit + call(2, 1) + call(3, 0);

test("entry attachment, actual exits and dispatch are independent observations", () => {
  const retained = parseTrace(trace, 3, "default");
  const execution = ["native", invocation(1), "native"];
  checkRecovery(retained, { nativePrefix: 3 });
  checkRecovery(retained, { nativePrefix: 3, execution });
  for (const wrong of ["native", "generic", invocation(0), { recovery: "v8" }])
    assert.throws(() => checkRecovery(retained,
      { nativePrefix: 3, execution: execution.with(1, wrong) }), /default batch call 2/);
  const retired = parseTrace(load + call(1, 0) + exit + call(2, 1, 0) + call(3, 0, 0, "ignition"), 3);
  checkRecovery(retired, { attached: [true, false, false], execution: execution.with(2, "ignition") });
  assert.throws(() => checkRecovery(retired, { attached: [true, true, false] }), /batch call 2/);
  assert.throws(() => checkRecovery(retired, { nativePrefix: 2 }), /lost native entry on batch call 2/);
  assert.throws(() => checkRecovery(retired, { nativePrefix: 1, execution }), /batch call 3/);
  assert.throws(() => checkRecovery(retained, { nativePrefix: 4 }), /Invalid native prefix/);
  assert.throws(() => checkRecovery(retained, { nativePrefix: 3, executions: "native" }),
    /Unknown recovery assertion executions/);
  assert.throws(() => checkRecovery(retained, { nativePrefix: 3, execution: ["native"] }), /3 execution/);
});

test("generic execution needs positive dispatch evidence on the claimed call", () => {
  const generic = { nativePrefix: 3, execution: ["native", invocation(1), "generic"] };
  const again = exit.replace("call=2", "call=3");
  const prefix = load + call(1, 0) + exit + call(2, 1);
  // Only a synthetic trace can provide this evidence until M4.
  checkRecovery(parseTrace(prefix + call(3, 0, 1, "generic"), 3), generic);
  for (const last of [call(3, 0), again + call(3, 1), again + call(3, 1, 1, "generic")])
    assert.throws(() => checkRecovery(parseTrace(prefix + last, 3), generic), /batch call 3/);
});

test("helper identity, order and multiplicity are checked within each call", () => {
  const helper = exit.replace("owner=entry", "owner=helper");
  const other = helper.replace("function=run", "function=other");
  const outside = exit.replace("call=2 owner=entry", "call=0 owner=outside");
  const parsed = parseTrace(outside + load + call(1, 0) + outside + helper + other + call(2, 2), 2);
  assert.equal(parsed.outside.length, 2);
  const helpers = [{ name: "run", ...invocation(1) }, { name: "other", ...invocation(1) }];
  const expected = { nativePrefix: 2, execution: "native" };
  checkRecovery(parsed, { ...expected, helpers: [[], helpers] });
  for (const wrong of [[helpers, []], [[], helpers.toReversed()], [[], helpers.slice(0, 1)]])
    assert.throws(() => checkRecovery(parsed, { ...expected, helpers: wrong }), /helper exits/);
  assert.throws(() => checkRecovery(parsed, { ...expected, execution: ["native", invocation(1)] }),
    /expected entry execution/);
});

test("traces reject missing, malformed, misattributed and incomplete evidence", () => {
  assert.throws(() => parseTrace(trace, 3, "compat"));
  assert.throws(() => parseTrace(trace, 2));
  for (const bad of [
    trace.replace("native=1", "native=0"), trace.replace("unchanged=1", "unchanged=0"),
    trace.replace("feedback=0", "feedback=1"), trace.replace("call=1", "call=2"),
    trace.replace("call=2", "call=3"), trace.replace("deopts=1", "deopts=0"),
    trace.replace("owner=entry", "owner=outside"), trace.replace("resume=ignition", "resume=other"),
    trace.replace("input=1", "input=-1"), trace.replace("exit=1", "exit=-1"),
    trace.replace("not a Number or Oddball", "wrong map"), trace.replace("offset=2", "offset=-1"),
    trace.replace("input=1", "input=65536"), trace.replace("exit=1", "exit=65536"),
    trace.replace("deopt-eager", "deopt-lazy"), trace.replace("resume=ignition", "resume=continuation"),
    trace.replace(exit + call(2, 1), call(2, 0).replace("young_bytes=0\n", exit)),
    trace.replace(exit, ""), trace.replace(exit, exit + exit), trace + exit,
    trace.replace(/^call=.*\n/gm, ""), trace.replace(/^call_ns=.*\n/m, ""),
    trace + call(4, 0), trace + "call=4 dispatch=turbofan deopts=0\n", load + trace,
  ]) assert.throws(() => parseTrace(bad, 3), /Invalid trace/, bad);
});
