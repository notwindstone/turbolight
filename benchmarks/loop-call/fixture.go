package main

func accumulate(x, delta float64) float64 {
	total := 0.0
	for j := range 8 {
		total += x + float64(j)*delta
	}
	return total
}

func run(n int, delta float64) float64 {
	total := 0.0
	for i := range n {
		total += accumulate(float64(i&255), delta)
	}
	return total
}
