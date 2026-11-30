package meter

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

type Services struct {
	baseURL string
	client  *http.Client
}

func NewServices(baseURL string) (*Services, error) {
	parsed, err := url.Parse(baseURL)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.RawQuery != "" || parsed.Fragment != "" || parsed.User != nil {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &Services{
		baseURL: strings.TrimRight(baseURL, "/"),
		client: &http.Client{
			Timeout: 5 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func (services *Services) recordConsumption(ctx context.Context, reading Reading) error {
	return services.post(ctx, "/consumption/readings", struct {
		Reference string `json:"reference"`
		Reading
	}{Reference: reading.Reference(), Reading: reading})
}

func (services *Services) checkForLeaks(ctx context.Context, reading Reading) error {
	return services.post(ctx, "/leak-detection/checks", reading)
}

func (services *Services) post(ctx context.Context, path string, payload any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, services.baseURL+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := services.client.Do(request)
	if err != nil {
		return fmt.Errorf("POST %s: %w", path, err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		var failure struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&failure)
		return fmt.Errorf("POST %s returned %d: %s", path, response.StatusCode, failure.Error)
	}
	_, err = io.Copy(io.Discard, response.Body)
	if err != nil {
		return fmt.Errorf("read response from POST %s: %w", path, err)
	}
	return nil
}
