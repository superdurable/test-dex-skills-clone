package travelassistant

import (
	"context"
	"fmt"
	"strings"
)

// Model choices an employee can switch between.
const (
	ModelChoiceFast    = "fast"
	ModelChoiceCareful = "careful"
)

const summaryMaxBytes = 4000

// Tool names the language model may call.
const (
	ToolSearchFlights    = "search_flights"
	ToolReadTravelPolicy = "read_travel_policy"
	ToolBookFlight       = "book_flight"
	ToolCancelBooking    = "cancel_booking"
)

// IsReadOnlyTool reports whether a tool only reads, so it runs without approval and may retry.
func IsReadOnlyTool(toolName string) bool {
	return toolName == ToolSearchFlights || toolName == ToolReadTravelPolicy
}

// IsCardTool reports whether a tool charges or credits the company card.
func IsCardTool(toolName string) bool {
	return toolName == ToolBookFlight || toolName == ToolCancelBooking
}

// TravelModelRequest is the model input the Flow rebuilds for every call.
type TravelModelRequest struct {
	ModelChoice    string
	Summary        string
	RecentMessages []ConversationMessage
}

// TravelModelReply is one model answer: text plus the tool calls it asks for.
type TravelModelReply struct {
	Text      string
	ToolCalls []RequestedToolCall
}

// TravelLanguageModel is the language model behind the assistant.
type TravelLanguageModel interface {
	// AnswerTravelRequest streams text deltas through writeDelta and returns the full reply.
	AnswerTravelRequest(ctx context.Context, request TravelModelRequest, writeDelta func(string) error) (TravelModelReply, error)
	// SummarizeConversation folds older messages into the running summary.
	SummarizeConversation(ctx context.Context, previousSummary string, messages []ConversationMessage) (string, error)
}

// TravelServices are the flight, policy, and booking systems.
type TravelServices interface {
	SearchFlights(ctx context.Context, arguments map[string]string) (string, error)
	ReadTravelPolicy(ctx context.Context, arguments map[string]string) (string, error)
	// BookFlight charges the company card; reference is chosen by the caller and deduplicates retries.
	BookFlight(ctx context.Context, arguments map[string]string, reference string) (string, error)
	// CancelBooking credits the company card; reference is chosen by the caller and deduplicates retries.
	CancelBooking(ctx context.Context, arguments map[string]string, reference string) (string, error)
}

// FakeTravelLanguageModel returns fixed answers: it searches first, then proposes a booking, then confirms.
type FakeTravelLanguageModel struct{}

func (FakeTravelLanguageModel) AnswerTravelRequest(
	ctx context.Context,
	request TravelModelRequest,
	writeDelta func(string) error,
) (TravelModelReply, error) {
	reply := fakeTravelReply(request)
	for _, word := range strings.SplitAfter(reply.Text, " ") {
		if err := ctx.Err(); err != nil {
			return TravelModelReply{}, err
		}
		if err := writeDelta(word); err != nil {
			return TravelModelReply{}, err
		}
	}
	return reply, nil
}

func (FakeTravelLanguageModel) SummarizeConversation(
	_ context.Context,
	previousSummary string,
	messages []ConversationMessage,
) (string, error) {
	// A real summarizer rewrites the summary within a size budget; this fake keeps the newest part.
	summary := fmt.Sprintf("%s [%d earlier messages about trips and bookings]", previousSummary, len(messages))
	if len(summary) > summaryMaxBytes {
		summary = summary[len(summary)-summaryMaxBytes:]
	}
	return summary, nil
}

func fakeTravelReply(request TravelModelRequest) TravelModelReply {
	if len(request.RecentMessages) == 0 {
		return TravelModelReply{Text: "How can I help with your trip?"}
	}
	last := request.RecentMessages[len(request.RecentMessages)-1]
	switch {
	case last.Role == RoleUser:
		return TravelModelReply{
			Text: "Let me check the policy and search flights.",
			ToolCalls: []RequestedToolCall{
				{ToolName: ToolReadTravelPolicy, Arguments: map[string]string{"topic": "flights"}},
				{ToolName: ToolSearchFlights, Arguments: map[string]string{"from": "SFO", "to": "JFK"}},
			},
		}
	case last.Role == RoleTool && last.ToolName == ToolSearchFlights:
		return TravelModelReply{
			Text:      "Flight DX100 fits the policy. I need your approval to book it.",
			ToolCalls: []RequestedToolCall{{ToolName: ToolBookFlight, Arguments: map[string]string{"flight": "DX100"}}},
		}
	default:
		return TravelModelReply{Text: fmt.Sprintf("Done (%s model): %s", request.ModelChoice, last.Text)}
	}
}

// FakeTravelServices returns fixed results; booking and cancelling echo the caller's reference.
type FakeTravelServices struct{}

func (FakeTravelServices) SearchFlights(context.Context, map[string]string) (string, error) {
	return "DX100 SFO-JFK 09:00 $420; DX200 SFO-JFK 13:00 $510", nil
}

func (FakeTravelServices) ReadTravelPolicy(context.Context, map[string]string) (string, error) {
	return "Economy class only; flights under $600 need no manager sign-off.", nil
}

func (FakeTravelServices) BookFlight(_ context.Context, arguments map[string]string, reference string) (string, error) {
	return fmt.Sprintf("Booked %s, booking reference %s, charged $420.", arguments["flight"], reference), nil
}

func (FakeTravelServices) CancelBooking(_ context.Context, arguments map[string]string, reference string) (string, error) {
	return fmt.Sprintf("Cancelled booking %s, credit reference %s.", arguments["booking"], reference), nil
}
