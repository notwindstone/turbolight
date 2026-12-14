interface Tree {
  value: number;
  left: Tree | null;
  right: Tree | null;
}

export function build(depth: number, value: number): Tree {
  if (depth === 0) return { value, left: null, right: null };
  return { value, left: build(depth - 1, value + 1), right: build(depth - 1, value + 2) };
}

export function sum(tree: Tree | null): number {
  if (tree === null) return 0;
  return tree.value + sum(tree.left) + sum(tree.right);
}

export function run(depth: number, delta: number) {
  return sum(build(depth, delta));
}
