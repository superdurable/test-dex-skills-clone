package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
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
	address := flag.String("address", "127.0.0.1:8801", "Dex gRPC address")
	cacheDir := flag.String("cache", "", "directory for the SDK blob cache")
	requestID := flag.String("request-id", "", "stable ID for retrying one logical mutation")
	timeout := flag.Duration("timeout", 30*time.Second, "deadline for a controller command")
	flag.Usage = func() {
		fmt.Fprintln(os.Stderr, "Usage: gymctl [flags] worker")
		fmt.Fprintln(os.Stderr, "       gymctl [flags] open|status|close GYM")
		fmt.Fprintln(os.Stderr, "       gymctl [flags] register GYM MEMBER_JSON")
		fmt.Fprintln(os.Stderr, "       gymctl [flags] member|check-in GYM CARD")
		fmt.Fprintln(os.Stderr, "       gymctl [flags] update GYM CARD PATCH_JSON")
		fmt.Fprintln(os.Stderr, "       gymctl [flags] log GYM [CURSOR]")
		flag.PrintDefaults()
	}
	flag.Parse()
	args := flag.Args()
	if !validCommand(args) {
		flag.Usage()
		return errors.New("invalid command or argument count")
	}

	if *cacheDir == "" {
		parent := filepath.Join(".local", "cache")
		if err := os.MkdirAll(parent, 0700); err != nil {
			return err
		}
		dir, err := os.MkdirTemp(parent, "gymctl-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(dir)
		*cacheDir = dir
	}
	c, err := gym.NewController(*address, *cacheDir)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, c.Shutdown()) }()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if args[0] == "worker" {
		return c.Serve(ctx, func() { fmt.Fprintf(os.Stderr, "Gym Worker ready on %s (PID %d)\n", *address, os.Getpid()) })
	}
	ctx, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	value, err := execute(ctx, c, args, *requestID)
	if err != nil {
		return err
	}
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	return encoder.Encode(value)
}

func validCommand(args []string) bool {
	if len(args) == 0 {
		return false
	}
	switch args[0] {
	case "worker":
		return len(args) == 1
	case "open", "status", "close":
		return len(args) == 2
	case "register", "member", "check-in":
		return len(args) == 3
	case "update":
		return len(args) == 4
	case "log":
		return len(args) == 2 || len(args) == 3
	default:
		return false
	}
}

func execute(ctx context.Context, c *gym.Controller, args []string, requestID string) (any, error) {
	gymID := args[1]
	switch args[0] {
	case "open":
		runID, err := c.OpenGym(ctx, gymID, requestID)
		return map[string]string{"run_id": runID}, err
	case "status":
		return c.Status(ctx, gymID)
	case "close":
		return c.CloseGym(ctx, gymID, requestID)
	case "register":
		var member gym.Member
		if err := decodeJSON(args[2], &member); err != nil {
			return nil, err
		}
		return c.Register(ctx, gymID, requestID, member)
	case "member":
		return c.Member(ctx, gymID, args[2])
	case "update":
		var patch gym.MemberPatch
		if err := decodeJSON(args[3], &patch); err != nil {
			return nil, err
		}
		return c.Update(ctx, gymID, args[2], requestID, patch)
	case "check-in":
		return c.CheckIn(ctx, gymID, args[2], requestID)
	case "log":
		var cursor string
		if len(args) == 3 {
			cursor = args[2]
		}
		return c.Log(ctx, gymID, cursor)
	default:
		return nil, errors.New("unknown controller command")
	}
}

func decodeJSON(raw string, dest any) error {
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dest); err != nil {
		return err
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		return errors.New("expected exactly one JSON value")
	}
	return nil
}
