package survey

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

type PanelService struct {
	base   string
	client *http.Client
}

func NewPanelService(base string) (*PanelService, error) {
	u, err := url.Parse(base)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.RawQuery != "" || u.Fragment != "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &PanelService{
		base:   strings.TrimRight(base, "/"),
		client: &http.Client{Timeout: 12 * time.Second},
	}, nil
}

type Outcome struct {
	Status        string `json:"status"`
	ResponseCount *int   `json:"response_count,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

func (p *PanelService) start(ctx context.Context, request FieldworkRequest, reference string) (Outcome, error) {
	body := struct {
		FieldworkRequest
		Reference string `json:"reference"`
	}{request, reference}
	return p.mutate(ctx, "/panel/fieldwork", request.Number, body)
}

func (p *PanelService) status(ctx context.Context, number string) (Outcome, error) {
	return p.call(ctx, http.MethodGet, "/panel/fieldwork/"+url.PathEscape(number), nil)
}

func (p *PanelService) stop(ctx context.Context, number string) (Outcome, error) {
	return p.mutate(ctx, "/panel/fieldwork/"+url.PathEscape(number)+"/stop", number, nil)
}

// The provider can return a terminal status without a count on a mutation.
func (p *PanelService) mutate(ctx context.Context, path, number string, body any) (Outcome, error) {
	outcome, err := p.call(ctx, http.MethodPost, path, body)
	if err == nil && outcome.Status == "completed" && outcome.ResponseCount == nil {
		return p.status(ctx, number)
	}
	return outcome, err
}

func (p *PanelService) call(ctx context.Context, method, path string, body any) (Outcome, error) {
	var payload io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return Outcome{}, err
		}
		payload = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, p.base+path, payload)
	if err != nil {
		return Outcome{}, err
	}
	req.Header.Set("Accept", "application/json")
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := p.client.Do(req)
	if err != nil {
		return Outcome{}, fmt.Errorf("panel service %s %s: %w", method, path, err)
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return Outcome{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return Outcome{}, fmt.Errorf("panel service %s %s returned %d: %s", method, path, resp.StatusCode, data)
	}

	var outcome Outcome
	if err := json.Unmarshal(data, &outcome); err != nil {
		return Outcome{}, fmt.Errorf("decode panel service response: %w", err)
	}
	switch outcome.Status {
	case "running", "failed", "stopped":
	case "completed":
		if (method == http.MethodGet && outcome.ResponseCount == nil) || (outcome.ResponseCount != nil && *outcome.ResponseCount < 0) {
			return Outcome{}, fmt.Errorf("panel service completed without a valid response count")
		}
	default:
		return Outcome{}, fmt.Errorf("panel service returned unknown status %q", outcome.Status)
	}
	return outcome, nil
}
