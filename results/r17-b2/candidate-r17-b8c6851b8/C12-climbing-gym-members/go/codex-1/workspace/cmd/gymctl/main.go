package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"climbinggym/gym"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() (err error) {
	address := flag.String("dex", "127.0.0.1:8801", "local Dex gRPC address")
	state := flag.String("state", "./gym-state", "persistent local Worker state directory")
	flag.Parse()
	if flag.NArg() != 1 || flag.Arg(0) != "demo" {
		return errors.New("usage: gymctl [-dex address] [-state directory] demo")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	startup, cancel := context.WithTimeout(ctx, 15*time.Second)
	app, err := gym.StartApplication(startup, *address, *state)
	cancel()
	if err != nil {
		return fmt.Errorf("start controller: %w", err)
	}
	defer func() {
		shutdown, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		err = errors.Join(err, app.Shutdown(shutdown))
	}()

	journey, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	result, err := demo(journey, app.Controller)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}
