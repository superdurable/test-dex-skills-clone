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
	HTTP    *http.Client
}

func NewServices(baseURL string) *Services {
	return &Services{BaseURL: strings.TrimRight(baseURL, "/"), HTTP: &http.Client{}}
}

func (s *Services) post(ctx context.Context, path string, body, out any) (int, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.BaseURL+path, bytes.NewReader(payload))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, err
	}
	if resp.StatusCode == http.StatusOK && out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			return resp.StatusCode, err
		}
	}
	if resp.StatusCode != http.StatusOK {
		return resp.StatusCode, fmt.Errorf("%s returned HTTP %d: %s", path, resp.StatusCode, strings.TrimSpace(string(data)))
	}
	return resp.StatusCode, nil
}

// Check asks the department's approval service; it returns the result, such as "passed".
func (s *Services) Check(ctx context.Context, department string, amount float64) (string, error) {
	var out struct {
		Result string `json:"result"`
	}
	if _, err := s.post(ctx, "/approvals/checks", map[string]any{"department": department, "amount_usd": amount}, &out); err != nil {
		return "", fmt.Errorf("approval check: %w", err)
	}
	return out.Result, nil
}

func (s *Services) OpenDraft(ctx context.Context, department string, amount float64) error {
	if _, err := s.post(ctx, "/spreadsheet/revision-drafts", map[string]any{"department": department, "amount_usd": amount}, nil); err != nil {
		return fmt.Errorf("open draft: %w", err)
	}
	return nil
}

// Compute returns ErrObsolete when the service answers 409 obsolete.
func (s *Services) Compute(ctx context.Context, department string) error {
	status, err := s.post(ctx, "/spreadsheet/revision-drafts/compute", map[string]any{"department": department}, nil)
	if status == http.StatusConflict && err != nil && strings.Contains(err.Error(), "obsolete") {
		return ErrObsolete
	}
	if err != nil {
		return fmt.Errorf("compute figures: %w", err)
	}
	return nil
}

func (s *Services) Save(ctx context.Context, department string) (string, error) {
	var out struct {
		SheetVersion any `json:"sheet_version"`
	}
	if _, err := s.post(ctx, "/spreadsheet/revision-drafts/save", map[string]any{"department": department}, &out); err != nil {
		return "", fmt.Errorf("save sheet: %w", err)
	}
	return fmt.Sprint(out.SheetVersion), nil
}
