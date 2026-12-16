package shim

import (
	"strings"
	"testing"
)

func TestMarkerSplitAcrossWritesIsFound(t *testing.T) {
	w := &markerWatch{}
	stderr := w.stream()
	_, _ = stderr.Write([]byte("Error: listen EADDR"))
	_, _ = stderr.Write([]byte("INUSE: address"))
	if got := w.marker(); got != "EADDRINUSE" {
		t.Fatalf("marker = %q, want EADDRINUSE", got)
	}
}

func TestOtherStreamInterleavingDoesNotHideAMarker(t *testing.T) {
	w := &markerWatch{}
	stdout, stderr := w.stream(), w.stream()
	_, _ = stderr.Write([]byte("OSError: [Errno 9"))
	_, _ = stdout.Write([]byte("INFO a log line from the app\n"))
	_, _ = stderr.Write([]byte("8] Address already in use\n"))
	if got := w.marker(); got != "Address already in use" && got != "Errno 98" {
		t.Fatalf("marker = %q, want an address-in-use marker", got)
	}
}

func TestMarkerSurvivesLaterOutput(t *testing.T) {
	w := &markerWatch{}
	stderr := w.stream()
	_, _ = stderr.Write([]byte("bind: address already in use\n"))
	_, _ = stderr.Write([]byte(strings.Repeat("shutting down...\n", 2000)))
	if got := w.marker(); got == "" {
		t.Fatal("the marker was forgotten after more output")
	}
}

func TestNoMarkerInOrdinaryOutput(t *testing.T) {
	w := &markerWatch{}
	s := w.stream()
	for i := 0; i < 100; i++ {
		_, _ = s.Write([]byte("listening on 3000; address in use? no\n"))
	}
	if got := w.marker(); got != "" {
		t.Fatalf("marker = %q, want none", got)
	}
}

func TestGenericAlreadyInUseIsAMarker(t *testing.T) {
	w := &markerWatch{}
	_, _ = w.stream().Write([]byte("Web server failed to start. Port 8080 was already in use.\n"))
	if got := w.marker(); got != "already in use" {
		t.Fatalf("marker = %q, want already in use", got)
	}
}

func TestASpecificMarkerSeenLaterReplacesTheGenericOne(t *testing.T) {
	w := &markerWatch{}
	stdout, stderr := w.stream(), w.stream()
	_, _ = stdout.Write([]byte("seed: Email already in use, skipping\n"))
	if got := w.marker(); got != genericMarker {
		t.Fatalf("marker = %q, want the generic one so far", got)
	}
	_, _ = stderr.Write([]byte("OSError: [Errno 98] Address already in use\n"))
	if got := w.marker(); got == genericMarker || got == "" {
		t.Fatalf("marker = %q, want a specific one", got)
	}
}

func TestLikelyCauseWording(t *testing.T) {
	if got := likelyCause(genericMarker); !strings.HasPrefix(got, "that may mean") {
		t.Fatalf("generic: %q", got)
	}
	if got := likelyCause("EADDRINUSE"); !strings.HasPrefix(got, "it probably tried") {
		t.Fatalf("specific: %q", got)
	}
}
