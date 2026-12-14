// Build with one fixture.go. Parsing, printing and allocation probes stay
// outside the timed interval. Each argument pair invokes the same module.
package main

import (
	"fmt"
	"os"
	"runtime"
	"strconv"
	"time"
)

func main() {
	args := os.Args[1:]
	probe := len(args) > 0 && args[0] == "--alloc"
	if probe {
		args = args[1:]
	}
	if len(args) == 0 || len(args)%2 != 0 {
		panic("expected pairs of iteration counts and deltas")
	}
	for len(args) > 0 {
		n, err := strconv.Atoi(args[0])
		if err != nil {
			panic(err)
		}
		delta, err := strconv.ParseFloat(args[1], 64)
		if err != nil {
			panic(err)
		}
		if probe {
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			result := run(n, delta)
			runtime.ReadMemStats(&after)
			fmt.Println(after.Mallocs-before.Mallocs, after.TotalAlloc-before.TotalAlloc, result)
		} else {
			start := time.Now()
			result := run(n, delta)
			elapsed := time.Since(start)
			fmt.Println(elapsed.Nanoseconds(), result)
		}
		args = args[2:]
	}
}
