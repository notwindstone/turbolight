import { createHash } from "node:crypto";

interface Image {
  javascript: string;
  factory: string;
  member: string;
  json: string;
  bytecode: Buffer;
  native: Buffer;
  direct?: boolean;
  frozen?: boolean;
  initializer?: Buffer;
  siblings?: { name: string; code: Buffer }[];
}

// Images target the pinned little-endian x64 V8 build. The digest catches
// accidental changes. Images contain executable code and must be trusted.
export function encodeImage({ javascript, factory, member, json, bytecode, native,
                              direct = false, frozen = false, initializer, siblings = [] }: Image) {
  const table = frozen || direct || siblings.length;
  if (siblings.length > 4095 || direct !== !!initializer ||
      new Set([member, ...siblings.map(s => s.name)]).size !== siblings.length + 1) {
    throw new Error("Invalid Turbolight function table");
  }
  const chunks: Buffer[] = [Buffer.from(frozen ? "TLIMG003" : table ? "TLIMG002" : "TLIMG001")];
  let total = 8 + 32;
  function write(section: Buffer | string) {
    const bytes = Buffer.isBuffer(section) ? section : Buffer.from(section);
    total += 4 + bytes.length;
    if (!bytes.length || total > 256 * 1024 * 1024) {
      throw new Error("Empty or oversized Turbolight image section");
    }
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    chunks.push(length, bytes);
  }
  [javascript, factory, member, json, bytecode, native].forEach(write);
  if (table) {
    chunks.push(Buffer.from([Number(direct)]));
    if (initializer) write(initializer);
    else chunks.push(Buffer.alloc(4));
    const count = Buffer.alloc(4);
    count.writeUInt32LE(siblings.length);
    chunks.push(count);
    total += direct ? 5 : 9;
    for (const { name, code } of siblings) {
      write(name);
      write(code);
    }
    if (total > 256 * 1024 * 1024) throw new Error("Oversized image");
  }
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return Buffer.concat([...chunks, hash.digest()]);
}
