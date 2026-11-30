package travel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

var errEmptySummary = errors.New("model returned an empty summary")

func callID(seq int64, round int) string { return fmt.Sprintf("t%d-c%d", seq, round) }

func describe(c ToolCall) string {
	var a map[string]any
	_ = json.Unmarshal([]byte(c.Arguments), &a)
	s := func(k string) string { v, _ := a[k].(string); return v }
	switch c.Name {
	case "book_flight":
		d := "Book flight " + s("flight_number")
		if s("date") != "" {
			d += " on " + s("date")
		}
		return d + " (charges the company card)"
	case "cancel_booking":
		return "Cancel booking " + s("booking_number") + " (credits the company card)"
	}
	return c.Name + " " + c.Arguments
}

func lateNotice(o ToolOutcome) string {
	if o.IsError {
		return fmt.Sprintf("Earlier request %s (%s) finished after you stopped the answer. Result: %s", o.Name, o.CallID, o.Content)
	}
	return fmt.Sprintf("Earlier request %s (%s) finished after you stopped the answer. Result: %s", o.Name, o.CallID, o.Content)
}

func summaryPrompt(prev string, fold []Message) string {
	var b strings.Builder
	b.WriteString("Please summarize this conversation in a few sentences, keeping bookings, booking numbers and preferences.\n")
	if prev != "" {
		b.WriteString("Earlier summary: " + prev + "\n")
	}
	for _, m := range fold {
		c := m.Content
		if len(c) > 600 {
			c = c[:600] + "..."
		}
		b.WriteString(fmt.Sprintf("[%s] %s\n", m.Role, c))
		for _, tc := range m.ToolCalls {
			b.WriteString(fmt.Sprintf("[tool request] %s %s\n", tc.Name, tc.Arguments))
		}
	}
	return b.String()
}

// buildContext is the summary plus the recent messages: all the model receives.
func buildContext(employee string, sum SummaryState, recent []Message) []chatMessage {
	out := []chatMessage{{Role: "system", Content: text("You are a corporate travel assistant for employee " + employee +
		". Use the tools to search flights and read the travel policy. Booking and cancelling need the employee's approval, which the system asks for.")}}
	if sum.Text != "" {
		out = append(out, chatMessage{Role: "system", Content: text("Summary of the earlier conversation: " + sum.Text)})
	}
	seen := map[string]bool{}
	for _, m := range recent {
		switch m.Role {
		case "user":
			out = append(out, chatMessage{Role: "user", Content: text(m.Content)})
		case "assistant":
			cm := chatMessage{Role: "assistant"}
			if m.Content != "" || len(m.ToolCalls) == 0 {
				cm.Content = text(m.Content)
			}
			for _, tc := range m.ToolCalls {
				seen[tc.ID] = true
				c := chatToolCall{ID: tc.ID, Type: "function"}
				c.Function.Name, c.Function.Arguments = tc.Name, tc.Arguments
				cm.ToolCalls = append(cm.ToolCalls, c)
			}
			out = append(out, cm)
		case "tool":
			if seen[m.ToolCallID] { // drop results whose request left the window
				out = append(out, chatMessage{Role: "tool", ToolCallID: m.ToolCallID, Content: text(m.Content)})
			}
		}
	}
	return out
}

// callModel asks the language model and streams the answer.
type callModel struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
	svc *Services
}

func (callModel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 5 * time.Minute,
		HeartbeatTimeout:     2 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 3, TotalDuration: 15 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(modelFailed{}, nil),
	}
}

func (s callModel) Execute(ctx dex.Context, in TurnRef) (*dex.StepDecision, error) {
	t, ok, err := currentTurn(ctx, in.Seq)
	if err != nil {
		return nil, err
	}
	if !ok || t.StopRequested {
		return dex.DeadEnd(), nil
	}
	emp, err := getOr(ctx, Employee, "")
	if err != nil {
		return nil, err
	}
	sum, err := getOr(ctx, Summary, SummaryState{})
	if err != nil {
		return nil, err
	}
	recent, err := getOr(ctx, Recent, nil)
	if err != nil {
		return nil, err
	}
	emit(ctx, AnswerEvent{Turn: in.Seq, Kind: "start"})
	res, err := s.svc.Chat(ctx, t.Model, buildContext(emp, sum, recent), true, func(d string) {
		emit(ctx, AnswerEvent{Turn: in.Seq, Kind: "delta", Text: d})
	})
	if err != nil {
		return nil, err
	}
	return dex.GoTo(commitModelResult{}, ModelResult{Seq: in.Seq, Text: res.Text, Call: res.Call}), nil
}

// modelFailed records that the model could not answer.
type modelFailed struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
}

func (modelFailed) Execute(_ dex.Context, in TurnRef) (*dex.StepDecision, error) {
	return dex.GoTo(commitModelResult{}, ModelResult{Seq: in.Seq, Failed: true}), nil
}

func toolInfo(run ToolRun) (map[string]any, error) {
	var a map[string]any
	if err := json.Unmarshal([]byte(run.Arguments), &a); err != nil {
		return nil, &PermanentError{Msg: "invalid tool arguments: " + err.Error()}
	}
	return a, nil
}

func argStr(a map[string]any, k string) string { v, _ := a[k].(string); return v }

// runReadTool runs a read-only tool.
type runReadTool struct {
	dex.StepDefaultsNoWaitFor[ToolRun]
	svc *Services
}

func (runReadTool) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 3, TotalDuration: 10 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(readToolFailed{}, nil),
	}
}

func (s runReadTool) Execute(ctx dex.Context, run ToolRun) (*dex.StepDecision, error) {
	out := ToolOutcome{Seq: run.Seq, CallID: run.CallID, Name: run.Name}
	a, err := toolInfo(run)
	var content string
	if err == nil {
		switch run.Name {
		case "search_flights":
			content, err = s.svc.SearchFlights(ctx, argStr(a, "origin"), argStr(a, "destination"), argStr(a, "date"))
		case "read_travel_policy":
			content, err = s.svc.ReadPolicy(ctx, argStr(a, "topic"))
		default:
			err = &PermanentError{Msg: "unknown tool " + run.Name}
		}
	}
	var perm *PermanentError
	if errors.As(err, &perm) {
		out.IsError, out.Content = true, "Error: "+perm.Msg
	} else if err != nil {
		return nil, err
	} else {
		out.Content = content
	}
	return dex.GoTo(commitToolResult{}, out), nil
}

// readToolFailed reports a read-only tool that kept failing.
type readToolFailed struct {
	dex.StepDefaultsNoWaitFor[ToolRun]
}

func (readToolFailed) Execute(_ dex.Context, run ToolRun) (*dex.StepDecision, error) {
	return dex.GoTo(commitToolResult{}, ToolOutcome{Seq: run.Seq, CallID: run.CallID, Name: run.Name, IsError: true,
		Content: "Error: the service did not answer. Nothing was changed."}), nil
}

// runMutation books or cancels with the company card.
type runMutation struct {
	dex.StepDefaultsNoWaitFor[ToolRun]
	svc *Services
}

func (runMutation) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 2 * time.Second, BackoffCoefficient: 2, MaximumInterval: time.Minute, TotalDuration: 2 * time.Hour},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(mutationUnknown{}, nil),
	}
}

func (s runMutation) Execute(ctx dex.Context, run ToolRun) (*dex.StepDecision, error) {
	out := ToolOutcome{Seq: run.Seq, CallID: run.CallID, Name: run.Name, Mutation: true}
	a, err := toolInfo(run)
	emp, err2 := getOr(ctx, Employee, "")
	if err == nil {
		err = err2
	}
	// The reference is fixed by the approved request: every retry or repeat is one booking.
	ref := ctx.FlowID() + "/" + run.CallID
	var content string
	if err == nil {
		// Do not let a Stop or a timeout of the Flow cut the call short: it must finish.
		callCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 90*time.Second)
		defer cancel()
		switch run.Name {
		case "book_flight":
			content, err = s.svc.Book(callCtx, ref, run.CallID, emp, argStr(a, "flight_number"), argStr(a, "date"))
		case "cancel_booking":
			content, err = s.svc.Cancel(callCtx, ref, run.CallID, emp, argStr(a, "booking_number"))
		default:
			err = &PermanentError{Msg: "unknown tool " + run.Name}
		}
	}
	var perm *PermanentError
	if errors.As(err, &perm) {
		out.IsError, out.Content = true, "Error: "+perm.Msg+". Nothing was changed."
	} else if err != nil {
		return nil, err // timeouts too: retry with the same reference
	} else {
		out.Content = content
	}
	return dex.GoTo(commitToolResult{}, out), nil
}

// mutationUnknown reports a booking or cancellation whose outcome could not be confirmed.
type mutationUnknown struct {
	dex.StepDefaultsNoWaitFor[ToolRun]
}

func (mutationUnknown) Execute(ctx dex.Context, run ToolRun) (*dex.StepDecision, error) {
	return dex.GoTo(commitToolResult{}, ToolOutcome{Seq: run.Seq, CallID: run.CallID, Name: run.Name, Mutation: true, IsError: true,
		Content: "The booking service did not confirm. The outcome is unknown; reference " + ctx.FlowID() + "/" + run.CallID + ". Do not retry without checking."}), nil
}
