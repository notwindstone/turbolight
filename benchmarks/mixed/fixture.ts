// Named references remain ordinary JS values. Only two fields need arithmetic.
export function run(n: number, delta: number, label = "row", enabled = true) {
  const owner = { initial: 45 };
  let total = owner.initial;
  for (let i = 0; i < n; i++) {
    const row = { value: total, delta, label, enabled, owner };
    if (row.enabled && row.label === label && row.owner === owner) {
      total = row.value * 0.99999 + row.delta;
    }
  }
  return total;
}
