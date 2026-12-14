package main

type pair struct{ x, y float64 }

func score(p pair) float64 { return p.x*0.99999 + p.y }

func run(n int, delta float64) float64 {
	total := 45.0
	for range n {
		total = score(pair{total, delta})
	}
	return total
}
