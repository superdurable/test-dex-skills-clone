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
	"path/filepath"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"travelassistant/travel"
)

func main() {
	address := flag.String("dex-address", "127.0.0.1:8801", "Dex FlowService address")
	listen := flag.String("listen", "127.0.0.1:8080", "controller HTTP address on loopback")
	dataDir := flag.String("data-dir", ".local/app", "persistent archive and cache directory")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, *address, *listen, *dataDir); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context, address, listen, dataDir string) (result error) {
	host, _, err := net.SplitHostPort(listen)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		return errors.New("controller listen address must be a loopback IP and port")
	}
	services, err := travel.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return err
	}
	archive, err := travel.OpenArchive(filepath.Join(dataDir, "transcript.db"))
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, archive.Close()) }()
	cache, err := blobcache.New(&blobcache.Config{Dir: filepath.Join(dataDir, "blob-cache"), MaxBytes: 1 << 30})
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, cache.Close()) }()
	flow := &travel.TravelConversation{Services: services, Archive: archive}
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
		FlowServiceAddress: address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", listen)
	if err != nil {
		return err
	}
	defer listener.Close()

	workerDone := make(chan struct{})
	var workerErr error
	go func() {
		workerErr = worker.Start()
		close(workerDone)
	}()
	defer func() {
		drain, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		result = errors.Join(result, worker.Stop(drain))
		select {
		case <-workerDone:
			result = errors.Join(result, workerErr)
		case <-drain.Done():
			result = errors.Join(result, drain.Err())
		}
	}()

	startup, cancelStartup := context.WithTimeout(ctx, 15*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancelStartup()
	if err != nil {
		return fmt.Errorf("register Dex Worker: %w", err)
	}
	httpCtx, closeRequests := context.WithCancel(ctx)
	defer closeRequests()
	controller := &controller{client: client, worker: worker, flow: flow, archive: archive}
	server := &http.Server{
		Handler: controller.routes(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second,
		IdleTimeout: 60 * time.Second, BaseContext: func(net.Listener) context.Context { return httpCtx },
	}
	serveDone := make(chan error, 1)
	go func() { serveDone <- server.Serve(listener) }()
	log.Printf("controller listening on http://%s", listener.Addr())
	select {
	case <-ctx.Done():
	case <-workerDone:
	case err := <-serveDone:
		if !errors.Is(err, http.ErrServerClosed) {
			result = err
		}
	}
	closeRequests()
	shutdown, cancelShutdown := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelShutdown()
	return errors.Join(result, server.Shutdown(shutdown))
}
