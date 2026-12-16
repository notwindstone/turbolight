package main

var input = make([]float64, 524288)
var output = make([]float64, 262144)

func init() {
	for index := range input {
		input[index] = float64(index % 17)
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
		output[index] = input[2*index] + input[2*index+1]
	}
	return output[n-1]
}
