package docs

import (
	"context"
	"log"
	"sync"
	"time"
)

const (
	DefaultTTL          = 30 * time.Second
	defaultFetchTimeout = 5 * time.Second
	connectorsCacheKey  = "connectors"
	// After a failed refresh the last good copy is served for this long before retrying.
	staleRetryAfter = 5 * time.Second
)

// Cache wraps a Source with a TTL cache. Concurrent misses for the same
// document share one fetch; a failed refresh serves the last good copy if
// there is one, otherwise it returns the error so callers fail closed.
// Sync events call the Invalidate* methods so changes apply before the TTL.
type Cache struct {
	src          Source
	ttl          time.Duration
	fetchTimeout time.Duration
	now          func() time.Time

	mu      sync.Mutex
	entries map[string]*entry
}

type entry struct {
	value    map[string]string
	hasValue bool
	expires  time.Time
	// gen is bumped on invalidation so a fetch that started earlier is not cached as fresh.
	gen      uint64
	inflight *call
}

type call struct {
	done  chan struct{}
	value map[string]string
	err   error
}

func NewCache(src Source, ttl time.Duration) *Cache {
	return &Cache{
		src:          src,
		ttl:          ttl,
		fetchTimeout: defaultFetchTimeout,
		now:          time.Now,
		entries:      map[string]*entry{},
	}
}

func appCacheKey(appID string) string {
	return "app:" + appID
}

func (c *Cache) AppSecrets(ctx context.Context, appID string) (map[string]string, error) {
	return c.get(ctx, appCacheKey(appID), func(ctx context.Context) (map[string]string, error) {
		return c.src.AppSecrets(ctx, appID)
	})
}

func (c *Cache) ConnectorSecrets(ctx context.Context) (map[string]string, error) {
	return c.get(ctx, connectorsCacheKey, c.src.ConnectorSecrets)
}

func (c *Cache) InvalidateApp(appID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.invalidateLocked(appCacheKey(appID))
}

func (c *Cache) InvalidateConnectors() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.invalidateLocked(connectorsCacheKey)
}

// InvalidateAll is used after a sync (re)connect, when events may have been missed.
func (c *Cache) InvalidateAll() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for key := range c.entries {
		c.invalidateLocked(key)
	}
}

// invalidateLocked expires the entry but keeps its value as a stale fallback,
// and detaches any in-flight fetch so later callers start a fresh one.
func (c *Cache) invalidateLocked(key string) {
	e, ok := c.entries[key]
	if !ok {
		return
	}
	e.expires = time.Time{}
	e.gen++
	e.inflight = nil
}

func (c *Cache) get(ctx context.Context, key string, fetch func(context.Context) (map[string]string, error)) (map[string]string, error) {
	c.mu.Lock()
	e := c.entries[key]
	if e == nil {
		e = &entry{}
		c.entries[key] = e
	}
	if e.hasValue && c.now().Before(e.expires) {
		v := e.value
		c.mu.Unlock()
		return v, nil
	}
	cl := e.inflight
	if cl == nil {
		cl = &call{done: make(chan struct{})}
		e.inflight = cl
		go c.fetch(key, e, cl, e.gen, fetch)
	}
	c.mu.Unlock()

	select {
	case <-cl.done:
		return cl.value, cl.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// fetch runs detached from any one caller's context so a cancelled request
// does not fail the other callers waiting on the same fetch.
func (c *Cache) fetch(key string, e *entry, cl *call, gen uint64, fetch func(context.Context) (map[string]string, error)) {
	ctx, cancel := context.WithTimeout(context.Background(), c.fetchTimeout)
	defer cancel()
	v, err := fetch(ctx)

	c.mu.Lock()
	switch {
	case err == nil:
		if e.gen == gen {
			e.value, e.hasValue, e.expires = v, true, c.now().Add(c.ttl)
		}
		cl.value = v
	case e.hasValue:
		log.Printf("[iap-docs] refreshing %s failed, serving last known copy: %v", key, err)
		cl.value = e.value
		// Back off before the next refresh so an S3 outage doesn't put a fetch (and its timeout) on every request.
		if e.gen == gen {
			e.expires = c.now().Add(staleRetryAfter)
		}
	default:
		cl.err = err
	}
	if e.inflight == cl {
		e.inflight = nil
	}
	c.mu.Unlock()
	close(cl.done)
}
