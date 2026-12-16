package main

var left = make([]float64, 262144)
var output = make([]float64, 262144)

func init() {
	for index := range left {
		left[index] = float64(index % 17)
	}
}

func run(n int, delta float64) float64 {
	if n == 0 {
		checksum := 0.0
		for _, value := range output {
			checksum += value
		}
		return checksum
	}
	for index := 0; index < n; index++ {
		output[index] = left[index] * delta
	}
	return output[n-1]
}
