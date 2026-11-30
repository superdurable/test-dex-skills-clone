package survey

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

type Application struct {
	Client    *dex.Client
	cache     *blobcache.Cache
	registry  *dex.Registry
	address   string
	study     *StudyFlow
	fieldwork *FieldworkFlow
}

func NewApplication(address, cacheDir string, service *PanelService) (*Application, error) {
	app := &Application{address: address, fieldwork: &FieldworkFlow{service: service}}
	app.study = &StudyFlow{app: app}
	var err error
	app.registry, err = dex.NewRegistry([]dex.Flow{app.study, app.fieldwork})
	if err != nil {
		return nil, err
	}
	app.cache, err = blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 64 << 20})
	if err != nil {
		return nil, err
	}
	app.Client, err = dex.NewClient(app.registry, app.cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, errors.Join(err, app.cache.Close())
	}
	return app, nil
}

func (app *Application) Close() error {
	return errors.Join(app.Client.Close(), app.cache.Close())
}

func (app *Application) NewWorker() (*dex.Worker, error) {
	return dex.NewWorker(app.registry, app.cache, dex.WorkerOptions{
		FlowServiceAddress: app.address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
}

func (app *Application) StartStudy(ctx context.Context, request StudyRequest) (Claim, error) {
	request, err := request.normalized()
	if err != nil {
		return Claim{}, err
	}
	identity, err := dex.InitialAttribute(studyRequest, request)
	if err != nil {
		return Claim{}, err
	}
	progress := StudyProgress{Phase: "admitting", Pending: len(request.Panels)}
	if request.Kind == "quick" {
		progress.Target = (len(request.Panels) + 1) / 2
	}
	initial, err := dex.InitialAttribute(studyProgress, progress)
	if err != nil {
		return Claim{}, err
	}
	requestID, err := startKey("study", "", request)
	if err != nil {
		return Claim{}, err
	}
	runID, err := app.Client.StartFlow(ctx, app.study, studyID(request.Number), nil, dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseDisallow,
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		Attributes:     []dex.InitialAttributeDef{identity, initial},
	})
	return Claim{RunID: runID}, err
}

func (app *Application) StartFieldwork(ctx context.Context, request FieldworkRequest, operationID string) (Claim, error) {
	return app.startOperation(ctx, "direct", operationID, request)
}

func (app *Application) RetryFieldwork(ctx context.Context, number, operationID string) (Claim, error) {
	view, err := app.GetFieldwork(ctx, number, "")
	if err != nil {
		return Claim{}, err
	}
	return app.startOperation(ctx, "retry", operationID, view.Request)
}

func (app *Application) startOperation(ctx context.Context, scope, operationID string, request FieldworkRequest) (Claim, error) {
	if blank(operationID) {
		return Claim{}, errors.New("operation ID is required")
	}
	requestID, err := startKey(scope, operationID, request)
	if err != nil {
		return Claim{}, err
	}
	return app.startFieldwork(ctx, request, requestID)
}

func (app *Application) StopFieldwork(ctx context.Context, number, runID string) (Claim, error) {
	if runID == "" {
		info, err := app.Client.DescribeFlow(ctx, fieldworkID(number))
		if err != nil {
			return Claim{}, err
		}
		runID = info.RunID
	}
	return Claim{RunID: runID}, app.requestStop(ctx, number, runID)
}

func startKey(scope, operationID string, input any) (string, error) {
	data, err := json.Marshal(input)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s/%x/%x", scope, sha256.Sum256([]byte(operationID)), sha256.Sum256(data)), nil
}

// Keep ordinary business numbers readable in Dex while accommodating IDs
// containing characters that Dex reserves for its own addressing.
func businessFlowID(kind, number string) string {
	for _, char := range number {
		if char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' ||
			char >= '0' && char <= '9' || char == '-' || char == '.' || char == '_' {
			continue
		}
		return kind + ".encoded-" + base64.RawURLEncoding.EncodeToString([]byte(number))
	}
	return kind + "-" + number
}
