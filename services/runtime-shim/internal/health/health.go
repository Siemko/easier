// Package health implements `runtime-shim healthcheck`, the container health checks of a container app's task.
package health

import (
	"fmt"
	"net/http"
	"time"
)

// Check requests url; with requireOK only a 200 counts, otherwise any HTTP response does (the app is serving, whatever
// it answers on that path).
func Check(url string, requireOK bool, timeout time.Duration) error {
	client := &http.Client{
		Timeout:       timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	res, err := client.Get(url)
	if err != nil {
		return err
	}
	_ = res.Body.Close()
	if requireOK && res.StatusCode != http.StatusOK {
		return fmt.Errorf("%s answered %d", url, res.StatusCode)
	}
	return nil
}
