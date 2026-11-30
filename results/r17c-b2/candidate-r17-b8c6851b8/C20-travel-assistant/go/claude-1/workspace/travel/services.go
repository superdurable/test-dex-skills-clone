package travel

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Services calls the provided flight, policy, booking and language-model services.
type Services struct {
	base string
	http *http.Client
}

// NewServices uses the base URL of the provided services (DEX_TEST_SERVICES_URL).
func NewServices(base string) *Services {
	return &Services{base: strings.TrimRight(base, "/"), http: &http.Client{Timeout: 60 * time.Second}}
}

// PermanentError marks a provider answer that a retry cannot change.
type PermanentError struct{ Msg string }

func (e *PermanentError) Error() string { return e.Msg }

func (s *Services) do(ctx context.Context, method, path string, q url.Values, body any) ([]byte, int, error) {
	u := s.base + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, rd)
	if err != nil {
		return nil, 0, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.http.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return b, resp.StatusCode, err
}

// classify turns a non-200 answer into a retryable or permanent error.
func classify(status int, b []byte) error {
	msg := fmt.Sprintf("service answered %d: %s", status, strings.TrimSpace(string(b)))
	if status >= 400 && status < 500 && status != 408 && status != 429 {
		return &PermanentError{Msg: msg}
	}
	return errors.New(msg)
}

// SearchFlights is read-only.
func (s *Services) SearchFlights(ctx context.Context, origin, dest, date string) (string, error) {
	q := url.Values{"origin": {origin}, "destination": {dest}}
	if date != "" {
		q.Set("date", date)
	}
	b, st, err := s.do(ctx, http.MethodGet, "/flights/search", q, nil)
	if err != nil {
		return "", err
	}
	if st != 200 {
		return "", classify(st, b)
	}
	return string(b), nil
}

// ReadPolicy is read-only.
func (s *Services) ReadPolicy(ctx context.Context, topic string) (string, error) {
	q := url.Values{}
	if topic != "" {
		q.Set("topic", topic)
	}
	b, st, err := s.do(ctx, http.MethodGet, "/travel-policy", q, nil)
	if err != nil {
		return "", err
	}
	if st != 200 {
		return "", classify(st, b)
	}
	return string(b), nil
}

// Book charges the company card once per reference. A timeout answer is an error to retry with the same reference.
func (s *Services) Book(ctx context.Context, reference, requestID, employee, flight, date string) (string, error) {
	body := map[string]any{"reference": reference, "request_id": requestID, "employee": employee, "flight_number": flight}
	if date != "" {
		body["date"] = date
	}
	b, st, err := s.do(ctx, http.MethodPost, "/booking/bookings", nil, body)
	if err != nil {
		return "", err
	}
	if st != 200 {
		return "", classify(st, b)
	}
	return string(b), nil
}

// Cancel credits the company card once per reference.
func (s *Services) Cancel(ctx context.Context, reference, requestID, employee, booking string) (string, error) {
	body := map[string]any{"reference": reference, "request_id": requestID, "employee": employee, "booking_number": booking}
	b, st, err := s.do(ctx, http.MethodPost, "/booking/cancellations", nil, body)
	if err != nil {
		return "", err
	}
	if st != 200 {
		return "", classify(st, b)
	}
	return string(b), nil
}

// ---- language model ----

type chatToolCall struct {
	ID       string `json:"id,omitempty"`
	Type     string `json:"type,omitempty"`
	Index    int    `json:"index"`
	Function struct {
		Name      string `json:"name,omitempty"`
		Arguments string `json:"arguments,omitempty"`
	} `json:"function"`
}

type chatMessage struct {
	Role       string         `json:"role"`
	Content    *string        `json:"content"`
	ToolCalls  []chatToolCall `json:"tool_calls,omitempty"`
	ToolCallID string         `json:"tool_call_id,omitempty"`
}

func text(s string) *string { return &s }

var toolDefs = []map[string]any{
	fn("search_flights", "Search flights between two airports on a date.", map[string]any{
		"origin": str(), "destination": str(), "date": str()}, "origin", "destination"),
	fn("read_travel_policy", "Read the company travel policy for a topic.", map[string]any{"topic": str()}),
	fn("book_flight", "Book a flight. Needs the employee's approval. Charges the company card.", map[string]any{
		"flight_number": str(), "date": str()}, "flight_number"),
	fn("cancel_booking", "Cancel a booking. Needs the employee's approval. Credits the company card.", map[string]any{
		"booking_number": str()}, "booking_number"),
}

func str() map[string]any { return map[string]any{"type": "string"} }
func fn(name, desc string, props map[string]any, required ...string) map[string]any {
	if required == nil {
		required = []string{}
	}
	return map[string]any{"type": "function", "function": map[string]any{
		"name": name, "description": desc,
		"parameters": map[string]any{"type": "object", "properties": props, "required": required},
	}}
}

// ChatResult is the model's answer.
type ChatResult struct {
	Text string
	Call *ToolCall // the first requested tool call, if any (ID empty)
}

// Chat streams one completion and calls onDelta for each text piece.
func (s *Services) Chat(ctx context.Context, model string, msgs []chatMessage, withTools bool, onDelta func(string)) (*ChatResult, error) {
	req := map[string]any{"model": model, "messages": msgs, "stream": true}
	if withTools {
		req["tools"] = toolDefs
	}
	b, _ := json.Marshal(req)
	hreq, err := http.NewRequestWithContext(ctx, http.MethodPost, s.base+"/llm/v1/chat/completions", bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	hreq.Header.Set("Content-Type", "application/json")
	// No overall client timeout for a stream; the context bounds it.
	resp, err := (&http.Client{}).Do(hreq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		eb, _ := io.ReadAll(resp.Body)
		return nil, classify(resp.StatusCode, eb)
	}
	res := &ChatResult{}
	var sb strings.Builder
	var call *ToolCall
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 64*1024), 4<<20)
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
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content   *string        `json:"content"`
					ToolCalls []chatToolCall `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			return nil, fmt.Errorf("bad stream chunk: %w", err)
		}
		for _, c := range chunk.Choices {
			if c.Delta.Content != nil && *c.Delta.Content != "" {
				sb.WriteString(*c.Delta.Content)
				if onDelta != nil {
					onDelta(*c.Delta.Content)
				}
			}
			for _, tc := range c.Delta.ToolCalls {
				if tc.Index != 0 { // only the first call is used
					continue
				}
				if call == nil {
					call = &ToolCall{}
				}
				if tc.Function.Name != "" {
					call.Name = tc.Function.Name
				}
				call.Arguments += tc.Function.Arguments
			}
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !done {
		return nil, errors.New("model stream ended early")
	}
	res.Text = sb.String()
	if call != nil && call.Name != "" {
		if strings.TrimSpace(call.Arguments) == "" {
			call.Arguments = "{}"
		}
		res.Call = call
	}
	return res, nil
}
