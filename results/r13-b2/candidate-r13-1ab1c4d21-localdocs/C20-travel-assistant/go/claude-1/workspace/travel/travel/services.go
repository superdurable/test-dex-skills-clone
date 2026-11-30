package travel

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// Services calls the provided LLM, flight search, policy and booking services.
type Services struct {
	BaseURL string
	HTTP    *http.Client
}

func NewServices(baseURL string) *Services {
	return &Services{BaseURL: strings.TrimRight(baseURL, "/"), HTTP: &http.Client{}}
}

// PermanentError is a service answer that retrying cannot fix.
type PermanentError struct{ Msg string }

func (e *PermanentError) Error() string { return e.Msg }

type chatMessage struct {
	Role       string         `json:"role"`
	Content    *string        `json:"content"`
	ToolCalls  []chatToolCall `json:"tool_calls,omitempty"`
	ToolCallID string         `json:"tool_call_id,omitempty"`
}
type chatToolCall struct {
	Index    int    `json:"index"`
	ID       string `json:"id,omitempty"`
	Type     string `json:"type,omitempty"`
	Function struct {
		Name      string `json:"name,omitempty"`
		Arguments string `json:"arguments,omitempty"`
	} `json:"function"`
}

func str(s string) *string { return &s }

var toolDefs = []map[string]any{
	tool("search_flights", "Search flights", map[string]any{"origin": "string", "destination": "string", "date": "string"}),
	tool("read_travel_policy", "Read the company travel policy", map[string]any{"topic": "string"}),
	tool("book_flight", "Book a flight (charges the company card)", map[string]any{"flight_number": "string", "date": "string"}),
	tool("cancel_booking", "Cancel a booking (credits the company card)", map[string]any{"booking_number": "string"}),
}

func tool(name, desc string, props map[string]any) map[string]any {
	p := map[string]any{}
	for k, t := range props {
		p[k] = map[string]any{"type": t}
	}
	return map[string]any{"type": "function", "function": map[string]any{
		"name": name, "description": desc,
		"parameters": map[string]any{"type": "object", "properties": p},
	}}
}

// ModelReply is the assembled answer of one model call.
type ModelReply struct {
	Text string
	Tool *struct{ Name, Arguments string }
}

// Chat runs one completion. When onDelta is non-nil the answer is streamed.
func (s *Services) Chat(ctx context.Context, model string, msgs []chatMessage, withTools bool, onDelta func(string)) (*ModelReply, error) {
	body := map[string]any{"model": model, "messages": msgs, "stream": onDelta != nil}
	if withTools {
		body["tools"] = toolDefs
	}
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequestWithContext(ctx, "POST", s.BaseURL+"/llm/v1/chat/completions", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("llm status %d: %s", resp.StatusCode, b)
	}
	reply := &ModelReply{}
	if onDelta == nil {
		var out struct {
			Choices []struct {
				Message chatMessage `json:"message"`
			} `json:"choices"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			return nil, err
		}
		if len(out.Choices) == 0 {
			return nil, fmt.Errorf("llm returned no choices")
		}
		m := out.Choices[0].Message
		if m.Content != nil {
			reply.Text = *m.Content
		}
		if len(m.ToolCalls) > 0 {
			reply.Tool = &struct{ Name, Arguments string }{m.ToolCalls[0].Function.Name, m.ToolCalls[0].Function.Arguments}
		}
		return reply, nil
	}
	var name, args strings.Builder
	var text strings.Builder
	sawTool := false
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 1<<20), 1<<24)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}
		var ch struct {
			Choices []struct {
				Delta chatMessage `json:"delta"`
			} `json:"choices"`
		}
		if json.Unmarshal([]byte(data), &ch) != nil || len(ch.Choices) == 0 {
			continue
		}
		d := ch.Choices[0].Delta
		if d.Content != nil && *d.Content != "" {
			text.WriteString(*d.Content)
			onDelta(*d.Content)
		}
		for _, tc := range d.ToolCalls {
			if tc.Index != 0 {
				continue // only the first tool call is acted on
			}
			sawTool = true
			name.WriteString(tc.Function.Name)
			args.WriteString(tc.Function.Arguments)
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	reply.Text = text.String()
	if sawTool && name.Len() > 0 {
		reply.Tool = &struct{ Name, Arguments string }{name.String(), args.String()}
	}
	return reply, nil
}

func (s *Services) do(ctx context.Context, method, path string, body any) (string, error) {
	var rd io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rd = bytes.NewReader(raw)
	}
	req, _ := http.NewRequestWithContext(ctx, method, s.BaseURL+path, rd)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return string(b), nil
	case resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != 408 && resp.StatusCode != 429:
		return "", &PermanentError{Msg: fmt.Sprintf("status %d: %s", resp.StatusCode, b)}
	default:
		return "", fmt.Errorf("status %d: %s", resp.StatusCode, b) // retried
	}
}

func argString(args map[string]any, k string) string {
	v, _ := args[k].(string)
	return v
}

// RunReadTool runs search_flights or read_travel_policy.
func (s *Services) RunReadTool(ctx context.Context, name, arguments string) (string, error) {
	var a map[string]any
	_ = json.Unmarshal([]byte(arguments), &a)
	switch name {
	case "search_flights":
		q := url.Values{"origin": {argString(a, "origin")}, "destination": {argString(a, "destination")}}
		if d := argString(a, "date"); d != "" {
			q.Set("date", d)
		}
		return s.do(ctx, "GET", "/flights/search?"+q.Encode(), nil)
	case "read_travel_policy":
		q := url.Values{}
		if t := argString(a, "topic"); t != "" {
			q.Set("topic", t)
		}
		return s.do(ctx, "GET", "/travel-policy?"+q.Encode(), nil)
	}
	return "", &PermanentError{Msg: "unknown tool " + name}
}

// RunWriteTool books or cancels. reference is the caller-chosen idempotency reference.
func (s *Services) RunWriteTool(ctx context.Context, name, arguments, reference, requestID, employee string) (string, error) {
	var a map[string]any
	_ = json.Unmarshal([]byte(arguments), &a)
	switch name {
	case "book_flight":
		return s.do(ctx, "POST", "/booking/bookings", map[string]any{
			"reference": reference, "request_id": requestID, "employee": employee,
			"flight_number": argString(a, "flight_number"), "date": argString(a, "date")})
	case "cancel_booking":
		return s.do(ctx, "POST", "/booking/cancellations", map[string]any{
			"reference": reference, "request_id": requestID, "employee": employee,
			"booking_number": argString(a, "booking_number")})
	}
	return "", &PermanentError{Msg: "unknown tool " + name}
}
