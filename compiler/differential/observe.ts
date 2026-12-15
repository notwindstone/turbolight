// Each fixture selects the *observable* primitives, including alias tests,
// hole presence and exception names. The runner prints one string per call.
// No engine-specific Error messages, JSON conversion of NaN or signed-zero loss.
export const observe = (...values: unknown[]) => {
  return JSON.stringify(values.map(value => {
    const kind = typeof value;
    if (value === null) return ["null"];
    if (kind === "object" || kind === "function" || kind === "symbol")
      throw new TypeError("Select primitive observations");
    return [kind, Object.is(value, -0) ? "-0" : String(value)];
  }));
};
