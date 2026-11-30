package parking

import (
	"context"
	"crypto/sha256"
	"fmt"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Controller wraps an already configured Dex Client. Callers must supply a deadline.
type Controller struct {
	Client *dex.Client
	Flow   *AgreementFlow
}

func (c Controller) Start(ctx context.Context, id string, exports int) (string, error) {
	if id == "" || exports <= 0 {
		return "", fmt.Errorf("agreement ID and positive export count required")
	}
	request := fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%s:%d", id, exports))))
	return c.Client.StartFlow(ctx, c.Flow, id, exports, dex.StartFlowOptions{IDReusePolicy: dex.IDReuseDisallow, RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}})
}
func (c Controller) ExportNow(ctx context.Context, id string) error {
	return c.Client.InvokeRPC(ctx, id, c.Flow.ExportNow, nil, nil)
}
func (c Controller) SkipNext(ctx context.Context, id string) error {
	return c.Client.InvokeRPC(ctx, id, c.Flow.SkipNext, nil, nil)
}
func (c Controller) RetryExport(ctx context.Context, id string, n int) error {
	return c.Client.InvokeRPC(ctx, id, c.Flow.DecideFailure, Decision{Export: n, Retry: true}, nil)
}
func (c Controller) SkipFailedExport(ctx context.Context, id string, n int) error {
	return c.Client.InvokeRPC(ctx, id, c.Flow.DecideFailure, Decision{Export: n}, nil)
}
func (c Controller) ReadState(ctx context.Context, id string) (Snapshot, error) {
	var out Snapshot
	err := c.Client.InvokeRPC(ctx, id, c.Flow.ReadState, nil, &out)
	return out, err
}
