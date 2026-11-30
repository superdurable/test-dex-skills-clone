package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"gym/gym"
)

type command struct {
	Action  string           `json:"action"`
	Gym     string           `json:"gym"`
	Request string           `json:"request"`
	Card    string           `json:"card"`
	Token   string           `json:"token"`
	Member  gym.MemberChange `json:"member"`
	CheckIn gym.CheckIn      `json:"checkIn"`
}

func main() {
	address := flag.String("server", "127.0.0.1:8801", "Dex server address")
	cacheDir := flag.String("cache", ".cache", "blob cache directory")
	flag.Parse()
	if e := run(*address, *cacheDir); e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
func run(address, dir string) error {
	cache, e := blobcache.New(&blobcache.Config{Dir: dir, MaxBytes: 1 << 30})
	if e != nil {
		return e
	}
	defer cache.Close()
	flow := &gym.GymFlow{}
	reg, e := dex.NewRegistry([]dex.Flow{flow})
	if e != nil {
		return e
	}
	client, e := dex.NewClient(reg, cache, dex.ClientOptions{FlowServiceAddress: address})
	if e != nil {
		return e
	}
	defer client.Close()
	worker, e := dex.NewWorker(reg, cache, dex.WorkerOptions{FlowServiceAddress: address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 32}})
	if e != nil {
		return e
	}
	done := make(chan error, 1)
	go func() { done <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	e = worker.WaitPullRegistered(ctx)
	cancel()
	if e != nil {
		return e
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = worker.Stop(ctx)
		<-done
	}()
	c := gym.Controller{Client: client, Flow: flow}
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 4096), 1<<20)
	enc := json.NewEncoder(os.Stdout)
	for sc.Scan() {
		var cmd command
		var result any
		err := json.Unmarshal(sc.Bytes(), &cmd)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		if err == nil {
			switch cmd.Action {
			case "open":
				err = c.Open(ctx, cmd.Gym, cmd.Request)
			case "change":
				result, err = c.Change(ctx, cmd.Gym, cmd.Member)
			case "member":
				result, err = c.Member(ctx, cmd.Gym, cmd.Card)
			case "checkin":
				err = c.CheckIn(ctx, cmd.Gym, cmd.CheckIn)
			case "page":
				result, err = c.Page(ctx, cmd.Gym, cmd.Token)
			case "close":
				err = c.Close(ctx, cmd.Gym)
			default:
				err = errors.New("unknown action")
			}
		}
		cancel()
		if err != nil {
			_ = enc.Encode(map[string]any{"error": err.Error()})
		} else {
			_ = enc.Encode(map[string]any{"result": result})
		}
	}
	return sc.Err()
}
