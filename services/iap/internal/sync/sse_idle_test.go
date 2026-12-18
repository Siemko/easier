package sync

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Siemko/easier/services/iap/internal/state"
)

const snapshotEvent = "event: snapshot\n" +
	`data: {"env_id":"e","routes":[{"app_id":"app_1","hostname":"one.example.com"}],"acls":[],"revoked_users":{}}` + "\n\n"

// A stream that goes quiet without closing (a half-open connection) is dropped after the idle timeout, not served
// from forever.
func TestStreamOnceGivesUpOnASilentStream(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, snapshotEvent)
		w.(http.Flusher).Flush()
		<-r.Context().Done() // never writes again, never closes
	}))
	defer srv.Close()

	store := state.NewStore()
	start := time.Now()
	connected, err := streamOnce(context.Background(), srv.URL, "e", "", store, Options{IdleTimeout: 150 * time.Millisecond})
	if !connected {
		t.Fatal("the stream was accepted")
	}
	if err == nil {
		t.Fatal("a silent stream ended without an error")
	}
	if d := time.Since(start); d < 150*time.Millisecond || d > 3*time.Second {
		t.Fatalf("gave up after %v, want about the idle timeout", d)
	}
	if _, ok := store.RouteForHost("one.example.com"); !ok {
		t.Fatal("the snapshot before the silence wasn't applied")
	}
}

// Keepalives (comment lines) count as contact: a stream that only sends them is alive, and keeps the store's last
// contact fresh.
func TestKeepalivesKeepTheStreamAndTheStoreFresh(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, snapshotEvent)
		for i := 0; i < 8; i++ {
			time.Sleep(60 * time.Millisecond)
			fmt.Fprint(w, ": keepalive\n\n")
			w.(http.Flusher).Flush()
		}
	}))
	defer srv.Close()

	store := state.NewStore()
	connected, err := streamOnce(context.Background(), srv.URL, "e", "", store, Options{IdleTimeout: 200 * time.Millisecond})
	if !connected || err != nil {
		t.Fatalf("a stream with keepalives: connected=%v err=%v", connected, err)
	}
	if age := time.Since(store.LastContact()); age > 150*time.Millisecond {
		t.Fatalf("last contact %v ago: keepalives didn't count", age)
	}
}

func TestAServerThatNeverAnswersIsGivenUpOnToo(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done() // accepts the connection, never sends headers
	}))
	defer srv.Close()
	connected, err := streamOnce(context.Background(), srv.URL, "e", "", state.NewStore(), Options{IdleTimeout: 100 * time.Millisecond})
	if connected || err == nil {
		t.Fatalf("connected=%v err=%v", connected, err)
	}
}

func TestShuttingDownIsNotReportedAsIdle(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, snapshotEvent)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(50*time.Millisecond, cancel)
	_, err := streamOnce(ctx, srv.URL, "e", "", state.NewStore(), Options{IdleTimeout: 5 * time.Second})
	if err == nil || strings.Contains(err.Error(), "no data") {
		t.Fatalf("err = %v", err)
	}
}

// RunLoop reconnects after the silence, and the second connection's snapshot is applied: the whole watchdog path.
func TestRunLoopReconnectsAfterSilence(t *testing.T) {
	var conns atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := conns.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		if n == 1 {
			fmt.Fprint(w, snapshotEvent) // then silence
		} else {
			fmt.Fprint(w, "event: snapshot\n"+`data: {"env_id":"e","routes":[{"app_id":"app_2","hostname":"two.example.com"}],"acls":[],"revoked_users":{}}`+"\n\n")
		}
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer srv.Close()

	store := state.NewStore()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go RunLoop(ctx, srv.URL, "e", "", store, Options{IdleTimeout: 150 * time.Millisecond})

	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, ok := store.RouteForHost("two.example.com"); ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no reconnect after silence (%d connection(s))", conns.Load())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if conns.Load() < 2 {
		t.Fatalf("%d connection(s)", conns.Load())
	}
}
