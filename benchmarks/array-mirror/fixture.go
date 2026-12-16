package main

func run(n int, delta float64) float64 {
	values := make([]float64, n)
	for index := range values {
		values[index] = float64(index) * delta
	}
	total := 0.0
	for index := range values {
		total += float64(values[index] * values[n-1-index])
	}
	return total
}
