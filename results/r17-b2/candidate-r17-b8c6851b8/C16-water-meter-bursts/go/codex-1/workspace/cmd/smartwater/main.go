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

	"smartwater/internal/controller"
	"smartwater/internal/meter"
)

func envDefault(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func run(ctx context.Context) (result error) {
	services, err := meter.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	address := envDefault("DEX_ADDRESS", "127.0.0.1:8801")
	listen := envDefault("SMARTWATER_LISTEN", "127.0.0.1:8080")
	state := envDefault("SMARTWATER_STATE_DIR", "./state")
	if err := os.MkdirAll(state, 0o700); err != nil {
		return err
	}
	receipts, err := meter.OpenReceipts(ctx, filepath.Join(state, "receipts.db"))
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, receipts.Close()) }()

	cache, err := blobcache.New(&blobcache.Config{Dir: filepath.Join(state, "blob-cache"), MaxBytes: 128 << 20})
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, cache.Close()) }()

	flow := meter.NewFlow(services, receipts)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, client.Close()) }()

	api, err := controller.New(client, flow, receipts)
	if err != nil {
		return err
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32},
	})
	if err != nil {
		return err
	}
	workerDone := make(chan error, 1)
	go func() {
		workerDone <- worker.Start()
		close(workerDone)
	}()
	defer func() {
		drain, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		result = errors.Join(result, worker.Stop(drain))
		select {
		case err := <-workerDone:
			result = errors.Join(result, err)
		case <-drain.Done():
			result = errors.Join(result, drain.Err())
		}
	}()
	ready, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(ready)
	cancel()
	if err != nil {
		return fmt.Errorf("register Dex Worker: %w", err)
	}

	server := &http.Server{
		Addr:              listen,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	serverDone := make(chan error, 1)
	go func() { serverDone <- server.ListenAndServe() }()
	log.Printf("smartwater controller listening on %s", listen)

	select {
	case <-ctx.Done():
	case err := <-workerDone:
		result = err
		if result == nil {
			result = errors.New("Dex Worker stopped")
		}
	case err := <-serverDone:
		return err
	}
	shutdown, stop := context.WithTimeout(context.Background(), 25*time.Second)
	defer stop()
	if err := server.Shutdown(shutdown); err != nil {
		result = errors.Join(result, err, server.Close())
	}
	return result
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}
