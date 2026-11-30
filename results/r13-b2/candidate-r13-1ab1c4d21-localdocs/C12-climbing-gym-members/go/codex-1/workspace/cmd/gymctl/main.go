package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"climbinggym/gym"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

const commands = `Commands
  worker
  join GYM
  state GYM
  register GYM MEMBER_JSON
  lookup GYM CARD
  update GYM CARD PATCH_JSON
  check-in GYM CARD
  page GYM [CURSOR]
  leave GYM
`

func run(ctx context.Context, argv []string) (runErr error) {
	flags := flag.NewFlagSet("gymctl", flag.ContinueOnError)
	addr := flags.String("addr", "127.0.0.1:8801", "Dex gRPC address")
	requestID := flags.String("request-id", "", "ID for replaying the same join, register, update or check-in")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage: gymctl [flags] COMMAND")
		flags.PrintDefaults()
		fmt.Fprint(flags.Output(), commands)
	}
	if err := flags.Parse(argv); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	args := flags.Args()
	if !validArgs(args) {
		flags.Usage()
		return errors.New("invalid command or arguments")
	}

	flow := &gym.GymFlow{}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp(".", ".gym-cache-")
	if err != nil {
		return err
	}
	defer func() { runErr = errors.Join(runErr, os.RemoveAll(dir)) }()
	cache, err := blobcache.New(&blobcache.Config{Dir: dir, MaxBytes: 64 << 20})
	if err != nil {
		return err
	}
	defer func() { runErr = errors.Join(runErr, cache.Close()) }()
	if args[0] == "worker" {
		return serve(ctx, registry, cache, *addr)
	}

	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *addr})
	if err != nil {
		return err
	}
	defer func() { runErr = errors.Join(runErr, client.Close()) }()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if *requestID == "" {
		switch args[0] {
		case "join", "register", "update", "check-in":
			*requestID = rand.Text()
		}
	}
	result, err := call(ctx, gym.NewController(client, flow), args, *requestID)
	if err != nil {
		var conflict *dex.RPCLockConflictError
		if errors.As(err, &conflict) {
			err = fmt.Errorf("member is being updated, try again: %w", err)
		}
		if *requestID != "" {
			err = fmt.Errorf("request %s: %w", *requestID, err)
		}
		return err
	}
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	return encoder.Encode(result)
}

func serve(ctx context.Context, registry *dex.Registry, cache *blobcache.Cache, addr string) error {
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: addr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- worker.Start() }()
	startup, cancel := context.WithTimeout(ctx, 20*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()
	if err == nil {
		fmt.Fprintf(os.Stderr, "Gym worker ready (PID %d)\n", os.Getpid())
		select {
		case err = <-done:
			return err
		case <-ctx.Done():
		}
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	stopErr := worker.Stop(shutdown)
	select {
	case workerErr := <-done:
		return errors.Join(err, stopErr, workerErr)
	case <-shutdown.Done():
		return errors.Join(err, stopErr, shutdown.Err())
	}
}

func validArgs(args []string) bool {
	if len(args) == 0 {
		return false
	}
	switch args[0] {
	case "worker":
		return len(args) == 1
	case "join", "state", "leave":
		return len(args) == 2
	case "register", "lookup", "check-in":
		return len(args) == 3
	case "update":
		return len(args) == 4
	case "page":
		return len(args) == 2 || len(args) == 3
	default:
		return false
	}
}

func call(ctx context.Context, controller *gym.Controller, args []string, requestID string) (any, error) {
	id := args[1]
	switch args[0] {
	case "join":
		runID, err := controller.Join(ctx, id, requestID)
		return map[string]string{"run_id": runID}, err
	case "state":
		info, err := controller.State(ctx, id)
		return map[string]string{"flow_id": info.FlowID, "run_id": info.RunID, "status": info.Status.String()}, err
	case "register":
		var member gym.Member
		if err := decodeJSON(args[2], &member); err != nil {
			return nil, err
		}
		return controller.RegisterMember(ctx, id, member, requestID)
	case "lookup":
		return controller.LookupMember(ctx, id, args[2])
	case "update":
		var patch gym.MemberPatch
		if err := decodeJSON(args[3], &patch); err != nil {
			return nil, err
		}
		return controller.UpdateMember(ctx, id, args[2], patch, requestID)
	case "check-in":
		return controller.CheckIn(ctx, id, args[2], requestID)
	case "page":
		cursor := ""
		if len(args) == 3 {
			cursor = args[2]
		}
		return controller.ReadPage(ctx, id, cursor)
	case "leave":
		return map[string]string{"status": "completed"}, controller.Leave(ctx, id)
	default:
		return nil, errors.New("unknown controller command")
	}
}

func decodeJSON(input string, destination any) error {
	decoder := json.NewDecoder(strings.NewReader(input))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(destination); err != nil {
		return err
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		return errors.New("expected one JSON object")
	}
	return nil
}
