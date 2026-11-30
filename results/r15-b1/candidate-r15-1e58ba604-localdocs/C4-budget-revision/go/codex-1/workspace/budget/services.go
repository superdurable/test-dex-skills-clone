package budget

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

const (
	approvalTimeout = 4 * time.Hour
	computeTimeout  = 5 * time.Minute
	shortTimeout    = 30 * time.Second
)

type Services struct {
	base string
	http *http.Client
}

func NewServices(base string) (*Services, error) {
	parsed, err := url.Parse(base)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &Services{
		base: strings.TrimRight(base, "/"),
		http: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
	}, nil
}

type serviceResponse struct {
	Department  string `json:"department"`
	Result      string `json:"result"`
	DraftNumber string `json:"draft_number"`
	Status      string `json:"status"`
	Outcome     string `json:"outcome"`
	Error       string `json:"error"`
}

func (service *Services) post(ctx context.Context, timeout time.Duration, path string, body any) (int, serviceResponse, error) {
	var result serviceResponse
	encoded, err := json.Marshal(body)
	if err != nil {
		return 0, result, err
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, service.base+path, bytes.NewReader(encoded))
	if err != nil {
		return 0, result, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json")
	response, err := service.http.Do(request)
	if err != nil {
		return 0, result, fmt.Errorf("%s: %w", path, err)
	}
	defer response.Body.Close()
	if err := json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&result); err != nil {
		return response.StatusCode, result, fmt.Errorf("%s returned HTTP %d with invalid JSON: %w", path, response.StatusCode, err)
	}
	return response.StatusCode, result, nil
}

func (service *Services) check(ctx context.Context, adjustment Adjustment) error {
	status, result, err := service.post(ctx, approvalTimeout, "/approvals/checks", adjustment)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return fmt.Errorf("approval returned HTTP %d: %s", status, result.Error)
	}
	if result.Department != adjustment.Department || result.Result != "passed" {
		return fmt.Errorf("approval did not pass for %q (result %q)", adjustment.Department, result.Result)
	}
	return nil
}

func (service *Services) open(ctx context.Context, adjustment Adjustment) error {
	status, result, err := service.post(ctx, shortTimeout, "/spreadsheet/revision-drafts", adjustment)
	if err != nil {
		return err
	}
	if status != http.StatusOK || result.Department != adjustment.Department || result.DraftNumber == "" {
		return fmt.Errorf("open draft returned HTTP %d: %s", status, result.Error)
	}
	return nil
}

func (service *Services) compute(ctx context.Context, department string) (obsolete bool, err error) {
	return service.updateDraft(ctx, computeTimeout, "compute", "computed", department)
}

func (service *Services) save(ctx context.Context, department string) error {
	_, err := service.updateDraft(ctx, shortTimeout, "save", "saved", department)
	return err
}

func (service *Services) updateDraft(ctx context.Context, timeout time.Duration, operation, expected, department string) (bool, error) {
	body := struct {
		Department string `json:"department"`
	}{Department: department}
	status, result, err := service.post(ctx, timeout, "/spreadsheet/revision-drafts/"+operation, body)
	if err != nil {
		return false, err
	}
	if operation == "compute" && status == http.StatusConflict && result.Outcome == "obsolete" {
		return true, nil
	}
	if status != http.StatusOK || result.Department != department || result.Status != expected {
		return false, fmt.Errorf("%s draft returned HTTP %d: %s", operation, status, result.Error)
	}
	return false, nil
}
