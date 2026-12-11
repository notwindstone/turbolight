import { createHash } from "node:crypto";

// TLIMG001 targets the pinned little-endian x64 V8 build. The digest catches
// accidental changes. Images contain executable code and must be trusted.
export function encodeImage({ javascript, factory, member, json, bytecode, native }) {
  const chunks = [Buffer.from("TLIMG001")];
  let total = 8 + 32;
  for (const section of [javascript, factory, member, json, bytecode, native]) {
    const bytes = Buffer.isBuffer(section) ? section : Buffer.from(section);
    total += 4 + bytes.length;
    if (!bytes.length || total > 256 * 1024 * 1024) {
      throw new Error("Empty or oversized Turbolight image section");
    }
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    chunks.push(length, bytes);
  }
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return Buffer.concat([...chunks, hash.digest()]);
}
