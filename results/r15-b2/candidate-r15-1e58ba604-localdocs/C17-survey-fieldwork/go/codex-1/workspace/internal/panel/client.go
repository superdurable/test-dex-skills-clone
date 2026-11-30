package panel

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	Running   = "running"
	Completed = "completed"
	Failed    = "failed"
	Stopped   = "stopped"
)

type Result struct {
	Status        string `json:"status"`
	ResponseCount *int   `json:"response_count,omitempty"`
}

type StartRequest struct {
	Reference     string `json:"reference"`
	Number        string `json:"fieldwork_number"`
	PanelID       string `json:"panel_id"`
	Questionnaire string `json:"questionnaire"`
}

type Client struct {
	base string
	http *http.Client
}

func New(base string) (*Client, error) {
	parsed, err := url.Parse(base)
	if err != nil || parsed == nil || parsed.Host == "" ||
		(parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP base URL")
	}
	return &Client{
		base: strings.TrimRight(base, "/"),
		http: &http.Client{Timeout: 10 * time.Second},
	}, nil
}

func (c *Client) Start(ctx context.Context, input StartRequest) (Result, error) {
	return c.call(ctx, http.MethodPost, "/panel/fieldwork", input)
}

func (c *Client) Status(ctx context.Context, number string) (Result, error) {
	result, err := c.call(ctx, http.MethodGet, fieldworkPath(number), nil)
	if err == nil && result.Status == Completed && (result.ResponseCount == nil || *result.ResponseCount < 0) {
		return Result{}, fmt.Errorf("panel service omitted a valid response count")
	}
	return result, err
}

func (c *Client) Stop(ctx context.Context, number string) (Result, error) {
	return c.call(ctx, http.MethodPost, fieldworkPath(number)+"/stop", struct{}{})
}

func fieldworkPath(number string) string {
	return "/panel/fieldwork/" + url.PathEscape(number)
}

func (c *Client) call(ctx context.Context, method, path string, input any) (Result, error) {
	var body io.Reader
	if input != nil {
		payload, err := json.Marshal(input)
		if err != nil {
			return Result{}, err
		}
		body = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return Result{}, err
	}
	if input != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return Result{}, err
	}
	defer resp.Body.Close()
	limited := io.LimitReader(resp.Body, 1<<20)
	if resp.StatusCode != http.StatusOK {
		var failure struct{ Error string }
		_ = json.NewDecoder(limited).Decode(&failure)
		return Result{}, fmt.Errorf("panel service %s %s returned %d: %s", method, path, resp.StatusCode, failure.Error)
	}
	var result Result
	if err := json.NewDecoder(limited).Decode(&result); err != nil {
		return Result{}, fmt.Errorf("decode panel result: %w", err)
	}
	switch result.Status {
	case Running, Completed, Failed, Stopped:
	default:
		return Result{}, fmt.Errorf("invalid panel status %q", result.Status)
	}
	return result, nil
}
