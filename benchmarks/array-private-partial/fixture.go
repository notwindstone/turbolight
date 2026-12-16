package main

func run(n int, delta float64) float64 {
	values := make([]float64, n)
	for index := 0; index < n; index += 2 {
		values[index] = float64(index) * delta
	}
	total := 0.0
	for _, value := range values {
		total += value
	}
	return total
}
