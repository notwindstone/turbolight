package main

var output = make([]float64, 262144)

func run(n int, delta float64) float64 {
	if n == 0 {
		checksum := 0.0
		for _, value := range output {
			checksum += value
		}
		return checksum
	}
	for index := 0; index < n; index++ {
		output[index] = float64(index) * delta
	}
	return output[n-1]
}
