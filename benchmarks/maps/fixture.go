package main

func run(n int, delta float64) float64 {
	lookup := make(map[int]float64, n)
	for i := range n {
		lookup[i] = float64(i) * delta
	}
	total := 0.0
	for i := n - 1; i >= 0; i-- {
		total += lookup[i]
	}
	return total
}
