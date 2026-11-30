package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"travelassistant/conversation"
)

func env(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context) error {
	dexAddress := env("DEX_ADDRESS", "127.0.0.1:8801")
	taskQueue := env("DEX_TASK_QUEUE", "travel-assistant")
	dataDir := env("TRAVEL_DATA_DIR", "data")
	services, err := conversation.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return err
	}
	archive, err := conversation.OpenArchive(filepath.Join(dataDir, "transcripts.db"))
	if err != nil {
		return err
	}
	defer archive.Close()

	cache, err := blobcache.New(&blobcache.Config{Dir: filepath.Join(dataDir, "blob-cache"), MaxBytes: 128 << 20})
	if err != nil {
		return err
	}
	defer cache.Close()

	var client *dex.Client
	flow := conversation.NewFlow(services, archive, func() *dex.Client { return client })
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddress})
	if err != nil {
		return err
	}
	defer client.Close()

	reserved := 8
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32, ReservedRPCTasks: &reserved, TaskQueue: taskQueue},
	})
	if err != nil {
		return err
	}
	workerDone := make(chan error, 1)
	go func() { workerDone <- worker.Start() }()
	defer func() {
		drain, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := worker.Stop(drain); err != nil {
			log.Printf("Dex Worker shutdown: %v", err)
		}
	}()

	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()
	if err != nil {
		return fmt.Errorf("register Dex Worker: %w", err)
	}

	api := controller{client: client, flow: flow, archive: archive, taskQueue: taskQueue, worker: worker}
	listener, err := net.Listen("tcp", env("TRAVEL_LISTEN_ADDR", "127.0.0.1:8080"))
	if err != nil {
		return err
	}
	defer listener.Close()
	httpServer := &http.Server{
		Handler: api.routes(), ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout: time.Minute,
		BaseContext: func(net.Listener) context.Context { return ctx },
	}
	serverDone := make(chan error, 1)
	go func() { serverDone <- httpServer.Serve(listener) }()
	log.Printf("travel assistant PID %d listening at http://%s", os.Getpid(), listener.Addr())
	select {
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return httpServer.Shutdown(drain)
	case err := <-serverDone:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case err := <-workerDone:
		httpServer.Close()
		return fmt.Errorf("Dex Worker exited: %v", err)
	}
}
