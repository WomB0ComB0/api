package handler_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"api/media/internal/api/http/handler"
)

type blockingHealthStore struct {
	*memoryStore
	calls     atomic.Int32
	entered   chan struct{}
	release   chan struct{}
	blockOnce atomic.Bool
	panicOnce atomic.Bool
}

func (s *blockingHealthStore) HealthCheck(_ context.Context) error {
	s.calls.Add(1)
	if s.blockOnce.CompareAndSwap(true, false) {
		close(s.entered)
		<-s.release
	}
	if s.panicOnce.CompareAndSwap(true, false) {
		panic("simulated health check panic")
	}
	return nil
}

func TestReadyCheckWaiterServesCoalescedResultWithoutSpuriousReprobe(t *testing.T) {
	store := &blockingHealthStore{
		memoryStore: newMemoryStore(),
		entered:     make(chan struct{}),
		release:     make(chan struct{}),
	}
	store.blockOnce.Store(true)

	// Very short TTL: even if TTL expires right as waiter wakes, waiter must serve call.res directly.
	h := handler.ReadyCheckWithTTL(store, nil, 1*time.Millisecond)

	var wg sync.WaitGroup
	wg.Add(2)

	leaderRec := httptest.NewRecorder()
	go func() {
		defer wg.Done()
		h.ServeHTTP(leaderRec, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	}()

	<-store.entered

	waiterRec := httptest.NewRecorder()
	go func() {
		defer wg.Done()
		h.ServeHTTP(waiterRec, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	}()

	// Give the waiter goroutine a moment to join the in-flight probe.
	time.Sleep(15 * time.Millisecond)
	close(store.release)
	wg.Wait()

	if leaderRec.Code != http.StatusOK || waiterRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for leader and waiter, got leader=%d waiter=%d", leaderRec.Code, waiterRec.Code)
	}
	if got := store.calls.Load(); got != 1 {
		t.Fatalf("expected exactly 1 coalesced HealthCheck probe, got %d", got)
	}
}

func TestReadyCheckRecoversPanickingDependencyWithoutWedging(t *testing.T) {
	store := &blockingHealthStore{
		memoryStore: newMemoryStore(),
		entered:     make(chan struct{}),
		release:     make(chan struct{}),
	}
	store.blockOnce.Store(true)
	store.panicOnce.Store(true)

	h := handler.ReadyCheckWithTTL(store, nil, 5*time.Millisecond)

	var wg sync.WaitGroup
	wg.Add(2)

	leaderRec := httptest.NewRecorder()
	go func() {
		defer wg.Done()
		h.ServeHTTP(leaderRec, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	}()

	<-store.entered

	waiterRec := httptest.NewRecorder()
	go func() {
		defer wg.Done()
		h.ServeHTTP(waiterRec, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	}()

	time.Sleep(15 * time.Millisecond)
	close(store.release)
	wg.Wait()

	if leaderRec.Code != http.StatusServiceUnavailable || waiterRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for panicked readiness probe, got leader=%d waiter=%d", leaderRec.Code, waiterRec.Code)
	}

	// After TTL elapses, a subsequent request must succeed (proving inflight is not wedged).
	time.Sleep(10 * time.Millisecond)
	nextRec := httptest.NewRecorder()
	h.ServeHTTP(nextRec, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	if nextRec.Code != http.StatusOK {
		t.Fatalf("expected subsequent readiness check to recover with 200, got %d", nextRec.Code)
	}
}
