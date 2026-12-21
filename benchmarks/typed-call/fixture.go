package main

func read(input []float64, index int) float64 { return input[index&255] }

func run(n int, delta float64) float64 {
	values := make([]float64, 256)
	for i := range values {
		values[i] = float64(i) * delta
	}
	total := 0.0
	for i := range n {
		total += read(values, i)
	}
	return total
}
