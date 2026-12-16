package main

var left = make([]float64, 262144)

func init() {
	for index := range left {
		left[index] = float64(index % 17)
	}
}

func run(n int, delta float64) float64 {
	total := 0.0
	for index := 0; index < n; index += 8 {
		total += left[index]
	}
	return total
}
