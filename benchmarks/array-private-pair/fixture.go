package main

func run(n int, delta float64) float64 {
	left := make([]float32, n)
	right := make([]float64, n)
	for index := range left {
		left[index] = float32(float64(index) * delta)
		right[index] = float64(index) + delta
	}
	total := 0.0
	for index, value := range left {
		total += float64(value) * right[index]
	}
	return total
}
