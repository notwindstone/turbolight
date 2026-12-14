package main

type point struct{ x, y float64 }
type state struct{ position point }

func particle(x, y float64) state { return state{point{x, y}} }

func advance(p *state) *state {
	pos := &p.position
	pos.x *= 0.99999
	pos.x += pos.y
	return p
}

func run(n int, delta float64) float64 {
	total := 45.0
	for range n {
		p := particle(total, delta)
		alias := &p
		advance(&p)
		total = alias.position.x
	}
	return total
}
