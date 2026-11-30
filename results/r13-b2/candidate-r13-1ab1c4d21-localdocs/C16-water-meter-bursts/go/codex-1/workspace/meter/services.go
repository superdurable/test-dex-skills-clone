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
	base   string
	client *http.Client
}

func NewServices(base string) (*Services, error) {
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" ||
		u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS base URL")
	}
	return &Services{
		base:   strings.TrimRight(base, "/"),
		client: &http.Client{Timeout: 10 * time.Second},
	}, nil
}

func (s *Services) recordConsumption(ctx context.Context, reading Reading, reference string) error {
	return s.post(ctx, "/consumption/readings", struct {
		Reading
		Reference string `json:"reference"`
	}{Reading: reading, Reference: reference})
}

func (s *Services) checkForLeak(ctx context.Context, reading Reading) error {
	return s.post(ctx, "/leak-detection/checks", reading)
}

func (s *Services) post(ctx context.Context, path string, payload any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.base+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	res, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		detail, _ := io.ReadAll(io.LimitReader(res.Body, 1024))
		return fmt.Errorf("%s returned HTTP %d: %s", path, res.StatusCode, detail)
	}
	_, err = io.Copy(io.Discard, res.Body)
	return err
}
