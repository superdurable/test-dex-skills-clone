package studies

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

// PanelStatus is the panel service's answer for one fieldwork.
type PanelStatus struct {
	FieldworkNumber string `json:"fieldwork_number"`
	PanelID         string `json:"panel_id,omitempty"`
	Status          string `json:"status"` // running, completed, failed, stopped
	ResponseCount   int    `json:"response_count,omitempty"`
}

// PanelClient calls the provided panel service. Every call is bounded.
type PanelClient struct {
	BaseURL string
	HTTP    *http.Client
}

func NewPanelClient(baseURL string) *PanelClient {
	return &PanelClient{BaseURL: baseURL, HTTP: &http.Client{Timeout: 15 * time.Second}}
}

func (p *PanelClient) do(ctx context.Context, method, path string, body any) (*PanelStatus, error) {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, p.BaseURL+path, rd)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := p.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("panel service %s %s: %d %s", method, path, resp.StatusCode, string(data))
	}
	var st PanelStatus
	if err := json.Unmarshal(data, &st); err != nil {
		return nil, fmt.Errorf("panel service %s %s: bad body: %w", method, path, err)
	}
	return &st, nil
}

// Start starts (or joins) fieldwork. reference makes a repeated start apply once.
func (p *PanelClient) Start(ctx context.Context, reference, fieldworkNumber, panelID, questionnaire string) (*PanelStatus, error) {
	return p.do(ctx, http.MethodPost, "/panel/fieldwork", map[string]string{
		"reference": reference, "fieldwork_number": fieldworkNumber,
		"panel_id": panelID, "questionnaire": questionnaire,
	})
}

func (p *PanelClient) Status(ctx context.Context, fieldworkNumber string) (*PanelStatus, error) {
	return p.do(ctx, http.MethodGet, "/panel/fieldwork/"+url.PathEscape(fieldworkNumber), nil)
}

// Stop is idempotent; it never changes fieldwork that already ended.
func (p *PanelClient) Stop(ctx context.Context, fieldworkNumber string) (*PanelStatus, error) {
	return p.do(ctx, http.MethodPost, "/panel/fieldwork/"+url.PathEscape(fieldworkNumber)+"/stop", map[string]string{})
}
