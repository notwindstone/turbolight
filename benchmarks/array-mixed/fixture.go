package main

var input = make([]int16, 262144)
var output = make([]uint32, 262144)

func init() {
	for index := range input {
		input[index] = int16(index - 32768)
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
		output[index] = uint32(int64(float64(input[index]) * delta))
	}
	return float64(output[n-1])
}
