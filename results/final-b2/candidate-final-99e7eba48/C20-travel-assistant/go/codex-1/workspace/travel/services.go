// Package travel contains the fixed service implementations used by the demo.
package travel

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
)

type Flight struct {
	ID    string `json:"id"`
	Route string `json:"route"`
	Price string `json:"price"`
}
type Request struct {
	Kind      string `json:"kind"`
	FlightID  string `json:"flight_id,omitempty"`
	BookingID string `json:"booking_id,omitempty"`
}
type Result struct {
	Reference string `json:"reference"`
	Status    string `json:"status"`
	BookingID string `json:"booking_id"`
}

func SearchFlights(context.Context, string) []Flight {
	return []Flight{{ID: "flight-101", Route: "SFO-JFK", Price: "$350"}}
}
func ReadTravelPolicy(context.Context) string {
	return "Book economy class and obtain approval before charging the company card."
}

// RequestDigest binds an approval to both the operation and its complete arguments.
func RequestDigest(r Request) (string, error) {
	switch r.Kind {
	case "book":
		if r.FlightID == "" || r.BookingID != "" {
			return "", errors.New("book requires only flight_id")
		}
	case "cancel":
		if r.BookingID == "" || r.FlightID != "" {
			return "", errors.New("cancel requires only booking_id")
		}
	default:
		return "", errors.New("unknown operation")
	}
	b, err := json.Marshal(r)
	if err != nil {
		return "", err
	}
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:]), nil
}

// FixedBookingService is an in-memory stand-in. Its reference ledger simulates
// an idempotent provider only for the lifetime of this process; it is not a
// production implementation and has no real financial effects.
type FixedBookingService struct {
	mu    sync.Mutex
	calls map[string]entry
}
type entry struct {
	digest string
	result Result
}

func NewFixedBookingService() *FixedBookingService {
	return &FixedBookingService{calls: make(map[string]entry)}
}
func (s *FixedBookingService) Execute(ctx context.Context, reference string, req Request) (Result, error) {
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	if reference == "" {
		return Result{}, errors.New("reference is required")
	}
	digest, err := RequestDigest(req)
	if err != nil {
		return Result{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if old, ok := s.calls[reference]; ok {
		if old.digest != digest {
			return Result{}, errors.New("reference reused for a different request")
		}
		return old.result, nil
	}
	result := Result{Reference: reference, Status: "booked", BookingID: fmt.Sprintf("booking-%s", digest[:12])}
	if req.Kind == "cancel" {
		result.Status = "cancelled"
		result.BookingID = req.BookingID
	}
	s.calls[reference] = entry{digest, result}
	return result, nil
}
func (s *FixedBookingService) Lookup(ctx context.Context, reference string) (Result, bool, error) {
	if err := ctx.Err(); err != nil {
		return Result{}, false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.calls[reference]
	return e.result, ok, nil
}
