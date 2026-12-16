//go:build race

package pystart

// raceEnabled: the race detector slows regexp matching ~25x, so timing tests only check without it.
const raceEnabled = true
