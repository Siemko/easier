//go:build !linux

package shim

// nextZombie: the shim only runs as PID 1 on Linux; elsewhere there is nothing to reap.
func nextZombie() int { return 0 }
