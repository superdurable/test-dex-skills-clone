package studies

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// readFieldworkOutcome reads a fieldwork's own state. It returns nil while the fieldwork
// is still running or its state is unknown.
func readFieldworkOutcome(ctx context.Context, client *dex.Client, number string) (*FieldworkOutcome, error) {
	readCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	info, err := client.DescribeFlow(readCtx, number)
	var notFound *dex.FlowNotFoundError
	if errors.As(err, &notFound) {
		return &FieldworkOutcome{Status: OutcomeFailed, Reason: "fieldwork not found"}, nil
	}
	if err != nil {
		return nil, err
	}
	if info.Status == dex.FlowRunning {
		return nil, nil
	}
	var outcome FieldworkOutcome
	read, err := client.GetAttributes(readCtx, number, dex.ReadAttribute(FieldworkOutcomeAttr, &outcome))
	if err != nil {
		return nil, err
	}
	if read.IsSet(FieldworkOutcomeAttr) {
		return &outcome, nil
	}
	return &FieldworkOutcome{Status: OutcomeFailed, Reason: fmt.Sprintf("fieldwork closed as %s without an outcome", info.Status)}, nil
}
