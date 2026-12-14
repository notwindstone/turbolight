package main

type point struct{ x, y float64 }
type state struct {
	position point
	mass     float64
}
type result struct {
	position point
	extra    float64
}

func particle(x, y float64) state { return state{point{x, y}, x * 2} }

func advance(p state) result {
	x, y := p.position.x, p.position.y
	if x < 0 {
		x = 0 - x
	} else {
		x *= 0.99999
	}
	return result{point{x, y}, y * 3}
}

func score(p result) float64 { return p.position.x + p.position.y }

func run(n int, delta float64) float64 {
	total := 45.0
	for range n {
		total = score(advance(particle(total, delta)))
	}
	return total
}
