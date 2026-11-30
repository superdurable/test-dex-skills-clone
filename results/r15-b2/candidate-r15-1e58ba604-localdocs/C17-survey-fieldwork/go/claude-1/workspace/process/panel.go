package process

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

// PanelClient calls the provided panel service. Every call answers within a few
// seconds, so each call has its own short timeout.
type PanelClient struct {
	baseURL string
	http    *http.Client
}

func NewPanelClient(baseURL string) *PanelClient {
	return &PanelClient{baseURL: baseURL, http: &http.Client{Timeout: 15 * time.Second}}
}

func (p *PanelClient) do(ctx context.Context, method, path string, body any) (PanelStatus, error) {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return PanelStatus{}, err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, p.baseURL+path, reader)
	if err != nil {
		return PanelStatus{}, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := p.http.Do(req)
	if err != nil {
		return PanelStatus{}, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode/100 != 2 {
		return PanelStatus{}, fmt.Errorf("panel service %s %s: %d %s", method, path, resp.StatusCode, string(raw))
	}
	var out PanelStatus
	if err := json.Unmarshal(raw, &out); err != nil {
		return PanelStatus{}, fmt.Errorf("panel service %s %s: bad response: %w", method, path, err)
	}
	return out, nil
}

// Start starts fieldwork. The reference makes a repeated start with it a no-op.
func (p *PanelClient) Start(ctx context.Context, reference, fieldworkNumber, panelID, questionnaire string) (PanelStatus, error) {
	return p.do(ctx, http.MethodPost, "/panel/fieldwork", map[string]string{
		"reference": reference, "fieldwork_number": fieldworkNumber,
		"panel_id": panelID, "questionnaire": questionnaire,
	})
}

func (p *PanelClient) Status(ctx context.Context, fieldworkNumber string) (PanelStatus, error) {
	return p.do(ctx, http.MethodGet, "/panel/fieldwork/"+url.PathEscape(fieldworkNumber), nil)
}

func (p *PanelClient) Stop(ctx context.Context, fieldworkNumber string) (PanelStatus, error) {
	return p.do(ctx, http.MethodPost, "/panel/fieldwork/"+url.PathEscape(fieldworkNumber)+"/stop", nil)
}
