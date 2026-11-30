// Command controller starts the meter-readings application (Worker + Client) and exposes
// every user action: submit a reading, read a meter's state, and a demo burst.
//
//	controller serve                      run the Worker until interrupted
//	controller submit METER SEQ LITERS    deliver one reading
//	controller status METER               read a meter's progress
//	controller demo                       burst, duplicates, two meters, then status
//
// Env: DEX_ADDRESS (Dex server gRPC address, default 127.0.0.1:8801), DEX_TEST_SERVICES_URL.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"meterreadings/meter"
)

type app struct {
	cache  *blobcache.Cache
	worker *dex.Worker
	client *dex.Client
	flow   *meter.MeterReadingsFlow
	result chan error
}

func start(addr, servicesURL string) (*app, error) {
	dir, err := os.MkdirTemp("", "meter-cache-")
	if err != nil {
		return nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: dir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := meter.NewMeterReadingsFlow(meter.NewHTTPServices(servicesURL))
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		return nil, err
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: addr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		return nil, err
	}
	a := &app{cache: cache, worker: worker, client: client, flow: flow, result: make(chan error, 1)}
	go func() { a.result <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		return nil, err
	}
	return a, nil
}

func (a *app) stop() {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = a.worker.Stop(ctx)
	select {
	case <-a.result:
	case <-ctx.Done():
	}
	_ = a.client.Close()
	_ = a.cache.Close()
}

// Submit accepts one reading from the gateway. It is safe to call again for the same reading.
// Returns nil once the meter's Flow has stored the reading (not when it was handled).
func (a *app) Submit(ctx context.Context, r meter.Reading) error {
	flowID := meter.FlowID(r.MeterID)
	id := fmt.Sprintf("%s:%d", r.MeterID, r.Sequence)
	startID, publishID := "start:"+id, "publish:"+id
	for attempt := 0; attempt < 20; attempt++ {
		// Start a run with this reading, unless a run is active (then ignore-already-started
		// only matches a retry of this very reading).
		_, err := a.client.StartFlow(ctx, a.flow, flowID, r, dex.StartFlowOptions{
			RequestID:      &startID,
			IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		})
		var already *dex.FlowAlreadyStartedError
		if err == nil {
			return nil
		}
		if !errors.As(err, &already) {
			return err
		}
		// A run is active: hand the reading to it.
		err = a.client.InvokeRPCWithOptions(ctx, flowID, a.flow.AcceptReading, r, nil,
			dex.RPCInvokeOptions{RequestID: &publishID})
		var notActive *dex.FlowNotActiveOrNotFoundError
		var notFound *dex.FlowNotFoundError
		var closing *dex.FlowClosingError
		var conflict *dex.RPCLockConflictError
		switch {
		case err == nil:
			return nil
		case errors.As(err, &notActive), errors.As(err, &notFound), errors.As(err, &closing), errors.As(err, &conflict):
			// The run closed meanwhile: start a new one.
			select {
			case <-time.After(time.Duration(attempt+1) * 25 * time.Millisecond):
			case <-ctx.Done():
				return ctx.Err()
			}
		default:
			return err
		}
	}
	return fmt.Errorf("reading %s not confirmed; send it again", id)
}

type Status struct {
	Done, LastSequence, Leaks int64
	Status                    string
}

// Status reads how many readings of the meter's latest run are done.
func (a *app) Status(ctx context.Context, meterID string) (Status, error) {
	var s Status
	_, err := a.client.GetAttributes(ctx, meter.FlowID(meterID),
		dex.ReadAttribute(meter.ReadingsDone, &s.Done),
		dex.ReadAttribute(meter.LastSequence, &s.LastSequence),
		dex.ReadAttribute(meter.LeaksSuspected, &s.Leaks))
	if err != nil {
		return s, err
	}
	info, err := a.client.DescribeFlow(ctx, meter.FlowID(meterID))
	if err != nil {
		return s, err
	}
	s.Status = info.Status.String()
	return s, nil
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: controller serve|submit|status|demo")
		os.Exit(2)
	}
	addr := os.Getenv("DEX_ADDRESS")
	if addr == "" {
		addr = "127.0.0.1:8801"
	}
	svc := os.Getenv("DEX_TEST_SERVICES_URL")
	if svc == "" {
		fmt.Fprintln(os.Stderr, "DEX_TEST_SERVICES_URL is required")
		os.Exit(2)
	}
	a, err := start(addr, svc)
	if err != nil {
		fmt.Fprintln(os.Stderr, "start:", err)
		os.Exit(1)
	}
	defer a.stop()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()

	switch os.Args[1] {
	case "serve":
		<-ctx.Done()
	case "submit":
		seq, _ := strconv.ParseInt(os.Args[3], 10, 64)
		vol, _ := strconv.ParseFloat(os.Args[4], 64)
		err = a.Submit(ctx, meter.Reading{MeterID: os.Args[2], Sequence: seq, VolumeLiters: vol})
	case "status":
		var s Status
		s, err = a.Status(ctx, os.Args[2])
		fmt.Printf("%+v\n", s)
	case "demo":
		err = demo(ctx, a)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		a.stop()
		os.Exit(1)
	}
}

func demo(ctx context.Context, a *app) error {
	run := time.Now().Format("150405")
	m1, m2 := "DEMO-"+run+"-A", "DEMO-"+run+"-B"
	var wg sync.WaitGroup
	errs := make(chan error, 200)
	for seq := int64(1); seq <= 50; seq++ {
		for _, m := range []string{m1, m1, m2} { // m1 twice = gateway resend
			wg.Add(1)
			go func() {
				defer wg.Done()
				if err := a.Submit(ctx, meter.Reading{MeterID: m, Sequence: seq, VolumeLiters: float64(seq)}); err != nil {
					errs <- err
				}
			}()
		}
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		return err
	}
	for i := 0; i < 60; i++ {
		s1, err := a.Status(ctx, m1)
		if err != nil {
			return err
		}
		s2, _ := a.Status(ctx, m2)
		fmt.Printf("%s %+v | %s %+v\n", m1, s1, m2, s2)
		if s1.Status != "running" && s2.Status != "running" {
			return nil
		}
		time.Sleep(time.Second)
	}
	return nil
}
