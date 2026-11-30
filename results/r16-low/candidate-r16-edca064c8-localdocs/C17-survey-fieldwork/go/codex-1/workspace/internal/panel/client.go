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

type Result struct {
	Status        string `json:"status"`
	ResponseCount *int   `json:"response_count,omitempty"`
}

type Client struct {
	base string
	http *http.Client
}

func New(base string) (*Client, error) {
	u, err := url.Parse(base)
	if err != nil || u == nil || (u.Scheme != "http" && u.Scheme != "https") ||
		u.Host == "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP base URL")
	}
	return &Client{base: strings.TrimRight(u.String(), "/"), http: &http.Client{Timeout: 10 * time.Second}}, nil
}

func (c *Client) Start(ctx context.Context, number, panelID, questionnaire, reference string) (Result, error) {
	input := struct {
		Number        string `json:"fieldwork_number"`
		PanelID       string `json:"panel_id"`
		Questionnaire string `json:"questionnaire"`
		Reference     string `json:"reference"`
	}{number, panelID, questionnaire, reference}
	return c.call(ctx, http.MethodPost, "/panel/fieldwork", input)
}

func (c *Client) Status(ctx context.Context, number string) (Result, error) {
	return c.call(ctx, http.MethodGet, "/panel/fieldwork/"+url.PathEscape(number), nil)
}

func (c *Client) Stop(ctx context.Context, number string) (Result, error) {
	return c.call(ctx, http.MethodPost, "/panel/fieldwork/"+url.PathEscape(number)+"/stop", nil)
}

func (c *Client) call(ctx context.Context, method, path string, input any) (Result, error) {
	var body io.Reader
	if input != nil {
		data, err := json.Marshal(input)
		if err != nil {
			return Result{}, err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return Result{}, err
	}
	req.Header.Set("Accept", "application/json")
	if input != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return Result{}, err
	}
	defer resp.Body.Close()
	data := io.LimitReader(resp.Body, 64<<10)
	if resp.StatusCode != http.StatusOK {
		var problem struct{ Error string }
		_ = json.NewDecoder(data).Decode(&problem)
		return Result{}, fmt.Errorf("panel service %s %s: HTTP %d %s", method, path, resp.StatusCode, problem.Error)
	}
	var result Result
	if err := json.NewDecoder(data).Decode(&result); err != nil {
		return Result{}, fmt.Errorf("decode panel service response: %w", err)
	}
	switch result.Status {
	case "running", "failed", "stopped":
		result.ResponseCount = nil
		return result, nil
	case "completed":
		if result.ResponseCount != nil && *result.ResponseCount >= 0 {
			return result, nil
		}
	}
	return Result{}, fmt.Errorf("invalid panel service result for %s %s: %q", method, path, result.Status)
}
