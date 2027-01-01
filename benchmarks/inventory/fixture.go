package main

func price(sku int, quantity float64) float64 {
	unit := 99 + (sku%97)*25
	if quantity >= 6 {
		unit -= 10
	}
	return float64(unit) * quantity
}

func writeOff(available, quantity float64) float64 {
	if quantity < available {
		return available - quantity
	}
	return 0
}

func apply(stock []float64, sku int, quantity float64, kind uint32) float64 {
	available := stock[sku]
	if kind < 32 {
		stock[sku] = available + 16
		return 0
	}
	if kind < 64 {
		stock[sku] = available + quantity
		return -price(sku, quantity)
	}
	if kind == 255 {
		stock[sku] = writeOff(available, quantity)
		return 0
	}
	if available < quantity {
		return 0
	}
	stock[sku] = available - quantity
	return price(sku, quantity)
}

func run(n int, delta float64) float64 {
	stock := make([]float64, 1024)
	for sku := range stock {
		stock[sku] = float64(24 + (sku & 31))
	}
	state := uint32(int64(delta * 100))
	revenue := 0.0
	for range n {
		state = state*1664525 + 1013904223
		sku := int((state >> 14) & 1023)
		quantity := float64(1 + ((state >> 11) & 7))
		revenue += apply(stock, sku, quantity, state>>24)
	}
	checksum := 0.0
	for sku, value := range stock {
		checksum += value * float64(sku+1)
	}
	return revenue + checksum
}
