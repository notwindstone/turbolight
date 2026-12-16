package main

var latest []float64

func run(n int, delta float64) float64 {
	latest = make([]float64, n)
	for index := 0; index < n; index += 512 {
		latest[index] = float64(index) + delta
	}
	return float64(len(latest)) + latest[0] + latest[n-1]
}
