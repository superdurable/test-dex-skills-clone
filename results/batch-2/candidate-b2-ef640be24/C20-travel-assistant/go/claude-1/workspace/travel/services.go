package travel

import (
	"context"
	"encoding/json"
	"errors"
)

// The external services the Flow depends on. The application wires real
// implementations; this repository wires the fixed-result ones in ../fakes.

// ModelRequest is the whole model input: rebuilt from Dex state for every call.
type ModelRequest struct {
	Model    string    `json:"model"` // "fast" or "careful"
	System   string    `json:"system"`
	Summary  string    `json:"summary"`
	Messages []Message `json:"messages"`
}

type ModelResponse struct {
	Text      string     `json:"text"`
	ToolCalls []ToolCall `json:"toolCalls,omitempty"`
}

// LanguageModel streams text deltas through onDelta and returns the final message.
type LanguageModel interface {
	Generate(ctx context.Context, request ModelRequest, onDelta func(string)) (ModelResponse, error)
}

// Summarizer folds messages into the cumulative summary.
type Summarizer interface {
	Summarize(ctx context.Context, previousSummary string, messages []Message) (string, error)
}

type SearchFlightsArgs struct {
	From string `json:"from"`
	To   string `json:"to"`
	Date string `json:"date"`
}

// TravelTools are the read-only tools.
type TravelTools interface {
	SearchFlights(ctx context.Context, args SearchFlightsArgs) (string, error)
	ReadTravelPolicy(ctx context.Context, topic string) (string, error)
}

type BookFlightArgs struct {
	FlightID    string `json:"flightId"`
	Passenger   string `json:"passenger"`
	Destination string `json:"destination"`
}

type CancelBookingArgs struct {
	BookingID string `json:"bookingId"`
}

// ErrBookingTimeout means the outcome of a booking-service call is unknown.
var ErrBookingTimeout = errors.New("booking service timed out")

// BookingService charges and credits the company card. Both operations take a
// caller-chosen reference and are idempotent per reference: a repeat with the
// same reference returns the first result and never charges or credits again.
type BookingService interface {
	BookFlight(ctx context.Context, reference string, args BookFlightArgs) (string, error)
	CancelBooking(ctx context.Context, reference string, args CancelBookingArgs) (string, error)
}

type Services struct {
	Model      LanguageModel
	Summarizer Summarizer
	Travel     TravelTools
	Booking    BookingService
}

// Tool names the model may call.
const (
	ToolSearchFlights = "search_flights"
	ToolReadPolicy    = "read_travel_policy"
	ToolBookFlight    = "book_flight"
	ToolCancelBooking = "cancel_booking"
)

// needsApproval is true for the tools that move money.
func needsApproval(tool string) bool {
	return tool == ToolBookFlight || tool == ToolCancelBooking
}

func runReadTool(ctx context.Context, travel TravelTools, call ToolCall) (string, error) {
	switch call.Name {
	case ToolSearchFlights:
		var args SearchFlightsArgs
		if err := json.Unmarshal(call.Args, &args); err != nil {
			return `{"error":"invalid arguments"}`, nil
		}
		return travel.SearchFlights(ctx, args)
	case ToolReadPolicy:
		var args struct {
			Topic string `json:"topic"`
		}
		if err := json.Unmarshal(call.Args, &args); err != nil {
			return `{"error":"invalid arguments"}`, nil
		}
		return travel.ReadTravelPolicy(ctx, args.Topic)
	default:
		return `{"error":"unknown tool"}`, nil
	}
}

// runEffectTool performs the approved booking or cancellation. The reference
// is derived from durable identity, so every retry of this call reuses it.
func runEffectTool(ctx context.Context, booking BookingService, reference string, call ToolCall) (string, error) {
	switch call.Name {
	case ToolBookFlight:
		var args BookFlightArgs
		if err := json.Unmarshal(call.Args, &args); err != nil {
			return `{"status":"rejected","reason":"invalid arguments"}`, nil
		}
		return booking.BookFlight(ctx, reference, args)
	case ToolCancelBooking:
		var args CancelBookingArgs
		if err := json.Unmarshal(call.Args, &args); err != nil {
			return `{"status":"rejected","reason":"invalid arguments"}`, nil
		}
		return booking.CancelBooking(ctx, reference, args)
	default:
		return `{"status":"rejected","reason":"unknown tool"}`, nil
	}
}
