package workflow

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"

	"survey/internal/panel"
)

var (
	ErrNotFound = errors.New("not found")
	ErrConflict = errors.New("conflict")
	ErrInvalid  = errors.New("invalid request")
	ErrBusy     = errors.New("fieldwork is busy")
)

type Services struct {
	Client *dex.Client
	study  *StudyFlow
	number *FieldworkNumberFlow
	job    *FieldworkFlow
}

func NewRegistry(panelClient *panel.Client) (*Services, *dex.Registry, error) {
	s := &Services{job: &FieldworkFlow{panel: panelClient}}
	s.number = &FieldworkNumberFlow{services: s}
	s.study = &StudyFlow{services: s}
	registry, err := dex.NewRegistry([]dex.Flow{s.study, s.number, s.job})
	return s, registry, err
}

func stableID(parts ...string) string {
	hash := sha256.New()
	for _, part := range parts {
		fmt.Fprintf(hash, "%d:", len(part))
		hash.Write([]byte(part))
	}
	return hex.EncodeToString(hash.Sum(nil))
}

func studyID(number string) string {
	return "study-" + base64.RawURLEncoding.EncodeToString([]byte(number))
}

func numberID(number string) string {
	return "fieldwork-" + base64.RawURLEncoding.EncodeToString([]byte(number))
}

func startOptions(requestID string, attrs ...dex.InitialAttributeDef) dex.StartFlowOptions {
	return dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseDisallow,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		RequestID:      ptr.Any(requestID),
		Attributes:     attrs,
	}
}

func readOptional[T any](ctx dex.Context, attr dex.Attribute[T]) (T, error) {
	value, err := attr.Get(ctx)
	var missing *dex.AttributeNotFoundError
	if errors.As(err, &missing) {
		return value, nil
	}
	return value, err
}

func validateIdentifier(label, value string) error {
	if value == "" || value != strings.TrimSpace(value) || len(value) > 128 ||
		strings.ContainsAny(value, "/\\?#\x00\r\n\t") || value == "." || value == ".." {
		return fmt.Errorf("%w: %s must be a nonempty identifier up to 128 bytes", ErrInvalid, label)
	}
	return nil
}

func validateQuestionnaire(value string) error {
	if strings.TrimSpace(value) == "" || len(value) > 128<<10 {
		return fmt.Errorf("%w: questionnaire must be nonempty and at most 128 KiB", ErrInvalid)
	}
	return nil
}

func pollInterval(age time.Duration) time.Duration {
	switch {
	case age < time.Minute:
		return time.Second
	case age < time.Hour:
		return 5 * time.Second
	default:
		return 30 * time.Second
	}
}
