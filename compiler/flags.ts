// A standalone artifact can be loaded in d8 with tiering disabled.
export const sidecarFlags = ["--no-sparkplug", "--no-maglev", "--no-turbofan"] as const;

// These affect V8's bytecode cache tag and must match the deployment runner.
export const cacheFlags = [...sidecarFlags, "--no-use-ic",
  "--no-concurrent-recompilation", "--regexp-interpret-all"] as const;

// Native emission needs source positions and synchronous optimization.
export const nativeFlags = ["--no-enable-lazy-source-positions",
  "--minimum-invocations-before-optimization=0", "--no-concurrent-recompilation"] as const;
