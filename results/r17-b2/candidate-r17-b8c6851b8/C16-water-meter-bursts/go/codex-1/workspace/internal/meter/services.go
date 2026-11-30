package meter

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

type Services struct {
	baseURL *url.URL
	client  *http.Client
}

func NewServices(rawURL string) (*Services, error) {
	baseURL, err := url.Parse(rawURL)
	if err != nil || baseURL.Hostname() == "" ||
		(baseURL.Scheme != "http" && baseURL.Scheme != "https") {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &Services{
		baseURL: baseURL,
		client: &http.Client{
			Timeout: 5 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func (s *Services) recordConsumption(ctx context.Context, r Reading) error {
	return s.post(ctx, "/consumption/readings", struct {
		Reading
		Reference string `json:"reference"`
	}{Reading: r, Reference: r.Reference()})
}

func (s *Services) checkForLeaks(ctx context.Context, r Reading) error {
	return s.post(ctx, "/leak-detection/checks", r)
}

func (s *Services) post(ctx context.Context, path string, body any) error {
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost,
		s.baseURL.JoinPath(path).String(), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := s.client.Do(request)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	defer response.Body.Close()

	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: HTTP %d", path, response.StatusCode)
	}
	if _, err := io.Copy(io.Discard, response.Body); err != nil {
		return fmt.Errorf("%s: reading response: %w", path, err)
	}
	return nil
}
