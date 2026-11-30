package revision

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

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	approvalCallTimeout = 4*time.Hour + 15*time.Second
	computeCallTimeout  = 5*time.Minute + 15*time.Second
	shortCallTimeout    = 15 * time.Second
)

type Services struct {
	baseURL string
	client  *http.Client
}

func NewServices(baseURL string) (*Services, error) {
	u, err := url.Parse(baseURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" ||
		u.RawQuery != "" || u.Fragment != "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &Services{
		baseURL: strings.TrimRight(baseURL, "/"),
		client: &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

type departmentRequest struct {
	Department string `json:"department"`
}

type serviceResponse struct {
	Department  string `json:"department"`
	Result      string `json:"result"`
	Status      string `json:"status"`
	DraftNumber string `json:"draft_number"`
	Outcome     string `json:"outcome"`
	Error       string `json:"error"`
}

func (services *Services) post(ctx dex.Context, path string, body any, timeout time.Duration) (int, serviceResponse, error) {
	var response serviceResponse
	payload, err := json.Marshal(body)
	if err != nil {
		return 0, response, err
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(callCtx, http.MethodPost, services.baseURL+path, bytes.NewReader(payload))
	if err != nil {
		return 0, response, err
	}
	request.Header.Set("Content-Type", "application/json")
	// Dex owns retries. This also prevents the transport from replaying the POST body.
	request.GetBody = nil
	if timeout >= time.Minute {
		stop := heartbeatDuring(ctx, cancel)
		defer stop()
	}
	reply, err := services.client.Do(request)
	if err != nil {
		return 0, response, err
	}
	defer reply.Body.Close()
	if err := json.NewDecoder(io.LimitReader(reply.Body, 64<<10)).Decode(&response); err != nil {
		return reply.StatusCode, response, fmt.Errorf("decode response for %s (HTTP %d): %w", path, reply.StatusCode, err)
	}
	return reply.StatusCode, response, nil
}

func heartbeatDuring(ctx dex.Context, cancel context.CancelFunc) func() {
	done := make(chan struct{})
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := ctx.RecordHeartbeat(nil); err != nil {
					cancel()
					return
				}
			}
		}
	}()
	return func() {
		close(done)
		<-stopped
	}
}

func responseError(code int, response serviceResponse) error {
	return fmt.Errorf("unexpected service response (HTTP %d): %s", code, response.Error)
}
