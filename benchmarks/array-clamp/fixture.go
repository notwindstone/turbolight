package main

import "math"

var input = make([]uint16, 262144)
var output = make([]uint8, 262144)

func init() {
	for index := range input {
		input[index] = uint16(index)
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
		value := float64(input[index]) * delta
		output[index] = uint8(math.RoundToEven(min(255.0, max(0.0, value))))
	}
	return float64(output[n-1])
}
