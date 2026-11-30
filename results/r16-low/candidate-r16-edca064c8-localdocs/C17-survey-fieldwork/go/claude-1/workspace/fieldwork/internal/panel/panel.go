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

// Status is the panel service's answer about one fieldwork.
type Status struct {
	FieldworkNumber string `json:"fieldwork_number"`
	PanelID         string `json:"panel_id,omitempty"`
	Status          string `json:"status"` // running, completed, failed, stopped
	ResponseCount   int    `json:"response_count"`
}

// Client calls the panel service. Every call is bounded by a timeout well above the
// documented "few seconds" and by the caller's context.
type Client struct {
	baseURL string
	http    *http.Client
}

func New(baseURL string) *Client {
	return &Client{baseURL: baseURL, http: &http.Client{Timeout: 30 * time.Second}}
}

func (c *Client) do(ctx context.Context, method, path string, body any) (Status, error) {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return Status{}, err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, reader)
	if err != nil {
		return Status{}, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return Status{}, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return Status{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return Status{}, fmt.Errorf("panel service %s %s: HTTP %d: %s", method, path, resp.StatusCode, string(raw))
	}
	var out Status
	if err := json.Unmarshal(raw, &out); err != nil {
		return Status{}, fmt.Errorf("panel service %s %s: bad response: %w", method, path, err)
	}
	return out, nil
}

// Start starts fieldwork. A repeated call with the same reference starts it once.
func (c *Client) Start(ctx context.Context, reference, fieldworkNumber, panelID, questionnaire string) (Status, error) {
	return c.do(ctx, http.MethodPost, "/panel/fieldwork", map[string]string{
		"reference": reference, "fieldwork_number": fieldworkNumber,
		"panel_id": panelID, "questionnaire": questionnaire,
	})
}

func (c *Client) Get(ctx context.Context, fieldworkNumber string) (Status, error) {
	return c.do(ctx, http.MethodGet, "/panel/fieldwork/"+url.PathEscape(fieldworkNumber), nil)
}

// Stop ends the payments of running fieldwork; ended fieldwork keeps its status.
func (c *Client) Stop(ctx context.Context, fieldworkNumber string) (Status, error) {
	return c.do(ctx, http.MethodPost, "/panel/fieldwork/"+url.PathEscape(fieldworkNumber)+"/stop", map[string]string{})
}
