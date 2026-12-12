// Build-only script executed by mksnapshot after feature installation.
(() => {
  "use strict";
  const roots = [
    "Object", "Function", "Array", "Number", "String", "Boolean",
    "Symbol", "BigInt", "Date", "RegExp", "Math", "JSON", "Reflect",
    "Proxy", "Promise", "Map", "Set", "WeakMap", "WeakSet", "WeakRef",
    "FinalizationRegistry", "ArrayBuffer", "SharedArrayBuffer", "Atomics",
    "DataView", "Int8Array", "Int16Array", "Int32Array", "Uint8Array",
    "Uint8ClampedArray", "Uint16Array", "Uint32Array", "Float16Array",
    "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
    "Error", "AggregateError", "EvalError", "RangeError", "ReferenceError",
    "SyntaxError", "TypeError", "URIError", "SuppressedError",
    "DisposableStack", "AsyncDisposableStack", "Iterator", "AsyncIterator",
    "Intl", "Temporal", "eval", "isFinite", "isNaN", "parseInt",
    "parseFloat", "decodeURI", "decodeURIComponent", "encodeURI",
    "encodeURIComponent", "escape", "unescape"
  ];
  const seen = new Set();
  function lock(value) {
    if (value === null || (typeof value !== "object" &&
        typeof value !== "function") || seen.has(value)) return;
    seen.add(value);
    lock(Object.getPrototypeOf(value));
    for (const key of Reflect.ownKeys(value)) {
      const d = Object.getOwnPropertyDescriptor(value, key);
      if ("value" in d) {
        lock(d.value);
      } else {
        lock(d.get);
        lock(d.set);
      }
    }
    Object.freeze(value);
  }
  for (const key of roots) {
    const d = Object.getOwnPropertyDescriptor(globalThis, key);
    if (!d) continue;
    const value = globalThis[key];
    lock(value);
    Object.defineProperty(globalThis, key, {
      value, writable: false, configurable: false, enumerable: d.enumerable
    });
  }
  for (const sample of [function*(){}, async function(){}, async function*(){},
       [][Symbol.iterator](), ""[Symbol.iterator](), new Set().values(),
       new Map().entries(), "".matchAll(/x/g)]) {
    lock(Object.getPrototypeOf(sample));
  }
})();
