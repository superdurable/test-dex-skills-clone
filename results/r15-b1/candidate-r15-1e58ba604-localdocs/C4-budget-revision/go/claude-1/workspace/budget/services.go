package budget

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

// Services calls the provided approval and spreadsheet services.
type Services struct {
	BaseURL string
	HTTP    *http.Client // no overall timeout: the caller's context bounds each call
}

func NewServices(baseURL string) *Services {
	return &Services{BaseURL: strings.TrimRight(baseURL, "/"), HTTP: &http.Client{}}
}

func (s *Services) post(ctx context.Context, path string, body, out any) (int, []byte, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.BaseURL+path, bytes.NewReader(payload))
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

func failure(what string, status int, data []byte) error {
	return fmt.Errorf("%s: HTTP %d: %s", what, status, strings.TrimSpace(string(data)))
}

// Check asks the approval service; it returns the check result, e.g. "passed".
func (s *Services) Check(ctx context.Context, department string, amount float64) (string, error) {
	var out struct {
		Result string `json:"result"`
	}
	status, data, err := s.post(ctx, "/approvals/checks", map[string]any{"department": department, "amount_usd": amount}, &out)
	if err != nil {
		return "", fmt.Errorf("approval check: %w", err)
	}
	if status != http.StatusOK {
		return "", failure("approval check", status, data)
	}
	return out.Result, nil
}

func (s *Services) OpenDraft(ctx context.Context, department string, amount float64) (string, error) {
	var out struct {
		DraftNumber string `json:"draft_number"`
	}
	status, data, err := s.post(ctx, "/spreadsheet/revision-drafts", map[string]any{"department": department, "amount_usd": amount}, &out)
	if err != nil {
		return "", fmt.Errorf("open draft: %w", err)
	}
	if status != http.StatusOK {
		return "", failure("open draft", status, data)
	}
	return out.DraftNumber, nil
}

// Compute returns ErrObsolete when the service answers 409 with outcome "obsolete".
func (s *Services) Compute(ctx context.Context, department string) error {
	status, data, err := s.post(ctx, "/spreadsheet/revision-drafts/compute", map[string]any{"department": department}, nil)
	if err != nil {
		return fmt.Errorf("compute figures: %w", err)
	}
	if status == http.StatusConflict {
		var e struct {
			Outcome string `json:"outcome"`
		}
		if json.Unmarshal(data, &e) == nil && e.Outcome == "obsolete" {
			return ErrObsolete
		}
	}
	if status != http.StatusOK {
		return failure("compute figures", status, data)
	}
	return nil
}

func (s *Services) Save(ctx context.Context, department string) (string, error) {
	var out struct {
		SheetVersion any `json:"sheet_version"` // documented as a number; tolerate a string
	}
	status, data, err := s.post(ctx, "/spreadsheet/revision-drafts/save", map[string]any{"department": department}, &out)
	if err != nil {
		return "", fmt.Errorf("save sheet: %w", err)
	}
	if status != http.StatusOK {
		return "", failure("save sheet", status, data)
	}
	return fmt.Sprint(out.SheetVersion), nil
}
