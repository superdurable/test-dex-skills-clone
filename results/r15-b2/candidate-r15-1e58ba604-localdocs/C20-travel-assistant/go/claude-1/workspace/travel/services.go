package travel

import (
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

// PermanentError is a provider answer that retrying cannot fix.
type PermanentError struct{ Msg string }

func (e *PermanentError) Error() string { return e.Msg }

func (s *Services) do(ctx context.Context, method, path string, query url.Values, body any) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	u := s.BaseURL + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, rd)
	if err != nil {
		return "", err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 == 2 {
		return string(data), nil
	}
	msg := fmt.Sprintf("%s %s: HTTP %d: %s", method, path, resp.StatusCode, strings.TrimSpace(string(data)))
	if resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != 408 && resp.StatusCode != 429 {
		return "", &PermanentError{Msg: msg}
	}
	return "", fmt.Errorf("%s", msg)
}

func (s *Services) SearchFlights(ctx context.Context, origin, destination, date string) (string, error) {
	q := url.Values{"origin": {origin}, "destination": {destination}}
	if date != "" {
		q.Set("date", date)
	}
	return s.do(ctx, http.MethodGet, "/flights/search", q, nil)
}

func (s *Services) ReadPolicy(ctx context.Context, topic string) (string, error) {
	q := url.Values{}
	if topic != "" {
		q.Set("topic", topic)
	}
	return s.do(ctx, http.MethodGet, "/travel-policy", q, nil)
}

// BookFlight is idempotent in reference: repeats are one booking.
func (s *Services) BookFlight(ctx context.Context, reference, requestID, employee, flight, date string) (string, error) {
	return s.do(ctx, http.MethodPost, "/booking/bookings", nil, map[string]any{
		"reference": reference, "request_id": requestID, "employee": employee,
		"flight_number": flight, "date": date,
	})
}

// CancelBooking is idempotent in reference: repeats are one cancellation.
func (s *Services) CancelBooking(ctx context.Context, reference, requestID, employee, booking string) (string, error) {
	return s.do(ctx, http.MethodPost, "/booking/cancellations", nil, map[string]any{
		"reference": reference, "request_id": requestID, "employee": employee,
		"booking_number": booking,
	})
}

// ---- language model (OpenAI-compatible, streaming) ----

type llmMessage struct {
	Role       string        `json:"role"`
	Content    *string       `json:"content"`
	ToolCalls  []llmToolCall `json:"tool_calls,omitempty"`
	ToolCallID string        `json:"tool_call_id,omitempty"`
}

type llmToolCall struct {
	Index    int    `json:"index"`
	ID       string `json:"id,omitempty"`
	Type     string `json:"type,omitempty"`
	Function struct {
		Name      string `json:"name,omitempty"`
		Arguments string `json:"arguments,omitempty"`
	} `json:"function"`
}

func strp(s string) *string { return &s }

// ModelResult is the committed outcome of one model call.
type ModelResult struct {
	Text  string    `json:"text,omitempty"`
	Tool  *ToolCall `json:"tool,omitempty"` // CallID is assigned at commit
	Error string    `json:"error,omitempty"`
}

var toolDefs = []map[string]any{
	fn("search_flights", "Search flights", map[string]any{"origin": "string", "destination": "string", "date": "string"}),
	fn("read_travel_policy", "Read the company travel policy", map[string]any{"topic": "string"}),
	fn("book_flight", "Book a flight; charges the company card; needs employee approval", map[string]any{"flight_number": "string", "date": "string"}),
	fn("cancel_booking", "Cancel a booking; credits the company card; needs employee approval", map[string]any{"booking_number": "string"}),
}

func fn(name, desc string, props map[string]any) map[string]any {
	p := map[string]any{}
	req := []string{}
	for k, t := range props {
		p[k] = map[string]any{"type": t}
		req = append(req, k)
	}
	return map[string]any{"type": "function", "function": map[string]any{
		"name": name, "description": desc,
		"parameters": map[string]any{"type": "object", "properties": p, "required": req},
	}}
}

// Chat streams one completion. onDelta receives text pieces as they arrive.
func (s *Services) Chat(ctx context.Context, model string, msgs []llmMessage, withTools bool, onDelta func(string) error) (*ModelResult, error) {
	body := map[string]any{"model": model, "messages": msgs, "stream": true}
	if withTools {
		body["tools"] = toolDefs
	}
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.BaseURL+"/llm/v1/chat/completions", bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		d, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("llm HTTP %d: %s", resp.StatusCode, d)
	}
	res := &ModelResult{}
	calls := map[int]*llmToolCall{}
	var text strings.Builder
	rd := newSSE(resp.Body)
	for {
		data, err := rd.next()
		if err == io.EOF || data == "[DONE]" {
			break
		}
		if err != nil {
			return nil, err
		}
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content   *string       `json:"content"`
					ToolCalls []llmToolCall `json:"tool_calls"`
				} `json:"delta"`
				Message struct {
					Content   *string       `json:"content"`
					ToolCalls []llmToolCall `json:"tool_calls"`
				} `json:"message"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			continue
		}
		for _, c := range chunk.Choices {
			content, tcs := c.Delta.Content, c.Delta.ToolCalls
			if content == nil && len(tcs) == 0 {
				content, tcs = c.Message.Content, c.Message.ToolCalls
			}
			if content != nil && *content != "" {
				text.WriteString(*content)
				if onDelta != nil {
					if err := onDelta(*content); err != nil {
						return nil, err
					}
				}
			}
			for _, tc := range tcs {
				cur := calls[tc.Index]
				if cur == nil {
					cur = &llmToolCall{}
					calls[tc.Index] = cur
				}
				if tc.Function.Name != "" {
					cur.Function.Name = tc.Function.Name
				}
				cur.Function.Arguments += tc.Function.Arguments
			}
		}
	}
	res.Text = text.String()
	if c := calls[0]; c != nil && c.Function.Name != "" {
		args := c.Function.Arguments
		if strings.TrimSpace(args) == "" {
			args = "{}"
		}
		res.Tool = &ToolCall{Name: c.Function.Name, Arguments: args}
	}
	return res, nil
}
