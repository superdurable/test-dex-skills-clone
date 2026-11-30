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
	base string
	http *http.Client
}

func NewPanelService(base string) (*PanelService, error) {
	parsed, err := url.Parse(base)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &PanelService{
		base: strings.TrimRight(base, "/"),
		http: &http.Client{Timeout: 10 * time.Second},
	}, nil
}

func (p *PanelService) Start(ctx context.Context, input FieldworkInput, reference string) (Outcome, error) {
	body := struct {
		FieldworkInput
		Reference string `json:"reference"`
	}{input, reference}
	return p.call(ctx, http.MethodPost, "/panel/fieldwork", body)
}

func (p *PanelService) Status(ctx context.Context, number string) (Outcome, error) {
	return p.call(ctx, http.MethodGet, "/panel/fieldwork/"+url.PathEscape(number), nil)
}

func (p *PanelService) Stop(ctx context.Context, number string) (Outcome, error) {
	return p.call(ctx, http.MethodPost, "/panel/fieldwork/"+url.PathEscape(number)+"/stop", nil)
}

func (p *PanelService) call(ctx context.Context, method, path string, body any) (Outcome, error) {
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return Outcome{}, err
		}
		reader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, p.base+path, reader)
	if err != nil {
		return Outcome{}, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := p.http.Do(req)
	if err != nil {
		return Outcome{}, err
	}
	defer resp.Body.Close()
	limited := io.LimitReader(resp.Body, 64<<10)
	if resp.StatusCode != http.StatusOK {
		var failure struct{ Error string }
		_ = json.NewDecoder(limited).Decode(&failure)
		return Outcome{}, fmt.Errorf("panel %s %s: HTTP %d: %s", method, path, resp.StatusCode, failure.Error)
	}
	var outcome Outcome
	if err := json.NewDecoder(limited).Decode(&outcome); err != nil {
		return Outcome{}, fmt.Errorf("decode panel result: %w", err)
	}
	if outcome.Status != Running && !outcome.Terminal() {
		return Outcome{}, fmt.Errorf("unknown panel status %q", outcome.Status)
	}
	if outcome.Status == Completed && outcome.ResponseCount == nil {
		return Outcome{}, fmt.Errorf("completed panel omitted response_count")
	}
	return outcome, nil
}
