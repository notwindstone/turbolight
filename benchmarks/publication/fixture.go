package main

type point struct{ x, y float64 }

var saved *point

func publish(p *point) {
	saved = p
	p.x++
}

func run(n int, delta float64) float64 {
	total := 45.0
	for i := 0; i < n; i++ {
		p := point{total * 0.99999, delta}
		alias := &p
		if i < 1 {
			publish(&p)
		}
		if i < 2 {
			publish(alias)
		}
		total = p.x + alias.y
	}
	if saved != nil {
		return total + saved.x
	}
	return total
}
