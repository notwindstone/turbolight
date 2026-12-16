package main

func run(n int, delta float64) float64 {
	values := make([]float64, n)
	for i := range values {
		values[i] = float64(i) * delta
	}
	for i, x := range values {
		values[i] = (float64(x*x) - x) * delta
	}
	total := 0.0
	for _, x := range values {
		total += x
	}
	return total
}
