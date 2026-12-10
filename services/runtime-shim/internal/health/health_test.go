package health

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestCheck(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "/elsewhere", http.StatusFound)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()
	// Any answer means the app is serving; the sidecar's own check needs a 200.
	if err := Check(srv.URL+"/", false, time.Second); err != nil {
		t.Fatal(err)
	}
	if err := Check(srv.URL+"/redirect", false, time.Second); err != nil {
		t.Fatal(err)
	}
	if err := Check(srv.URL+"/", true, time.Second); err == nil {
		t.Fatal("a 404 passed the strict check")
	}
	srv.Close()
	if err := Check(srv.URL+"/", false, time.Second); err == nil {
		t.Fatal("a closed port passed")
	}
}
