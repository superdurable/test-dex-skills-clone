package revision

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	approvalLimit = 4 * time.Hour
	computeLimit  = 5 * time.Minute
	shortLimit    = 15 * time.Second
)

type Services struct {
	baseURL string
	client  *http.Client
}

func NewServices(baseURL string) (*Services, error) {
	u, err := url.Parse(baseURL)
	if err != nil || u == nil || u.Host == "" ||
		(u.Scheme != "http" && u.Scheme != "https") ||
		u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &Services{
		baseURL: strings.TrimRight(baseURL, "/"),
		client: &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

type departmentRequest struct {
	Department string `json:"department"`
}

type serviceReply struct {
	Department  string `json:"department"`
	Result      string `json:"result"`
	Status      string `json:"status"`
	Outcome     string `json:"outcome"`
	Error       string `json:"error"`
	DraftNumber string `json:"draft_number"`
}

func (s *Services) post(ctx dex.Context, limit time.Duration, path string, input any) (serviceReply, int, error) {
	var reply serviceReply
	body, err := json.Marshal(input)
	if err != nil {
		return reply, 0, err
	}
	callCtx, cancel := context.WithTimeout(ctx, limit+5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, s.baseURL+path, bytes.NewReader(body))
	if err != nil {
		return reply, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Idempotency-Key", ctx.RunID()+"/"+ctx.StepExecutionID())
	// Dex owns retries, including the count, for these POST requests.
	req.GetBody = nil
	res, err := s.client.Do(req)
	if err != nil {
		return reply, 0, err
	}
	defer res.Body.Close()
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&reply); err != nil {
		return reply, res.StatusCode, fmt.Errorf("%s returned HTTP %d: %w", path, res.StatusCode, err)
	}
	return reply, res.StatusCode, nil
}

func requireResponse(path, department string, reply serviceReply, status int, expected bool) error {
	if status != http.StatusOK {
		return fmt.Errorf("%s returned HTTP %d: %s", path, status, reply.Error)
	}
	if reply.Department != department || !expected {
		return fmt.Errorf("%s returned an unexpected reply for %q", path, department)
	}
	return nil
}
