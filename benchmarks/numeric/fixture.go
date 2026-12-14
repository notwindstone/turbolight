package main

func run(n int, delta float64) float64 {
	total := 45.0
	for range n {
		total = total*0.99999 + delta
	}
	return total
}
