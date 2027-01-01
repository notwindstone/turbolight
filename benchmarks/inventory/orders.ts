import { price } from "./pricing";

// A rare damage report consumes stock without billing a customer.
export function writeOff(available: number, quantity: number) {
  return quantity < available ? available - quantity : 0;
}

export function apply(stock: Float64Array, sku: number, quantity: number, kind: number) {
  const available = stock[sku];
  if (kind < 32) {
    stock[sku] = available + 16;
    return 0;
  }
  if (kind < 64) {
    stock[sku] = available + quantity;
    return -price(sku, quantity);
  }
  if (kind === 255) {
    stock[sku] = writeOff(available, quantity);
    return 0;
  }
  if (available < quantity) return 0;
  stock[sku] = available - quantity;
  return price(sku, quantity);
}
