package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"time"

	claims "expenseclaims"
)

// Each input line is a JSON command; each output line is a JSON result.
type command struct {
	Action    string          `json:"action"`
	Claim     claims.Claim    `json:"claim"`
	Number    string          `json:"number"`
	RequestID string          `json:"requestId"`
	Decision  claims.Decision `json:"decision"`
}

func main() {
	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	dir, err := os.MkdirTemp("", "expense-blob-cache-")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(dir)
	app, err := claims.StartApplication(address, dir)
	if err != nil {
		panic(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = app.Close(ctx)
	}()
	scanner := bufio.NewScanner(os.Stdin)
	enc := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var cmd command
		var value any
		err = json.Unmarshal(scanner.Bytes(), &cmd)
		if err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			switch cmd.Action {
			case "start":
				value, err = app.Controller.Start(ctx, cmd.Claim)
			case "decide":
				value, err = app.Controller.Decide(ctx, cmd.Number, cmd.RequestID, cmd.Decision)
			case "read":
				value, err = app.Controller.Read(ctx, cmd.Number)
			default:
				err = fmt.Errorf("unknown action %q", cmd.Action)
			}
			cancel()
		}
		if err != nil {
			_ = enc.Encode(map[string]any{"error": err.Error()})
		} else {
			_ = enc.Encode(map[string]any{"result": value})
		}
	}
	if err := scanner.Err(); err != nil {
		fmt.Fprintln(os.Stderr, err)
	}
}
