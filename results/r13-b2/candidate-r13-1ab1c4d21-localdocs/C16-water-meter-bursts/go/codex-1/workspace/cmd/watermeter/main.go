package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"watermeter/meter"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context) (result error) {
	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		return errors.New("DEX_ADDRESS is required")
	}
	services, err := meter.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	cache, err := blobcache.New(&blobcache.Config{
		Dir: envOrDefault("DEX_CACHE_DIR", ".watermeter-cache"), MaxBytes: 64 << 20,
	})
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, cache.Close()) }()

	flow := meter.NewFlow(services)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, client.Close()) }()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32},
	})
	if err != nil {
		return err
	}
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	defer func() {
		shutdown, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		result = errors.Join(result, worker.Stop(shutdown))
		select {
		case err := <-workerResult:
			result = errors.Join(result, err)
		case <-shutdown.Done():
			result = errors.Join(result, shutdown.Err())
		}
	}()

	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", envOrDefault("LISTEN_ADDRESS", "127.0.0.1:8080"))
	if err != nil {
		return err
	}
	server := &http.Server{
		Handler:           meter.NewController(client, flow).Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
	}
	serverResult := make(chan error, 1)
	go func() { serverResult <- server.Serve(listener) }()
	log.Printf("controller listening on %s", listener.Addr())

	select {
	case <-ctx.Done():
	case err := <-serverResult:
		return err
	case err := <-workerResult:
		workerResult <- err
		result = errors.New("Dex worker stopped")
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()
	return errors.Join(result, server.Shutdown(shutdown))
}

func envOrDefault(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}
