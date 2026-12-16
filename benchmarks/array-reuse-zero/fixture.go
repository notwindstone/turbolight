package main

var output = make([]float64, 262144)

func run(n int, delta float64) float64 {
	clear(output[:n])
	for index := 0; index < n; index++ {
		output[index] = float64(index) * delta
	}
	total := 0.0
	for index := 0; index < n; index++ {
		total += output[index] * 0.5
	}
	return total
}
