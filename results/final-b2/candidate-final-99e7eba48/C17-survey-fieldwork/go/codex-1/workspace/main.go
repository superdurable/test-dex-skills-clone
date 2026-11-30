package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

func fatal(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func main() { fatal(run()) }
func run() error {
	if len(os.Args) < 2 {
		return errors.New("usage: survey worker | start-study JSON | start-fieldwork JSON | finish FIELDWORK | retry FIELDWORK | stop FIELDWORK | study STUDY | fieldwork FIELDWORK")
	}
	addr := os.Getenv("DEX_ADDRESS")
	if addr == "" {
		addr = "127.0.0.1:8801"
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: os.TempDir() + "/survey-dex-cache", MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	var client *dex.Client
	provider := func() *dex.Client { return client }
	study := &StudyFlow{client: provider}
	field := &FieldworkFlow{client: provider}
	reg, err := dex.NewRegistry([]dex.Flow{study, field})
	if err != nil {
		return err
	}
	client, err = dex.NewClient(reg, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		return err
	}
	defer client.Close()
	if os.Args[1] == "worker" {
		worker, err := dex.NewWorker(reg, cache, dex.WorkerOptions{FlowServiceAddress: addr, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 64}})
		if err != nil {
			return err
		}
		done := make(chan error, 1)
		go func() { done <- worker.Start() }()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		err = worker.WaitPullRegistered(ctx)
		cancel()
		if err != nil {
			return err
		}
		fmt.Println("worker ready")
		sig, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		<-sig.Done()
		ctx, cancel = context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		return errors.Join(worker.Stop(ctx), <-done)
	}
	if len(os.Args) < 3 {
		return errors.New("missing argument")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	arg := os.Args[2]
	switch os.Args[1] {
	case "start-study":
		var x Study
		if err = json.Unmarshal([]byte(arg), &x); err != nil {
			return err
		}
		if err = validStudy(x); err != nil {
			return err
		}
		id := "study-" + x.Number
		_, err = client.StartFlow(ctx, study, id, x, startOptions("start:"+id, nil))
		if err == nil {
			fmt.Println(id)
		}
		return err
	case "start-fieldwork":
		var x Fieldwork
		if err = json.Unmarshal([]byte(arg), &x); err != nil {
			return err
		}
		if x.Number == "" || x.Panel == "" || x.Questionnaire == "" || x.StudyID != "" {
			return errors.New("number, panel and questionnaire required; independent fieldwork must not set studyId")
		}
		timeout := 30 * 24 * time.Hour
		opts := startOptions("start:"+x.Number, &timeout)
		a, e := dex.InitialAttribute(fieldInput, x)
		if e != nil {
			return e
		}
		opts.Attributes = []dex.InitialAttributeDef{a}
		_, err = client.StartFlow(ctx, field, x.Number, x, opts)
		if err == nil {
			fmt.Println(x.Number)
		}
		return err
	case "finish":
		return client.InvokeRPC(ctx, arg, field.FinishFieldwork, nil, nil)
	case "retry":
		return client.InvokeRPC(ctx, arg, field.RetryFieldwork, nil, nil)
	case "stop":
		return client.InvokeRPC(ctx, arg, field.StopFieldwork, nil, nil)
	case "study":
		var r Report
		_, err = client.GetAttributes(ctx, "study-"+arg, dex.ReadAttribute(studyReport, &r))
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(r)
	case "fieldwork":
		var f Fieldwork
		var o Outcome
		_, err = client.GetAttributes(ctx, arg, dex.ReadAttribute(fieldInput, &f), dex.ReadAttribute(fieldOutcome, &o))
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(struct {
			Fieldwork Fieldwork `json:"fieldwork"`
			Outcome   Outcome   `json:"outcome"`
		}{f, o})
	default:
		return errors.New("unknown command")
	}
}
