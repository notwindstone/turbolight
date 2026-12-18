package main

func square(x float64) float64 { return x * x }

func lengthSquared(x, y float64) float64 { return square(x) + square(y) }

func run(n int, delta float64) float64 {
	var total float64
	for i := 0; i < n; i++ {
		total += lengthSquared(float64(i&255), delta)
	}
	return total
}
