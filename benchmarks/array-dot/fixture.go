package main

var left = make([]float64, 262144)
var right = make([]float64, 262144)

func init() {
	for index := range left {
		left[index] = float64(index % 17)
		right[index] = float64(index % 13)
	}
}

func run(n int, delta float64) float64 {
	total := 0.0
	for index := 0; index < n; index++ {
		total += left[index] * right[index]
	}
	return total
}
