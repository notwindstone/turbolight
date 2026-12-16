package main

var published float64

func run(n int, delta float64) float64 {
	values := make([]float64, n)
	for index := range values {
		values[index] = float64(index) * delta
	}
	total := 0.0
	for _, value := range values {
		total += value
	}
	published = total
	return total
}
