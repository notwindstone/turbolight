package main

type row struct{ scaled, b, a, d, c, f, e, g, increment float64 }

func step(x, a, b, c, d, e, f, g, delta float64) row {
	return row{x * 0.99999, b, a, d, c, f, e, g, delta * 2}
}

func run(n int, delta float64) float64 {
	total := 45.0
	for range n {
		p := step(total, 1, 2, 3, 4, 5, 6, 7, delta)
		total = p.scaled + p.increment
	}
	return total
}
