package app

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// Services calls the provided LLM, flight search, policy and booking services.
type Services struct {
	BaseURL string
	HTTP    *http.Client
}

func NewServicesFromEnv() (*Services, error) {
	base := strings.TrimRight(os.Getenv("DEX_TEST_SERVICES_URL"), "/")
	if base == "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL is not set")
	}
	return &Services{BaseURL: base, HTTP: &http.Client{}}, nil
}

type llmToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type llmMessage struct {
	Role       string        `json:"role"`
	Content    *string       `json:"content"`
	ToolCalls  []llmToolCall `json:"tool_calls,omitempty"`
	ToolCallID string        `json:"tool_call_id,omitempty"`
}

func textMsg(role, text string) llmMessage { return llmMessage{Role: role, Content: &text} }

func tool(name, desc string, props map[string]string, required ...string) map[string]any {
	p := map[string]any{}
	for k, v := range props {
		p[k] = map[string]any{"type": "string", "description": v}
	}
	return map[string]any{"type": "function", "function": map[string]any{
		"name": name, "description": desc,
		"parameters": map[string]any{"type": "object", "properties": p, "required": required},
	}}
}

var toolDefs = []map[string]any{
	tool("search_flights", "Search flights", map[string]string{"origin": "airport code", "destination": "airport code", "date": "YYYY-MM-DD"}, "origin", "destination"),
	tool("read_travel_policy", "Read the company travel policy", map[string]string{"topic": "policy topic"}),
	tool("book_flight", "Book a flight; charges the company card; needs employee approval", map[string]string{"flight_number": "flight number", "date": "YYYY-MM-DD"}, "flight_number"),
	tool("cancel_booking", "Cancel a booking; credits the company card; needs employee approval", map[string]string{"booking_number": "booking number"}, "booking_number"),
}

// Chat runs one completion. With onDelta set it streams and reports each text delta.
func (s *Services) Chat(ctx context.Context, model string, msgs []llmMessage, withTools bool, onDelta func(string) error) (string, []ToolCall, error) {
	body := map[string]any{"model": model, "messages": msgs, "stream": true}
	if withTools {
		body["tools"] = toolDefs
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.BaseURL+"/llm/v1/chat/completions", bytes.NewReader(raw))
	if err != nil {
		return "", nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return "", nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return "", nil, fmt.Errorf("llm status %d: %s", resp.StatusCode, b)
	}
	type partial struct{ name, args string }
	var text strings.Builder
	calls := map[int]*partial{}
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 1<<20), 8<<20)
	done := false
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			done = true
			break
		}
		var ch struct {
			Choices []struct {
				Delta struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Index    int    `json:"index"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(data), &ch); err != nil {
			return "", nil, fmt.Errorf("bad llm chunk: %w", err)
		}
		for _, c := range ch.Choices {
			if c.Delta.Content != "" {
				text.WriteString(c.Delta.Content)
				if onDelta != nil {
					if err := onDelta(c.Delta.Content); err != nil {
						return "", nil, err
					}
				}
			}
			for _, tc := range c.Delta.ToolCalls {
				p := calls[tc.Index]
				if p == nil {
					p = &partial{}
					calls[tc.Index] = p
				}
				if tc.Function.Name != "" {
					p.name = tc.Function.Name
				}
				p.args += tc.Function.Arguments
			}
		}
	}
	if err := sc.Err(); err != nil {
		return "", nil, err
	}
	if !done {
		return "", nil, fmt.Errorf("llm stream ended early") // a cut stream is retried, never half-used
	}
	var out []ToolCall
	for i := 0; i < len(calls); i++ {
		if p := calls[i]; p != nil && p.name != "" {
			out = append(out, ToolCall{Name: p.name, Arguments: p.args})
		}
	}
	return text.String(), out, nil
}

// PermanentError marks a provider answer that retrying cannot change.
type PermanentError struct{ Msg string }

func (e *PermanentError) Error() string { return e.Msg }

func (s *Services) do(req *http.Request) (string, error) {
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return string(b), nil
	case resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != 408 && resp.StatusCode != 429:
		return "", &PermanentError{Msg: fmt.Sprintf("status %d: %s", resp.StatusCode, b)}
	default:
		return "", fmt.Errorf("status %d: %s", resp.StatusCode, b)
	}
}

// RunReadTool performs a read-only, repeatable tool call.
func (s *Services) RunReadTool(ctx context.Context, name, args string) (string, error) {
	var a map[string]any
	_ = json.Unmarshal([]byte(args), &a)
	str := func(k string) string { v, _ := a[k].(string); return v }
	q := url.Values{}
	var path string
	switch name {
	case "search_flights":
		path = "/flights/search"
		q.Set("origin", str("origin"))
		q.Set("destination", str("destination"))
		if d := str("date"); d != "" {
			q.Set("date", d)
		}
	case "read_travel_policy":
		path = "/travel-policy"
		if t := str("topic"); t != "" {
			q.Set("topic", t)
		}
	default:
		return "", &PermanentError{Msg: "unknown tool " + name}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.BaseURL+path+"?"+q.Encode(), nil)
	if err != nil {
		return "", err
	}
	return s.do(req)
}

// RunWriteTool books or cancels. reference is the idempotency key chosen by us: the booking
// service treats every repeat with the same reference as one request.
func (s *Services) RunWriteTool(ctx context.Context, name, args, reference, employee string) (string, error) {
	var a map[string]any
	_ = json.Unmarshal([]byte(args), &a)
	str := func(k string) string { v, _ := a[k].(string); return v }
	payload := map[string]any{"reference": reference, "request_id": reference, "employee": employee}
	var path string
	switch name {
	case "book_flight":
		path = "/booking/bookings"
		payload["flight_number"] = str("flight_number")
		if d := str("date"); d != "" {
			payload["date"] = d
		}
	case "cancel_booking":
		path = "/booking/cancellations"
		payload["booking_number"] = str("booking_number")
	default:
		return "", &PermanentError{Msg: "unknown tool " + name}
	}
	raw, _ := json.Marshal(payload)
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.BaseURL+path, bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	return s.do(req)
}
