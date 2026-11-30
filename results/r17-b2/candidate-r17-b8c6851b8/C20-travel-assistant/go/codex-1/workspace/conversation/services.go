package conversation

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

type Services struct {
	base string
	http *http.Client
}

func NewServices(base string) (*Services, error) {
	u, err := url.Parse(base)
	if err != nil || u == nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &Services{
		base: strings.TrimRight(base, "/"),
		http: &http.Client{
			Timeout:       90 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

type toolSpec struct {
	description string
	path        string
	required    []string
	optional    []string
	mutation    bool
}

var tools = map[string]toolSpec{
	"search_flights":     {"Find flights between two airports.", "/flights/search", []string{"origin", "destination"}, []string{"date"}, false},
	"read_travel_policy": {"Read the company travel policy.", "/travel-policy", nil, []string{"topic"}, false},
	"book_flight":        {"Book a flight and charge the company card. Requires employee approval.", "/booking/bookings", []string{"flight_number"}, []string{"date"}, true},
	"cancel_booking":     {"Cancel a flight booking and credit the company card. Requires employee approval.", "/booking/cancellations", []string{"booking_number"}, nil, true},
}

type toolDefinition struct {
	Type     string `json:"type"`
	Function struct {
		Name        string         `json:"name"`
		Description string         `json:"description"`
		Parameters  map[string]any `json:"parameters"`
	} `json:"function"`
}

func toolDefinitions() []toolDefinition {
	definitions := make([]toolDefinition, 0, len(tools))
	for _, name := range []string{"search_flights", "read_travel_policy", "book_flight", "cancel_booking"} {
		spec := tools[name]
		var definition toolDefinition
		definition.Type = "function"
		definition.Function.Name = name
		definition.Function.Description = spec.description
		properties := make(map[string]map[string]string)
		for _, key := range spec.required {
			properties[key] = map[string]string{"type": "string"}
		}
		for _, key := range spec.optional {
			properties[key] = map[string]string{"type": "string"}
		}
		definition.Function.Parameters = map[string]any{
			"type": "object", "properties": properties, "additionalProperties": false,
		}
		if len(spec.required) > 0 {
			definition.Function.Parameters["required"] = spec.required
		}
		definitions = append(definitions, definition)
	}
	return definitions
}

func validatedArgs(call ToolCall) (json.RawMessage, error) {
	spec, known := tools[call.Function.Name]
	if !known || call.ID == "" || call.Type != "function" {
		return nil, errors.New("invalid travel tool call")
	}
	var args map[string]string
	if err := json.Unmarshal([]byte(call.Function.Arguments), &args); err != nil || args == nil {
		return nil, errors.New("invalid travel tool arguments")
	}
	allowed := make(map[string]bool)
	for _, key := range spec.required {
		allowed[key] = true
		if strings.TrimSpace(args[key]) == "" {
			return nil, fmt.Errorf("missing travel tool argument %s", key)
		}
	}
	for _, key := range spec.optional {
		allowed[key] = true
	}
	for key, value := range args {
		if !allowed[key] || len(value) > 256 {
			return nil, fmt.Errorf("invalid travel tool argument %s", key)
		}
	}
	if date := args["date"]; date != "" {
		if _, err := time.Parse(time.DateOnly, date); err != nil {
			return nil, errors.New("invalid travel date")
		}
	}
	return json.Marshal(args)
}

type httpFailure struct {
	status int
}

func (e *httpFailure) Error() string {
	return fmt.Sprintf("travel service returned HTTP %d", e.status)
}

func (e *httpFailure) definitive() bool {
	return e.status >= 400 && e.status < 500 && e.status != 408 && e.status != 425 && e.status != 429
}

func (s *Services) request(ctx context.Context, method, path string, body any) (io.ReadCloser, error) {
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.base+path, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.http.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		resp.Body.Close()
		return nil, &httpFailure{status: resp.StatusCode}
	}
	return resp.Body, nil
}

func (s *Services) runTool(ctx context.Context, employee string, operation Approval) (string, error) {
	spec := tools[operation.Tool]
	var args map[string]string
	if err := json.Unmarshal(operation.Arguments, &args); err != nil {
		return "", err
	}
	var body io.ReadCloser
	var err error
	if spec.mutation {
		args["reference"] = operation.RequestID
		args["request_id"] = operation.RequestID
		args["employee"] = employee
		body, err = s.request(ctx, http.MethodPost, spec.path, args)
	} else {
		query := make(url.Values)
		for key, value := range args {
			query.Set(key, value)
		}
		path := spec.path
		if len(query) > 0 {
			path += "?" + query.Encode()
		}
		body, err = s.request(ctx, http.MethodGet, path, nil)
	}
	if err != nil {
		return "", err
	}
	defer body.Close()
	data, err := io.ReadAll(io.LimitReader(body, maxToolResultBytes+1))
	if err != nil {
		return "", err
	}
	if len(data) > maxToolResultBytes || !json.Valid(data) {
		return "", errors.New("invalid travel service result")
	}
	return string(data), nil
}

const modelPath = "/llm/v1/chat/completions"

type completionRequest struct {
	Model    string           `json:"model"`
	Messages []ChatMessage    `json:"messages"`
	Tools    []toolDefinition `json:"tools,omitempty"`
	Stream   bool             `json:"stream"`
}

type completionChunk struct {
	Choices []struct {
		Delta struct {
			Content   string `json:"content"`
			ToolCalls []struct {
				Index int `json:"index"`
				ToolCall
			} `json:"tool_calls"`
		} `json:"delta"`
	} `json:"choices"`
}

func (s *Services) answer(ctx context.Context, model string, messages []ChatMessage, emit func(string) error) (ChatMessage, error) {
	body, err := s.request(ctx, http.MethodPost, modelPath, completionRequest{
		Model: model, Messages: messages, Tools: toolDefinitions(), Stream: true,
	})
	if err != nil {
		return ChatMessage{}, err
	}
	defer body.Close()

	answer := ChatMessage{Role: "assistant"}
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 4096), 1<<20)
	var lastSent string
	var lastSentAt time.Time
	flush := func() error {
		if answer.Content == lastSent {
			return nil
		}
		if err := emit(answer.Content); err != nil {
			return err
		}
		lastSent, lastSentAt = answer.Content, time.Now()
		return nil
	}
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			return answer, flush()
		}
		var chunk completionChunk
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			return ChatMessage{}, err
		}
		if len(chunk.Choices) == 0 {
			continue
		}
		delta := chunk.Choices[0].Delta
		if delta.Content != "" && len(answer.Content) < maxAnswerBytes {
			answer.Content = clipped(answer.Content+delta.Content, maxAnswerBytes)
			if time.Since(lastSentAt) >= 75*time.Millisecond {
				if err := flush(); err != nil {
					return ChatMessage{}, err
				}
			}
		}
		for _, fragment := range delta.ToolCalls {
			if fragment.Index != 0 {
				return ChatMessage{}, errors.New("travel model must propose one tool per round")
			}
			if len(answer.ToolCalls) == 0 {
				answer.ToolCalls = append(answer.ToolCalls, ToolCall{})
			}
			call := &answer.ToolCalls[0]
			call.ID += fragment.ID
			if fragment.Type != "" {
				call.Type = fragment.Type
			}
			call.Function.Name += fragment.Function.Name
			call.Function.Arguments += fragment.Function.Arguments
			if len(call.ID)+len(call.Function.Name)+len(call.Function.Arguments) > MaxMessageBytes {
				return ChatMessage{}, errors.New("travel model tool call exceeds request limit")
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return ChatMessage{}, err
	}
	return ChatMessage{}, io.ErrUnexpectedEOF
}

func (s *Services) summarize(ctx context.Context, model, previous string, older Turn) string {
	var input strings.Builder
	input.WriteString("Summarize the previous summary and the following older conversation turn. Preserve travel preferences, flight and booking details, and tool outcomes.\n")
	input.WriteString(previous)
	for _, entry := range older.Messages {
		fmt.Fprintf(&input, "\n%s %s %s", entry.Role, entry.Outcome, clipped(entry.Content, 800))
		for _, call := range entry.ToolCalls {
			fmt.Fprintf(&input, " %s %s", call.Function.Name, call.Function.Arguments)
		}
	}
	fallback := previous
	for _, entry := range older.Messages {
		fallback += "\n" + entry.Role + " " + entry.Outcome + " " + clipped(entry.Content, 220)
	}
	if len(fallback) > 4096 {
		first := len(fallback) - 4096
		for first < len(fallback) && (fallback[first]&0xc0) == 0x80 {
			first++
		}
		fallback = fallback[first:]
	}

	body, err := s.request(ctx, http.MethodPost, modelPath, completionRequest{
		Model: model, Messages: []ChatMessage{{Role: "user", Content: input.String()}},
	})
	if err != nil {
		return fallback
	}
	defer body.Close()
	var result struct {
		Choices []struct {
			Message ChatMessage `json:"message"`
		} `json:"choices"`
	}
	if err := json.NewDecoder(io.LimitReader(body, 65536)).Decode(&result); err != nil ||
		len(result.Choices) == 0 || strings.TrimSpace(result.Choices[0].Message.Content) == "" {
		return fallback
	}
	return clipped(result.Choices[0].Message.Content, 4096)
}
