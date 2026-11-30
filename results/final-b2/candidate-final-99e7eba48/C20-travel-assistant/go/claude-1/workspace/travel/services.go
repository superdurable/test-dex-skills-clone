package travel

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// ModelRequest is what the language model receives: a summary plus recent messages.
type ModelRequest struct {
	Model    string    `json:"model"`
	Summary  string    `json:"summary"`
	Messages []Message `json:"messages"`
}

// ModelResponse is a final text answer or one tool call.
type ModelResponse struct {
	Text string
	Call *ToolCall
}

// Services are the external systems. The application injects them; here they return fixed results.
type Services interface {
	// Generate streams text through emit and returns the final response.
	Generate(ctx context.Context, req ModelRequest, emit func(delta string)) (ModelResponse, error)
	Summarize(ctx context.Context, previous string, messages []Message) (string, error)
	SearchFlights(ctx context.Context, args map[string]string) (string, error)
	ReadPolicy(ctx context.Context, topic string) (string, error)
	// BookFlight and CancelBooking charge or credit the company card. The service accepts a
	// caller-chosen reference and returns the same result for a repeated reference.
	BookFlight(ctx context.Context, reference string, args map[string]string) (string, error)
	CancelBooking(ctx context.Context, reference string, args map[string]string) (string, error)
}

// ErrDefinite marks a service failure that proves nothing was charged (for example sold out).
var ErrDefinite = errors.New("definite service failure")

// FixedServices returns fixed results. It stands in for every external service.
// A flight id "XY-TIMEOUT" books successfully but times out once on the first call, to exercise
// the "service may time out after booking" path. A user text containing "slow" streams slowly.
type FixedServices struct {
	mu       sync.Mutex
	results  map[string]string // reference -> result (the service's idempotency store)
	timedOut map[string]bool
	// BookCalls counts calls that reached the booking service, per reference (for tests).
	BookCalls map[string]int
}

func NewFixedServices() *FixedServices {
	return &FixedServices{results: map[string]string{}, timedOut: map[string]bool{}, BookCalls: map[string]int{}}
}

func (s *FixedServices) Generate(ctx context.Context, req ModelRequest, emit func(string)) (ModelResponse, error) {
	tag := "[" + req.Model + "] "
	last := Message{}
	if n := len(req.Messages); n > 0 {
		last = req.Messages[n-1]
	}
	var resp ModelResponse
	switch {
	case last.Kind == KindToolResult:
		resp.Text = tag + "Done. " + last.Text
	case last.Kind == KindStopped || last.Role != RoleUser:
		resp.Text = tag + "How can I help with your trip?"
	default:
		text := strings.ToLower(last.Text)
		id := fmt.Sprintf("call-%d-%d", last.TurnID, len(req.Messages))
		switch {
		case strings.Contains(text, "search"):
			resp.Call = &ToolCall{ID: id, Name: ToolSearchFlights, Args: map[string]string{"origin": "SFO", "destination": "JFK", "date": "2026-12-01"}}
		case strings.Contains(text, "policy"):
			resp.Call = &ToolCall{ID: id, Name: ToolReadPolicy, Args: map[string]string{"topic": "flights"}}
		case strings.Contains(text, "book"):
			flight := "UA100"
			if strings.Contains(text, "timeout") {
				flight = "XY-TIMEOUT"
			}
			resp.Call = &ToolCall{ID: id, Name: ToolBookFlight, Args: map[string]string{"flight_id": flight, "passenger": "employee"}}
		case strings.Contains(text, "cancel"):
			resp.Call = &ToolCall{ID: id, Name: ToolCancelBooking, Args: map[string]string{"booking_id": "BK-UA100"}}
		default:
			resp.Text = tag + "You said: " + last.Text
		}
		if strings.Contains(text, "slow") && resp.Call == nil {
			resp.Text = tag + strings.Repeat("this is a slow answer ", 10)
		}
	}
	slow := strings.Contains(strings.ToLower(last.Text), "slow")
	for _, word := range strings.SplitAfter(resp.Text, " ") {
		if err := ctx.Err(); err != nil {
			return ModelResponse{}, err
		}
		emit(word)
		if slow {
			select {
			case <-time.After(300 * time.Millisecond):
			case <-ctx.Done():
				return ModelResponse{}, ctx.Err()
			}
		}
	}
	return resp, nil
}

func (s *FixedServices) Summarize(_ context.Context, previous string, messages []Message) (string, error) {
	if len(messages) == 0 {
		return previous, nil
	}
	return strings.TrimSpace(previous + fmt.Sprintf(" [summary of messages %d-%d]", messages[0].Seq, messages[len(messages)-1].Seq)), nil
}

func (s *FixedServices) SearchFlights(_ context.Context, args map[string]string) (string, error) {
	return fmt.Sprintf("Flights %s->%s on %s: UA100 $420 08:00; DL200 $455 11:30; XY-TIMEOUT $390 14:10.", args["origin"], args["destination"], args["date"]), nil
}

func (s *FixedServices) ReadPolicy(_ context.Context, topic string) (string, error) {
	return "Travel policy (" + topic + "): economy fare, book 14 days ahead, max $500 per domestic flight.", nil
}

func (s *FixedServices) BookFlight(_ context.Context, reference string, args map[string]string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.BookCalls[reference]++
	result, done := s.results[reference]
	if !done {
		result = fmt.Sprintf("Booked %s for %s, confirmation BK-%s, reference %s.", args["flight_id"], args["passenger"], args["flight_id"], reference)
		s.results[reference] = result
	}
	if args["flight_id"] == "XY-TIMEOUT" && !s.timedOut[reference] {
		s.timedOut[reference] = true
		return "", context.DeadlineExceeded // booked, but the reply was lost
	}
	return result, nil
}

func (s *FixedServices) CancelBooking(_ context.Context, reference string, args map[string]string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	result, done := s.results[reference]
	if !done {
		result = fmt.Sprintf("Cancelled booking %s, credit issued, reference %s.", args["booking_id"], reference)
		s.results[reference] = result
	}
	return result, nil
}
