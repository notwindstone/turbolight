package main

func run(n int, delta float64) float64 {
	values := make([]float32, n)
	for index := range values {
		values[index] = float32(float64(index) * delta)
	}
	total := 0.0
	for _, value := range values {
		total += float64(value) * 0.5
	}
	return total
}
