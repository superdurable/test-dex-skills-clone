package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"

	"surveys/internal/controller"
	"surveys/internal/panel"
	"surveys/internal/process"
)

func main() {
	address := flag.String("listen", "127.0.0.1:8080", "controller HTTP address")
	dexAddress := flag.String("dex", "127.0.0.1:8801", "Dex gRPC address")
	cacheDir := flag.String("cache", ".run/cache", "worker blob cache directory")
	flag.Parse()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, *address, *dexAddress, *cacheDir); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run(ctx context.Context, address, dexAddress, cacheDir string) error {
	panels, err := panel.New(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	if err := os.MkdirAll(cacheDir, 0700); err != nil {
		return err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 64 << 20})
	if err != nil {
		return err
	}
	defer cache.Close()

	jobs := process.NewJobs(panels)
	registry, err := dex.NewRegistry(jobs.Flows())
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddress})
	if err != nil {
		return err
	}
	defer client.Close()
	jobs.Client = client

	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32, ReservedRPCTasks: ptr.Any(4)},
	})
	if err != nil {
		return err
	}
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	defer func() {
		drain, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := worker.Stop(drain); err != nil {
			log.Printf("stop worker: %v", err)
		}
	}()

	startup, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(startup); err != nil {
		return fmt.Errorf("register Dex worker: %w", err)
	}

	listener, err := net.Listen("tcp", address)
	if err != nil {
		return err
	}
	server := &http.Server{
		Handler:           http.TimeoutHandler(controller.Handler(jobs), 25*time.Second, `{"error":"request timed out"}`),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       30 * time.Second,
	}
	serveResult := make(chan error, 1)
	go func() { serveResult <- server.Serve(listener) }()
	log.Printf("survey controller listening on %s", listener.Addr())

	var runErr error
	select {
	case <-ctx.Done():
	case runErr = <-workerResult:
	case runErr = <-serveResult:
	}
	drain, stop := context.WithTimeout(context.Background(), 10*time.Second)
	defer stop()
	return errors.Join(runErr, server.Shutdown(drain))
}
