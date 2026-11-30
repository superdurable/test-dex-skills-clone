// Package panel is a thin HTTP client for the provided panel service.
package panel

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

type Status struct {
	FieldworkNumber string `json:"fieldwork_number"`
	PanelID         string `json:"panel_id,omitempty"`
	Status          string `json:"status"` // running, completed, failed, stopped
	ResponseCount   int    `json:"response_count,omitempty"`
}

type Client struct {
	BaseURL string
	HTTP    *http.Client
}

func New(baseURL string) *Client {
	return &Client{BaseURL: baseURL, HTTP: &http.Client{Timeout: 15 * time.Second}}
}

func (c *Client) do(ctx context.Context, method, path string, body any) (Status, error) {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, rd)
	if err != nil {
		return Status{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return Status{}, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 {
		return Status{}, fmt.Errorf("panel service %s %s: %d %s", method, path, resp.StatusCode, string(data))
	}
	var st Status
	if err := json.Unmarshal(data, &st); err != nil {
		return Status{}, err
	}
	return st, nil
}

// Start starts fieldwork; the reference makes repeats of one logical start safe.
func (c *Client) Start(ctx context.Context, reference, fieldworkNumber, panelID, questionnaire string) (Status, error) {
	return c.do(ctx, "POST", "/panel/fieldwork", map[string]string{
		"reference": reference, "fieldwork_number": fieldworkNumber, "panel_id": panelID, "questionnaire": questionnaire,
	})
}

func (c *Client) Get(ctx context.Context, fieldworkNumber string) (Status, error) {
	return c.do(ctx, "GET", "/panel/fieldwork/"+url.PathEscape(fieldworkNumber), nil)
}

func (c *Client) Stop(ctx context.Context, fieldworkNumber string) (Status, error) {
	return c.do(ctx, "POST", "/panel/fieldwork/"+url.PathEscape(fieldworkNumber)+"/stop", nil)
}
