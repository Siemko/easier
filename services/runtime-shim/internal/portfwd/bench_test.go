package portfwd

import (
	"fmt"
	"io"
	"net"
	"os"
	"testing"
	"time"
)

// benchEcho starts an echo server that is a socket of this process, so that it belongs to the "app" (this process) of
// the forwarder under test on a real /proc.
func benchEcho(b *testing.B) net.Listener {
	b.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				buf := make([]byte, 16)
				n, _ := c.Read(buf)
				_, _ = c.Write(buf[:n])
			}()
		}
	}()
	return ln
}

func roundTripB(b *testing.B, addr string) {
	c, err := net.Dial("tcp", addr)
	if err != nil {
		b.Fatal(err)
	}
	if _, err := c.Write([]byte("x")); err != nil {
		b.Fatal(err)
	}
	if _, err := io.ReadAll(c); err != nil {
		b.Fatal(err)
	}
	c.Close()
}

// BenchmarkDirectConnection is the cost of one short connection without the forwarder (the floor).
func BenchmarkDirectConnection(b *testing.B) {
	ln := benchEcho(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		roundTripB(b, ln.Addr().String())
	}
}

// BenchmarkForwardedConnection is the cost of one short connection through the forwarder on a real /proc, with the
// per-connection ownership check. The app is this test process, which has a handful of threads and descriptors.
func BenchmarkForwardedConnection(b *testing.B) {
	if !ProcAvailable("/proc") {
		b.Skip("needs Linux /proc")
	}
	backend := benchEcho(b)
	probe, _ := net.Listen("tcp4", "127.0.0.1:0")
	port := probe.Addr().(*net.TCPAddr).Port
	probe.Close()
	w := Start(Config{Port: port, Root: os.Getpid(), Settle: 300 * time.Millisecond, Window: 10 * time.Second}) // the default 200 ms interval, as in production
	defer w.Stop()
	_ = backend // the forwarder finds it by itself: it is the only listener of this process (besides none)
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	deadline := time.Now().Add(10 * time.Second)
	for !w.Forwarded() {
		if time.Now().After(deadline) {
			b.Fatal("never forwarded")
		}
		time.Sleep(10 * time.Millisecond)
	}
	roundTripB(b, addr) // warm up
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		roundTripB(b, addr)
	}
}

// BenchmarkListeners is one read of the TCP tables (the per-connection ownership look).
func BenchmarkListeners(b *testing.B) {
	if !ProcAvailable("/proc") {
		b.Skip("needs Linux /proc")
	}
	for i := 0; i < b.N; i++ {
		if _, err := Listeners("/proc"); err != nil {
			b.Fatal(err)
		}
	}
}

// BenchmarkTake is the whole look: the TCP tables and every descriptor of the app's process tree (the old per-connection
// ownership look, and what the idle check still does every 200 ms).
func BenchmarkTake(b *testing.B) {
	if !ProcAvailable("/proc") {
		b.Skip("needs Linux /proc")
	}
	for i := 0; i < b.N; i++ {
		if _, err := Take("/proc", os.Getpid()); err != nil {
			b.Fatal(err)
		}
	}
}
