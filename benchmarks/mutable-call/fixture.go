package main

var offset = func(x, y float64) float64 { return x + y }

func replace() { offset = func(x, y float64) float64 { return x - y } }

func run(n int, delta float64) float64 {
	total := 0.0
	for i := range n {
		total += offset(float64(i&255), delta)
	}
	return total
}
