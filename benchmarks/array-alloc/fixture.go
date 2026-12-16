package main

var latest []float64

func run(n int, delta float64) float64 {
	latest = make([]float64, n)
	return float64(len(latest)) + latest[n-1]
}
