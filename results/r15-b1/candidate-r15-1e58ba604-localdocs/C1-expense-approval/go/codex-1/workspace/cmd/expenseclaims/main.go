package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"expenseclaims/claims"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

func main() {
	if err := run(); err != nil {
		slog.Error("expense claims stopped", "error", err)
		os.Exit(1)
	}
}

func run() (runErr error) {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	director := strings.TrimSpace(os.Getenv("FINANCE_DIRECTOR_ID"))
	if director == "" {
		return errors.New("FINANCE_DIRECTOR_ID is required")
	}
	payroll, err := claims.NewPayroll(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: env("DEX_CACHE_DIR", ".dex-cache"), MaxBytes: 64 << 20})
	if err != nil {
		return err
	}
	defer func() { runErr = errors.Join(runErr, cache.Close()) }()

	flow := claims.NewFlow(payroll)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	dexAddress := env("DEX_ADDR", "127.0.0.1:8801")
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddress})
	if err != nil {
		return err
	}
	defer func() { runErr = errors.Join(runErr, client.Close()) }()

	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return err
	}
	workerDone := make(chan error, 1)
	go func() {
		defer close(workerDone)
		workerDone <- worker.Start()
	}()
	defer func() {
		drain, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		runErr = errors.Join(runErr, worker.Stop(drain))
		select {
		case err := <-workerDone:
			runErr = errors.Join(runErr, err)
		case <-drain.Done():
			runErr = errors.Join(runErr, drain.Err())
		}
	}()

	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()
	if err != nil {
		return err
	}

	listener, err := net.Listen("tcp", env("CLAIMS_ADDR", "127.0.0.1:8080"))
	if err != nil {
		return err
	}
	app := controller{service: claims.NewService(client, flow, director)}
	server := &http.Server{
		Handler:           app.routes(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      20 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	httpDone := make(chan error, 1)
	go func() { httpDone <- server.Serve(listener) }()
	slog.Info("expense claims ready", "address", listener.Addr(), "dex_address", dexAddress, "pid", os.Getpid())
	select {
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := server.Shutdown(drain); err != nil {
			return errors.Join(err, server.Close())
		}
		return normalizeHTTPError(<-httpDone)
	case err := <-httpDone:
		return normalizeHTTPError(err)
	case err := <-workerDone:
		return errors.Join(err, errors.New("Dex worker exited"), server.Close())
	}
}

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func normalizeHTTPError(err error) error {
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
