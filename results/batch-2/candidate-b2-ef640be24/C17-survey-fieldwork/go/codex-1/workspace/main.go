package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	if len(os.Args) < 2 {
		return fmt.Errorf("usage: survey worker | start-study JSON | start-fieldwork JSON | stop FIELDWORK | retry FIELDWORK | report STUDY | fieldwork FIELDWORK")
	}
	addr := os.Getenv("DEX_ADDRESS")
	if addr == "" {
		addr = "127.0.0.1:8801"
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: ".cache", MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	var client *dex.Client
	provider := func() *dex.Client { return client }
	study := &StudyFlow{client: provider}
	field := &FieldworkFlow{client: provider}
	registry, err := dex.NewRegistry([]dex.Flow{study, field})
	if err != nil {
		return err
	}
	client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		return err
	}
	defer client.Close()
	if os.Args[1] == "worker" {
		worker, e := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: addr, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 64}})
		if e != nil {
			return e
		}
		done := make(chan error, 1)
		go func() { done <- worker.Start() }()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if e = worker.WaitPullRegistered(ctx); e != nil {
			return e
		}
		fmt.Println("worker registered")
		signals := make(chan os.Signal, 1)
		signal.Notify(signals, os.Interrupt)
		select {
		case <-signals:
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			return worker.Stop(ctx)
		case e := <-done:
			return e
		}
	}
	if len(os.Args) < 3 {
		return fmt.Errorf("missing argument")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	arg := os.Args[2]
	switch os.Args[1] {
	case "start-study":
		var in Study
		if err = json.Unmarshal([]byte(arg), &in); err != nil {
			return err
		}
		id := "study-" + in.Number
		payload, _ := json.Marshal(in)
		request := fmt.Sprintf("%s/start/%x", id, sha256.Sum256(payload))
		_, err = client.StartFlow(ctx, study, id, in, dex.StartFlowOptions{RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
		if err == nil {
			fmt.Println(id)
		}
		return err
	case "start-fieldwork":
		var in Fieldwork
		if err = json.Unmarshal([]byte(arg), &in); err != nil {
			return err
		}
		if in.Number == "" || in.Panel == "" || in.Questionnaire == "" || in.StudyID != "" {
			return fmt.Errorf("number, panel, and questionnaire are required; studyId must be empty")
		}
		id := "fieldwork-" + in.Number
		payload, _ := json.Marshal(in)
		request := fmt.Sprintf("%s/start/%x", id, sha256.Sum256(payload))
		timeout := 30 * 24 * time.Hour
		init, e := dex.InitialAttribute(fieldworkInput, in)
		if e != nil {
			return e
		}
		_, err = client.StartFlow(ctx, field, id, in, dex.StartFlowOptions{RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow, Timeout: &timeout, Attributes: []dex.InitialAttributeDef{init}})
		if err == nil {
			fmt.Println(id)
		}
		return err
	case "stop":
		return client.InvokeRPC(ctx, "fieldwork-"+arg, field.StopFieldwork, nil, nil)
	case "retry":
		if len(os.Args) < 4 || os.Args[3] == "" {
			return fmt.Errorf("retry requires a unique request ID")
		}
		id := "fieldwork-" + arg
		err = client.InvokeRPC(ctx, id, field.RetryFieldwork, nil, nil)
		if err == nil {
			return nil
		}
		var inactive *dex.FlowNotActiveOrNotFoundError
		if !errors.As(err, &inactive) {
			return err
		}
		var in Fieldwork
		found, e := client.GetAttributes(ctx, id, dex.ReadAttribute(fieldworkInput, &in))
		if e != nil {
			return e
		}
		_ = found
		if in.Number == "" {
			return fmt.Errorf("fieldwork input unavailable")
		}
		in.StudyID = ""
		initial, e := dex.InitialAttribute(fieldworkInput, in)
		if e != nil {
			return e
		}
		request := id + "/retry/" + os.Args[3]
		timeout := 30 * 24 * time.Hour
		_, err = client.StartFlow(ctx, field, id, in, dex.StartFlowOptions{RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseAllowIfNotRunning, Timeout: &timeout, Attributes: []dex.InitialAttributeDef{initial}})
		return err
	case "report":
		var v Report
		found, e := client.GetAttributes(ctx, "study-"+arg, dex.ReadAttribute(report, &v))
		err = e
		if err == nil && !found.IsSet(report) {
			return fmt.Errorf("report not yet available")
		}
		if err == nil {
			err = json.NewEncoder(os.Stdout).Encode(v)
		}
		return err
	case "fieldwork":
		var v Outcome
		var in Fieldwork
		found, e := client.GetAttributes(ctx, "fieldwork-"+arg, dex.ReadAttribute(fieldworkState, &v), dex.ReadAttribute(fieldworkInput, &in))
		err = e
		if err == nil && !found.IsSet(fieldworkState) {
			v = Outcome{Number: in.Number, Panel: in.Panel, Status: "running"}
		}
		if err == nil {
			err = json.NewEncoder(os.Stdout).Encode(v)
		}
		return err
	default:
		return fmt.Errorf("unknown command %q", os.Args[1])
	}
}
