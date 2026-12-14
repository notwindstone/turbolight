package main

type pair struct{ scaled, increment float64 }

func step(x, delta float64) pair { return pair{x * 0.99999, delta} }

func run(n int, delta float64) float64 {
	total := 45.0
	for range n {
		p := step(total, delta)
		total = p.scaled + p.increment
	}
	return total
}
