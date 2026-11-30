// Command controller runs the travel assistant Worker and drives every user action.
//
//	controller [--dex-address host:port] [--cache-dir dir] <command> [flags]
//
// Commands: worker, start, send, stop, approve, reject, model, state, history, stream.
// Every command except worker prints one JSON document (stream prints one per line).
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"travelassistant/app"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func out(v any) {
	b, _ := json.MarshalIndent(v, "", "  ")
	fmt.Println(string(b))
}

func run(args []string) error {
	g := flag.NewFlagSet("controller", flag.ContinueOnError)
	addr := g.String("dex-address", envOr("DEX_ADDRESS", "127.0.0.1:8801"), "Dex server gRPC address")
	g.StringVar(addr, "address", *addr, "alias of --dex-address")
	cacheDir := g.String("cache-dir", "", "blob cache directory (default: a temp dir)")
	summary := g.Int64("summary-threshold", 30, "messages before the latest turn that trigger a summary")
	if err := g.Parse(args); err != nil {
		return err
	}
	if g.NArg() == 0 {
		return fmt.Errorf("missing command (worker|start|send|stop|approve|reject|model|state|history|stream)")
	}
	cmd, rest := g.Arg(0), g.Args()[1:]
	if *cacheDir == "" {
		d, err := os.MkdirTemp("", "travel-cache-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(d)
		*cacheDir = d
	}
	a, err := app.New(app.Options{DexAddress: *addr, CacheDir: *cacheDir, Config: app.Config{SummaryThreshold: *summary}, RunWorker: cmd == "worker"})
	if err != nil {
		return err
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = a.Stop(ctx)
	}()

	fs := flag.NewFlagSet(cmd, flag.ContinueOnError)
	employee := fs.String("employee", "demo", "employee ID (one conversation per employee)")
	text := fs.String("text", "", "message text (send)")
	id := fs.String("id", "", "message ID for de-duplicated sends (send)")
	reqID := fs.String("request-id", "", "pending request ID (approve/reject)")
	hash := fs.String("hash", "", "hash shown with the pending request (approve/reject, optional)")
	model := fs.String("model", "", "fast or careful (model)")
	after := fs.Int64("after", 0, "history: page forward after this seq")
	before := fs.Int64("before", 0, "history: page backward before this seq")
	limit := fs.Int("limit", 50, "history page size")
	token := fs.String("token", "", "stream: resume token")
	wait := fs.Duration("wait", 30*time.Second, "stream: how long to follow")
	if err := fs.Parse(rest); err != nil {
		return err
	}
	if cmd == "send" && *text == "" && fs.NArg() > 0 {
		*text = fs.Arg(0)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if cmd != "worker" && cmd != "stream" {
		var c context.CancelFunc
		ctx, c = context.WithTimeout(ctx, 60*time.Second)
		defer c()
	}

	switch cmd {
	case "worker":
		fmt.Fprintln(os.Stderr, "worker ready, dex", *addr)
		select {
		case <-ctx.Done():
			return nil
		case err := <-a.WorkerDone():
			return err
		}
	case "start":
		run, err := a.Start(ctx, *employee)
		if err != nil {
			return err
		}
		out(map[string]string{"flowId": app.FlowID(*employee), "runId": run})
	case "send":
		r, err := a.Send(ctx, *employee, *id, *text)
		if err != nil {
			return err
		}
		out(r)
	case "stop":
		r, err := a.StopAnswer(ctx, *employee)
		if err != nil {
			return err
		}
		out(r)
	case "approve", "reject":
		r, err := a.Decide(ctx, *employee, *reqID, cmd == "approve", *hash)
		if err != nil {
			return err
		}
		out(r)
	case "model":
		r, err := a.SetModel(ctx, *employee, *model)
		if err != nil {
			return err
		}
		out(r)
	case "state":
		s, err := a.Snapshot(ctx, *employee)
		if err != nil {
			return err
		}
		info, err := a.Describe(ctx, *employee)
		if err != nil {
			return err
		}
		h, err := a.History(ctx, *employee, 0, 0, *limit)
		if err != nil {
			return err
		}
		out(map[string]any{"flowStatus": fmt.Sprint(info.Status), "snapshot": s, "latestHistory": h})
	case "history":
		h, err := a.History(ctx, *employee, *after, *before, *limit)
		if err != nil {
			return err
		}
		out(h)
	case "stream":
		deadline := time.Now().Add(*wait)
		tok := *token
		for time.Now().Before(deadline) {
			rctx, c := context.WithTimeout(ctx, 5*time.Second)
			d, next, err := a.ReadAnswer(rctx, *employee, tok)
			c()
			if err != nil {
				if ctx.Err() != nil {
					return nil
				}
				continue // long poll ended
			}
			tok = next
			b, _ := json.Marshal(map[string]any{"delta": d, "token": tok})
			fmt.Println(string(b))
		}
	default:
		return fmt.Errorf("unknown command %q", cmd)
	}
	return nil
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

var _ = strconv.Itoa
