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

	"expenseclaims/claims"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context) (runErr error) {
	director := env("EXPENSE_FINANCE_DIRECTOR", "finance-director")
	if !claims.ValidIdentity(director) {
		return errors.New("EXPENSE_FINANCE_DIRECTOR must identify one finance director")
	}

	payroll, err := claims.NewPayroll(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	flow := claims.NewFlow(payroll)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	cache, err := blobcache.New(&blobcache.Config{
		Dir: env("EXPENSE_CACHE_DIR", ".expense-cache"), MaxBytes: 128 << 20,
	})
	if err != nil {
		return err
	}
	defer func() { runErr = errors.Join(runErr, cache.Close()) }()

	address := env("DEX_ADDRESS", "127.0.0.1:8801")
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return err
	}
	defer func() { runErr = errors.Join(runErr, client.Close()) }()

	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return err
	}
	workerDone := make(chan error, 1)
	go func() { workerDone <- worker.Start() }()
	defer func() {
		drain, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		runErr = errors.Join(runErr, worker.Stop(drain))
		select {
		case err := <-workerDone:
			runErr = errors.Join(runErr, err)
		case <-drain.Done():
			runErr = errors.Join(runErr, drain.Err())
		}
	}()

	startup, cancel := context.WithTimeout(ctx, 25*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()
	if err != nil {
		return err
	}

	handler := controller{service: claims.NewService(client, flow, director)}
	server := &http.Server{
		Handler:           http.TimeoutHandler(handler.routes(), 20*time.Second, "{\"error\":\"request timed out\"}\n"),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      25 * time.Second,
		IdleTimeout:       time.Minute,
	}
	listener, err := net.Listen("tcp", env("EXPENSE_HTTP_ADDR", "127.0.0.1:8080"))
	if err != nil {
		return err
	}
	log.Printf("PID %d serving expense claims at http://%s", os.Getpid(), listener.Addr())
	serverDone := make(chan error, 1)
	go func() { serverDone <- server.Serve(listener) }()

	select {
	case <-ctx.Done():
	case err := <-serverDone:
		return err
	case err := <-workerDone:
		workerDone <- err
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	err = server.Shutdown(shutdown)
	if err != nil {
		return errors.Join(err, server.Close())
	}
	return nil
}

func env(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}
