package round

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// ErrObsolete is returned by Compute when the spreadsheet service reports the adjustment obsolete.
var ErrObsolete = errors.New("adjustment is obsolete")

// Services calls the provided approval and spreadsheet services over HTTP.
type Services struct {
	BaseURL string
	HTTP    *http.Client // no overall timeout: the per-attempt context bounds each call
}

func NewServices(baseURL string) *Services {
	return &Services{BaseURL: strings.TrimRight(baseURL, "/"), HTTP: &http.Client{}}
}

func (s *Services) post(ctx context.Context, path string, in, out any) (int, []byte, error) {
	body, _ := json.Marshal(in)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.BaseURL+path, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, err
	}
	if resp.StatusCode == http.StatusOK && out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			return resp.StatusCode, data, err
		}
	}
	return resp.StatusCode, data, nil
}

func statusErr(path string, code int, data []byte) error {
	return fmt.Errorf("%s: HTTP %d: %s", path, code, strings.TrimSpace(string(data)))
}

// Check asks the department's approval service. Returns the result string ("passed" when approved).
func (s *Services) Check(ctx context.Context, dept string, amount float64) (string, error) {
	const p = "/approvals/checks"
	var out struct {
		Result string `json:"result"`
	}
	code, data, err := s.post(ctx, p, map[string]any{"department": dept, "amount_usd": amount}, &out)
	if err != nil {
		return "", err
	}
	if code != http.StatusOK {
		return "", statusErr(p, code, data)
	}
	return out.Result, nil
}

func (s *Services) OpenDraft(ctx context.Context, dept string, amount float64) (string, error) {
	const p = "/spreadsheet/revision-drafts"
	var out struct {
		DraftNumber string `json:"draft_number"`
	}
	code, data, err := s.post(ctx, p, map[string]any{"department": dept, "amount_usd": amount}, &out)
	if err != nil {
		return "", err
	}
	if code != http.StatusOK {
		return "", statusErr(p, code, data)
	}
	return out.DraftNumber, nil
}

func (s *Services) Compute(ctx context.Context, dept string) error {
	const p = "/spreadsheet/revision-drafts/compute"
	code, data, err := s.post(ctx, p, map[string]any{"department": dept}, nil)
	if err != nil {
		return err
	}
	if code == http.StatusConflict {
		var e struct {
			Outcome string `json:"outcome"`
		}
		if json.Unmarshal(data, &e) == nil && e.Outcome == "obsolete" {
			return ErrObsolete
		}
	}
	if code != http.StatusOK {
		return statusErr(p, code, data)
	}
	return nil
}

// Save returns the sheet version as text: the service may send it as a JSON number or string.
func (s *Services) Save(ctx context.Context, dept string) (string, error) {
	const p = "/spreadsheet/revision-drafts/save"
	var out struct {
		SheetVersion json.RawMessage `json:"sheet_version"`
	}
	code, data, err := s.post(ctx, p, map[string]any{"department": dept}, &out)
	if err != nil {
		return "", err
	}
	if code != http.StatusOK {
		return "", statusErr(p, code, data)
	}
	return strings.Trim(string(out.SheetVersion), `"`), nil
}
