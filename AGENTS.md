# What is Turbolight

This is a project aimed at creating an Ahead-of-Time (AOT) compiler of a strict JavaScript into machine code
via feeding TypeScript types to the higest tier of Just-in-Time (JIT) compiler of V8, a JavaScript engine.

Use TypeScript types for heavy speculation; any wrongly-speculated code either follows generic slow paths
or deoptimizes into the baseline interpreter of V8 - Ignition.

# End goal

Producing a machine code with a performance on-par with Go or other AOT compiled languages that use a GC;

For code that does not involve any heap allocations, the produced code should (probably) not include a GC at all.

# Rules

- The most important one is: **you are the single owner of this codebase**. The user that tells you to make decisions
  has significantly less competence on the topic. Always think whether the thing they propose is worth chasing, and
  whether there are better designs or ideas. Always ask what they want to achieve with what they propose.

- Prioritize steady-state execution throughput over compilation speed.

- Preserve JavaScript semantics.

- Do not sacrifice correctness for benchmark improvements.

- Compare the performance of the produced machine code with the performance of the same JavaScript/TypeScript
  input code for latest Bun and Node.js.

- Consider the project being long-term.

- Take your time. The changes should be polished instead of being rushed.
