package main

var left = make([]float64, 4096)
var right = make([]float64, 4096)
var output = make([]float64, 4096)

func init() {
	for index := range left {
		left[index] = float64(index % 17)
		right[index] = float64(index % 13)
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
	for row := range n {
		for inner := range n {
			value := left[row*n+inner]
			for col := range n {
				output[row*n+col] += value * right[inner*n+col]
			}
		}
	}
	return output[n*n-1]
}
