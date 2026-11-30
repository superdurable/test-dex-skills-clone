package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"

	"survey/internal/panel"
	"survey/internal/workflow"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context) (runErr error) {
	panelClient, err := panel.New(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	address := envOr("DEX_ADDRESS", "127.0.0.1:8801")
	cache, err := blobcache.New(&blobcache.Config{Dir: envOr("SURVEY_CACHE_DIR", ".survey-cache"), MaxBytes: 256 << 20})
	if err != nil {
		return err
	}
	defer func() { runErr = errors.Join(runErr, cache.Close()) }()

	app, registry, err := workflow.NewRegistry(panelClient)
	if err != nil {
		return err
	}
	app.Client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return err
	}
	defer func() { runErr = errors.Join(runErr, app.Client.Close()) }()

	options := dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull: &dex.PullWorkerOptions{
			MaxConcurrentTasks: 96,
			// Study Steps invoke fieldwork RPCs on the same Worker pool.
			ReservedRPCTasks: ptr.Any(16),
		},
	}
	if directory := os.Getenv("SURVEY_DEFINITIONS_DIR"); directory != "" {
		files := []string{
			filepath.Join(directory, "StudyFlow.json"),
			filepath.Join(directory, "FieldworkNumberFlow.json"),
			filepath.Join(directory, "FieldworkFlow.json"),
		}
		options.FlowDefinitions, err = dex.ReadFlowDefinitionFiles(files, nil)
		if err != nil {
			return err
		}
	}
	worker, err := dex.NewWorker(registry, cache, options)
	if err != nil {
		return err
	}
	workerDone := make(chan struct{})
	var workerErr error
	go func() {
		workerErr = worker.Start()
		close(workerDone)
	}()
	defer func() {
		drain, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		runErr = errors.Join(runErr, worker.Stop(drain))
		select {
		case <-workerDone:
			runErr = errors.Join(runErr, workerErr)
		case <-drain.Done():
			runErr = errors.Join(runErr, drain.Err())
		}
	}()

	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()
	if err != nil {
		return fmt.Errorf("register Dex worker: %w", err)
	}
	server := &http.Server{
		Addr:              envOr("SURVEY_LISTEN", "127.0.0.1:8080"),
		Handler:           controller(app, func() bool { return worker.PullRegistrationState().IsReady }),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       25 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       time.Minute,
	}
	serverDone := make(chan error, 1)
	go func() { serverDone <- server.ListenAndServe() }()
	log.Printf("survey controller listening on %s, Dex at %s", server.Addr, address)
	select {
	case <-ctx.Done():
	case <-workerDone:
		if workerErr == nil {
			runErr = errors.New("Dex worker exited")
		}
	case err := <-serverDone:
		if !errors.Is(err, http.ErrServerClosed) {
			runErr = err
		}
	}
	shutdown, done := context.WithTimeout(context.Background(), 25*time.Second)
	defer done()
	return errors.Join(runErr, server.Shutdown(shutdown))
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}
