package main

type tree struct {
	value       float64
	left, right *tree
}

func build(depth int, value float64) *tree {
	if depth == 0 {
		return &tree{value: value}
	}
	return &tree{value, build(depth-1, value+1), build(depth-1, value+2)}
}

func sum(t *tree) float64 {
	if t == nil {
		return 0
	}
	return t.value + sum(t.left) + sum(t.right)
}

func run(depth int, delta float64) float64 { return sum(build(depth, delta)) }
