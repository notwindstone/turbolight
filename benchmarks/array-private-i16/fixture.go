package main

func run(n int, delta float64) float64 {
	values := make([]int16, n)
	for index := range values {
		values[index] = int16(index)
	}
	total := 0.0
	for _, value := range values {
		total += float64(value) * delta
	}
	return total
}
