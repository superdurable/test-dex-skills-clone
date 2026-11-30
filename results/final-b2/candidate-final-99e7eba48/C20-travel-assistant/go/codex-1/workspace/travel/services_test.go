package travel

import (
	"context"
	"sync"
	"testing"
)

func TestReferenceIsIdempotentAndBoundToRequest(t *testing.T) {
	s := NewFixedBookingService()
	ctx := context.Background()
	req := Request{Kind: "book", FlightID: "flight-101"}
	var wg sync.WaitGroup
	results := make(chan Result, 20)
	errs := make(chan error, 20)
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); r, e := s.Execute(ctx, "call-1", req); results <- r; errs <- e }()
	}
	wg.Wait()
	close(results)
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatal(e)
		}
	}
	var first Result
	for r := range results {
		if first.Reference == "" {
			first = r
		}
		if r != first {
			t.Fatalf("inconsistent result: %+v", r)
		}
	}
	if _, err := s.Execute(ctx, "call-1", Request{Kind: "book", FlightID: "other"}); err == nil {
		t.Fatal("reference reuse accepted")
	}
	got, found, err := s.Lookup(ctx, "call-1")
	if err != nil || !found || got != first {
		t.Fatalf("lookup: %+v %v %v", got, found, err)
	}
}
