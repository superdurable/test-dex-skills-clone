// Package fakes holds the fixed-result stand-ins for the external services.
// Nothing here calls a real service.
package fakes

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	"travelassistant/travel"
)

func Services() (travel.Services, *Booking) {
	booking := NewBooking()
	return travel.Services{Model: Model{}, Summarizer: Summarizer{}, Travel: Travel{}, Booking: booking}, booking
}

// Model answers from the last message. "fast" and "careful" differ only by a
// prefix so a test can see which one answered. Scripted by keywords:
//
//	search -> search_flights   policy -> read_travel_policy
//	book   -> book_flight      cancel BK-123 -> cancel_booking
//	"slow" streams for a few seconds (to press Stop mid-answer).
type Model struct{}

var bookingID = regexp.MustCompile(`BK-[A-Za-z0-9]+`)

func (Model) Generate(ctx context.Context, request travel.ModelRequest, onDelta func(string)) (travel.ModelResponse, error) {
	prefix := "[" + request.Model + "] "
	last := travel.Message{}
	if n := len(request.Messages); n > 0 {
		last = request.Messages[n-1]
	}
	say := func(text string, slow bool) (travel.ModelResponse, error) {
		for _, word := range strings.SplitAfter(prefix+text, " ") {
			select {
			case <-ctx.Done():
				return travel.ModelResponse{}, ctx.Err()
			case <-time.After(map[bool]time.Duration{true: 400 * time.Millisecond, false: 0}[slow]):
			}
			onDelta(word)
		}
		return travel.ModelResponse{Text: prefix + text}, nil
	}
	call := func(name string, args any) (travel.ModelResponse, error) {
		raw, _ := json.Marshal(args)
		text := "Let me check that."
		onDelta(prefix + text)
		return travel.ModelResponse{Text: prefix + text, ToolCalls: []travel.ToolCall{{Name: name, Args: raw}}}, nil
	}
	if last.Role == "tool" {
		return say("Done. Result: "+last.Text, false)
	}
	text := strings.ToLower(last.Text)
	switch {
	case strings.Contains(text, "cancel"):
		id := bookingID.FindString(last.Text)
		if id == "" {
			id = "BK-1"
		}
		return call(travel.ToolCancelBooking, travel.CancelBookingArgs{BookingID: id})
	case strings.Contains(text, "book"):
		destination := "LHR"
		if strings.Contains(text, "slow") {
			destination = "SLOW"
		}
		if strings.Contains(text, "timeout") {
			destination = "TIMEOUT" // the booking service books, then times out
		}
		return call(travel.ToolBookFlight, travel.BookFlightArgs{FlightID: "FL-100", Passenger: "A. Traveler", Destination: destination})
	case strings.Contains(text, "search"):
		return call(travel.ToolSearchFlights, travel.SearchFlightsArgs{From: "SFO", To: "LHR", Date: "2027-03-01"})
	case strings.Contains(text, "policy"):
		return call(travel.ToolReadPolicy, map[string]string{"topic": "flights"})
	case strings.Contains(text, "slow"):
		return say("This is a long answer that is written slowly so that it can be stopped while it is still being written.", true)
	}
	return say("Hello! I can search flights, read the travel policy, book and cancel.", false)
}

type Summarizer struct{}

func (Summarizer) Summarize(_ context.Context, previous string, messages []travel.Message) (string, error) {
	if len(messages) == 0 {
		return previous, nil
	}
	return fmt.Sprintf("%s[summary of seq %d-%d: %d messages]", previous, messages[0].Seq, messages[len(messages)-1].Seq, len(messages)), nil
}

type Travel struct{}

func (Travel) SearchFlights(_ context.Context, args travel.SearchFlightsArgs) (string, error) {
	return fmt.Sprintf(`{"flights":[{"id":"FL-100","from":%q,"to":%q,"date":%q,"priceUsd":740},{"id":"FL-200","from":%q,"to":%q,"date":%q,"priceUsd":910}]}`,
		args.From, args.To, args.Date, args.From, args.To, args.Date), nil
}

func (Travel) ReadTravelPolicy(_ context.Context, topic string) (string, error) {
	return fmt.Sprintf(`{"topic":%q,"policy":"Economy class for flights under 6 hours; book at least 14 days ahead."}`, topic), nil
}

// Booking is idempotent per reference, like the real service is specified to
// be. Effects counts real charges/credits so tests can prove "never twice".
type Booking struct {
	mu      sync.Mutex
	results map[string]string
	timeout map[string]bool
	effects map[string]int
}

func NewBooking() *Booking {
	return &Booking{results: map[string]string{}, timeout: map[string]bool{}, effects: map[string]int{}}
}

// Effects returns how many times each reference really charged or credited.
func (b *Booking) Effects() map[string]int {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := map[string]int{}
	for k, v := range b.effects {
		out[k] = v
	}
	return out
}

func (b *Booking) apply(reference, result string, timesOutOnce bool) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if existing, done := b.results[reference]; done {
		return existing, nil
	}
	b.results[reference] = result
	b.effects[reference]++
	if timesOutOnce && !b.timeout[reference] {
		b.timeout[reference] = true
		return "", travel.ErrBookingTimeout // booked, but the caller never hears
	}
	return result, nil
}

func (b *Booking) BookFlight(ctx context.Context, reference string, args travel.BookFlightArgs) (string, error) {
	if args.Destination == "SLOW" { // a slow booking, so a test can press Stop while it runs
		time.Sleep(2 * time.Second)
	}
	result := fmt.Sprintf(`{"status":"booked","bookingId":"BK-%s","flightId":%q,"chargedUsd":740,"reference":%q}`, shortHash(reference), args.FlightID, reference)
	return b.apply(reference, result, args.Destination == "TIMEOUT")
}

func (b *Booking) CancelBooking(_ context.Context, reference string, args travel.CancelBookingArgs) (string, error) {
	result := fmt.Sprintf(`{"status":"cancelled","bookingId":%q,"creditedUsd":740,"reference":%q}`, args.BookingID, reference)
	return b.apply(reference, result, false)
}

func shortHash(s string) string {
	var h uint32 = 2166136261
	for i := 0; i < len(s); i++ {
		h = (h ^ uint32(s[i])) * 16777619
	}
	return fmt.Sprintf("%08x", h)
}
