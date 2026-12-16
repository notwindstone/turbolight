package main

var output = make([]float64, 262144)

func run(width int, delta float64) float64 {
	if width == 0 {
		checksum := 0.0
		for _, value := range output {
			checksum += value
		}
		return checksum
	}
	for row := 0; row < 16384; row++ {
		for column := 0; column < width; column++ {
			output[row*width+column] = float64(row) + float64(column)*delta
		}
	}
	return output[16384*width-1]
}
