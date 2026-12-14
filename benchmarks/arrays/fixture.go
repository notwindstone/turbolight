package main

func run(n int, delta float64) float64 {
	values := make([]float64, n)
	for i := range values {
		values[i] = float64(i) * delta
	}
	total := 0.0
	for _, v := range values {
		total += v * 0.5
	}
	return total
}
