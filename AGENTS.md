# What is Turbolight

This is a project aimed at creating an Ahead-of-Time (AOT) compiler of a strict JavaScript
into machine code via feeding TypeScript types (for example (you can think up the design yourself,
this is just an idea of mine that you can potentially disregard if not optimal): primitives;
`object/Record/(unions of objects)` as dictionary-mode objects; unambiguous `{ key: value; ... }`
types as shapes) to the higest tier of Just-in-Time (JIT) compiler of V8, a JavaScript engine.

Use TypeScript types as speculation; any wrongly-speculated code falls back to the baseline
interpreter of V8.

# Rules

- Focus on the performance of the produced machine code.
- Compare the performance of the produced machine code with the performance of the same
  JavaScript/TypeScript input code for latest Bun and Node.js.
- Design and code everything via sending messages to a Gemini 4 Neon session in foreground.
  After finishing a major task, switch to a new session of Gemini 4 Neon.
  You act as a supervisor.
- Consider the project being long-term.
- Take your time.
