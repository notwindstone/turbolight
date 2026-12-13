// Each edge carries the call-specific context of a dependency. A transfer
// must monotonically add facts from a finite domain and report any change.
export class SummaryGraph<Fact, Context> {
  private readonly dependents = new Map<Fact, { caller: Fact; context: Context }[]>();

  depend(caller: Fact, callee: Fact, context: Context) {
    const edges = this.dependents.get(callee);
    if (edges) edges.push({ caller, context });
    else this.dependents.set(callee, [{ caller, context }]);
  }

  solve(transfer: (caller: Fact, callee: Fact, context: Context) => boolean) {
    const pending = new Set(this.dependents.keys());
    // Set iteration visits reinserted facts. Only queue each pending caller once.
    for (const callee of pending) {
      pending.delete(callee);
      for (const { caller, context } of this.dependents.get(callee) ?? []) {
        if (transfer(caller, callee, context)) pending.add(caller);
      }
    }
  }
}

export function merge<T>(into: Set<T>, from: Iterable<T>) {
  const size = into.size;
  for (const value of from) into.add(value);
  return size !== into.size;
}
