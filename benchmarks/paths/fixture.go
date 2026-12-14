package main

import "math"

type point struct{ x, y float64 }
type state struct {
	position, velocity point
	active             bool
}

func particle(x, delta float64) state {
	return state{point{x * 0.99999, delta}, point{1, 2}, true}
}

func distance(p state) float64 {
	x, y := p.position.x, p.position.y
	return math.Sqrt(x*x + y*y)
}

func run(n int, delta float64) float64 {
	total := 45.0
	for range n {
		p := particle(total, delta)
		total = distance(p)
	}
	return total
}
