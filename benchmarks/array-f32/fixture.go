package main

var input = make([]float32, 262144)
var output = make([]float32, 262144)

func init() {
	for index := range input {
		input[index] = float32(index%17 - 8)
	}
}

func run(n int, delta float64) float64 {
	if n == 0 {
		checksum := 0.0
		for _, value := range output {
			checksum += float64(value)
		}
		return checksum
	}
	for index := 0; index < n; index++ {
		output[index] = float32(float64(input[index]) * delta)
	}
	return float64(output[n-1])
}
