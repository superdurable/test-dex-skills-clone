package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"survey/internal/survey"
)

const usage = `Usage:
  survey worker
  survey study-start FILE
  survey study-get STUDY_NUMBER
  survey fieldwork-start FILE OPERATION_ID
  survey fieldwork-retry FIELDWORK_NUMBER OPERATION_ID
  survey fieldwork-stop FIELDWORK_NUMBER [RUN_ID]
  survey fieldwork-get FIELDWORK_NUMBER [RUN_ID]

FILE can be - for standard input. Commands print JSON.
`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Print(usage)
		return nil
	}
	argCounts := map[string][2]int{
		"worker": {0, 0}, "study-start": {1, 1}, "study-get": {1, 1},
		"fieldwork-start": {2, 2}, "fieldwork-retry": {2, 2},
		"fieldwork-stop": {1, 2}, "fieldwork-get": {1, 2},
	}
	count, ok := argCounts[args[0]]
	if !ok || len(args)-1 < count[0] || len(args)-1 > count[1] {
		return errors.New(usage)
	}

	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	var service *survey.PanelService
	cacheDir := ""
	if args[0] == "worker" {
		var err error
		service, err = survey.NewPanelService(os.Getenv("DEX_TEST_SERVICES_URL"))
		if err != nil {
			return err
		}
		cacheDir = os.Getenv("DEX_CACHE_DIR")
		if cacheDir == "" {
			cacheDir = ".dex-cache"
		}
	}
	if cacheDir == "" {
		var err error
		cacheDir, err = os.MkdirTemp(".", ".dex-controller-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(cacheDir)
	}
	app, err := survey.NewApplication(address, cacheDir, service)
	if err != nil {
		return err
	}
	defer app.Close()

	if args[0] == "worker" {
		return runWorker(app)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	result, err := command(ctx, app, args)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func command(ctx context.Context, app *survey.Application, args []string) (any, error) {
	switch args[0] {
	case "study-start":
		var request survey.StudyRequest
		if err := readJSON(args[1], &request); err != nil {
			return nil, err
		}
		return app.StartStudy(ctx, request)
	case "study-get":
		return app.GetStudy(ctx, args[1])
	case "fieldwork-start":
		var request survey.FieldworkRequest
		if err := readJSON(args[1], &request); err != nil {
			return nil, err
		}
		return app.StartFieldwork(ctx, request, args[2])
	case "fieldwork-retry":
		return app.RetryFieldwork(ctx, args[1], args[2])
	case "fieldwork-stop":
		return app.StopFieldwork(ctx, args[1], optionalRunID(args))
	case "fieldwork-get":
		return app.GetFieldwork(ctx, args[1], optionalRunID(args))
	default:
		return nil, fmt.Errorf("unknown command %q", args[0])
	}
}

func optionalRunID(args []string) string {
	if len(args) > 2 {
		return args[2]
	}
	return ""
}

func readJSON(path string, request any) error {
	file := os.Stdin
	if path != "-" {
		var err error
		file, err = os.Open(path)
		if err != nil {
			return err
		}
		defer file.Close()
	}
	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(request); err != nil {
		return err
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		return errors.New("expected one JSON object")
	}
	return nil
}

func runWorker(app *survey.Application) error {
	worker, err := app.NewWorker()
	if err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	result := make(chan error, 1)
	go func() { result <- worker.Start() }()
	stop := func() error {
		drain, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		return worker.Stop(drain)
	}
	startup, cancelStartup := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancelStartup()
	if err != nil {
		return errors.Join(err, stop())
	}

	fmt.Fprintln(os.Stderr, "Survey worker ready")
	select {
	case err := <-result:
		return err
	case <-ctx.Done():
		return errors.Join(stop(), <-result)
	}
}
