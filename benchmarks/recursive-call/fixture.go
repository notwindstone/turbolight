package main

func sum(x, delta float64) float64 {
	if x <= 0 {
		return delta
	}
	return x + sum(x-1, delta)
}

func run(n int, delta float64) float64 {
	total := 0.0
	for i := range n {
		total += sum(float64(i&7), delta)
	}
	return total
}
