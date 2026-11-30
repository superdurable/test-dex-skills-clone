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
	"strings"
	"syscall"
	"time"

	"expenseclaims/expense"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

type config struct {
	dexAddress      string
	httpAddress     string
	cacheDir        string
	financeDirector string
}

func main() {
	var cfg config
	flag.StringVar(&cfg.dexAddress, "dex-address", "127.0.0.1:8801", "Dex gRPC address")
	flag.StringVar(&cfg.httpAddress, "listen", "127.0.0.1:8080", "loopback HTTP address")
	flag.StringVar(&cfg.cacheDir, "cache-dir", ".local/blob-cache", "Dex SDK blob cache directory")
	flag.StringVar(&cfg.financeDirector, "finance-director", os.Getenv("EXPENSE_FINANCE_DIRECTOR"), "finance director actor ID")
	flag.Parse()

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, cfg); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context, cfg config) (result error) {
	if strings.TrimSpace(cfg.financeDirector) == "" || strings.TrimSpace(cfg.financeDirector) != cfg.financeDirector {
		return fmt.Errorf("set -finance-director or EXPENSE_FINANCE_DIRECTOR to a nonempty actor ID")
	}
	host, _, err := net.SplitHostPort(cfg.httpAddress)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		return fmt.Errorf("-listen must use a loopback IP address")
	}
	payroll, err := expense.NewPayroll(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cfg.cacheDir, MaxBytes: 64 << 20})
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, cache.Close()) }()
	flow := expense.NewFlow(payroll)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: cfg.dexAddress})
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, client.Close()) }()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: cfg.dexAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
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
		result = errors.Join(result, worker.Stop(drain))
		select {
		case <-workerDone:
			result = errors.Join(result, workerErr)
		case <-drain.Done():
			result = errors.Join(result, drain.Err())
		}
	}()

	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()
	if err != nil {
		return fmt.Errorf("register Dex worker: %w", err)
	}
	listener, err := net.Listen("tcp", cfg.httpAddress)
	if err != nil {
		return err
	}
	defer listener.Close()

	controller := expense.Controller{Client: client, Flow: flow, FinanceDirector: cfg.financeDirector}
	server := &http.Server{
		Handler:           routes(controller, worker),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       30 * time.Second,
	}
	serverDone := make(chan error, 1)
	go func() { serverDone <- server.Serve(listener) }()
	log.Printf("expense controller listening on http://%s", listener.Addr())
	select {
	case <-ctx.Done():
	case <-workerDone:
		result = errors.New("Dex worker stopped")
	case err := <-serverDone:
		return err
	}

	drain, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	return errors.Join(result, server.Shutdown(drain))
}
