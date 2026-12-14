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
		// Only create an addressable point on the publishing path.
		x := total * 0.99999
		if i < 2 {
			p := &point{x, delta}
			if i < 1 {
				publish(p)
			}
			publish(p)
			total = p.x + p.y
		} else {
			total = x + delta
		}
	}
	if saved != nil {
		return total + saved.x
	}
	return total
}
