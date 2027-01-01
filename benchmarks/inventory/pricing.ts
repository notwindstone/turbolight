// Integer cents keep the order totals exactly comparable across engines.
export function price(sku: number, quantity: number) {
  const unit = 99 + (sku % 97) * 25;
  const discount = quantity >= 6 ? 10 : 0;
  return (unit - discount) * quantity;
}
