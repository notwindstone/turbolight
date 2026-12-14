package main

func run(n int, delta float64) float64 {
	a, b, c := make([]float64, n*n), make([]float64, n*n), make([]float64, n*n)
	for i := range a {
		a[i] = float64(i%17) * delta
		b[i] = float64(i % 13)
	}
	for i := range n {
		row := c[i*n : (i+1)*n]
		for k, x := range a[i*n : (i+1)*n] {
			for j, y := range b[k*n : (k+1)*n] {
				row[j] += x * y
			}
		}
	}
	total := 0.0
	for _, v := range c {
		total += v
	}
	return total
}
