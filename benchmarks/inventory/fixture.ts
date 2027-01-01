import { apply } from "./orders";

export function run(n: number, delta: number) {
  const stock = new Float64Array(1024);
  for (let sku = 0; sku < 1024; ++sku) stock[sku] = 24 + (sku & 31);
  let state = (delta * 100) >>> 0;
  let revenue = 0;
  for (let i = 0; i < n; ++i) {
    // Distinct bit fields select the SKU, pack size and operation.
    state = (state * 1664525 + 1013904223) >>> 0;
    const sku = (state >>> 14) & 1023;
    const quantity = 1 + ((state >>> 11) & 7);
    revenue += apply(stock, sku, quantity, state >>> 24);
  }
  let checksum = 0;
  for (let sku = 0; sku < 1024; ++sku) checksum += stock[sku] * (sku + 1);
  return revenue + checksum;
}
