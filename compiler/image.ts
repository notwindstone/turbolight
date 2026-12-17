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

export interface GraphRecord {
  name: string;
  source: string;
  bytecode: Buffer;
  requests: number[];
  initializer: Buffer;
  bodies: { slot: number; code: Buffer }[];
}

// Record zero is the entry. Edges are in V8 request order, bodies in local
// export slot order. No paths from the compiler host enter the executable.
export function encodeGraph(records: GraphRecord[], member: string, frozen: boolean) {
  const chunks: Buffer[] = [Buffer.from("TLIMG004"), Buffer.from([Number(frozen)])];
  function u32(n: number) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(n);
    chunks.push(bytes);
  }
  function section(value: Buffer | string) {
    const bytes = typeof value === "string" ? Buffer.from(value) : value;
    u32(bytes.length);
    chunks.push(bytes);
  }
  section(member);
  u32(records.length);
  for (const m of records) {
    section(m.name);
    section(m.source);
    section(m.bytecode);
    u32(m.requests.length);
    m.requests.forEach(u32);
    section(m.initializer);
    u32(m.bodies.length);
    for (const body of m.bodies) {
      u32(body.slot);
      section(body.code);
    }
  }
  if (chunks.reduce((size, chunk) => size + chunk.length, 32) > 256 * 1024 * 1024)
    throw new Error("Oversized image");
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return Buffer.concat([...chunks, hash.digest()]);
}
