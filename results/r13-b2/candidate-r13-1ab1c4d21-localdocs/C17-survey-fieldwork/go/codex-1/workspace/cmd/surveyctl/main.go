package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"surveyfieldwork/internal/survey"
)

const usage = `Usage: surveyctl [-dex-address HOST:PORT] COMMAND

  worker
  start-study FILE
  study STUDY_NUMBER
  report STUDY_NUMBER
  start-fieldwork FILE
  fieldwork FIELDWORK_NUMBER
  stop-fieldwork FIELDWORK_NUMBER
  retry-fieldwork FIELDWORK_NUMBER PREVIOUS_RUN_ID

Use - as FILE to read JSON from stdin. Commands print JSON. Worker requires DEX_TEST_SERVICES_URL.
`

func main() {
	log.SetFlags(0)
	if err := run(); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run() (err error) {
	localAddress := os.Getenv("DEX_ADDRESS")
	if localAddress == "" {
		localAddress = "127.0.0.1:8801"
	}
	address := flag.String("dex-address", localAddress, "Dex gRPC address")
	flag.Usage = func() { fmt.Fprint(os.Stderr, usage) }
	flag.Parse()
	args := flag.Args()
	if len(args) == 0 {
		return errors.New(usage)
	}
	command := args[0]
	var panel *survey.PanelService
	if command == "worker" {
		if len(args) != 1 {
			return errors.New(usage)
		}
		panel, err = survey.NewPanelService(os.Getenv("DEX_TEST_SERVICES_URL"))
		if err != nil {
			return err
		}
	}
	if err := os.MkdirAll(".run", 0755); err != nil {
		return err
	}
	cacheDir, err := os.MkdirTemp(".run", "cache-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(cacheDir)
	controller, err := survey.NewController(*address, filepath.Clean(cacheDir), panel)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, controller.Close()) }()
	if command == "worker" {
		ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer cancel()
		return controller.RunWorker(ctx, func() { log.Printf("Survey worker registered with Dex at %s", *address) })
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	result, err := execute(ctx, controller, args)
	if err != nil {
		return err
	}
	output := json.NewEncoder(os.Stdout)
	output.SetIndent("", "  ")
	return output.Encode(result)
}

func execute(ctx context.Context, controller *survey.Controller, args []string) (any, error) {
	if args[0] == "retry-fieldwork" && len(args) == 3 && args[1] != "" && args[2] != "" {
		return controller.RetryFieldwork(ctx, args[1], args[2])
	}
	if len(args) != 2 || args[1] == "" {
		return nil, errors.New(usage)
	}
	value := args[1]
	switch args[0] {
	case "start-study":
		var input survey.StudyInput
		if err := decodeFile(value, &input); err != nil {
			return nil, err
		}
		return controller.StartStudy(ctx, input)
	case "study":
		return controller.Study(ctx, value)
	case "report":
		state, err := controller.Study(ctx, value)
		if err != nil {
			return nil, err
		}
		if state.Report == nil {
			return nil, fmt.Errorf("study %q report is pending (%s)", value, state.Status)
		}
		return state.Report, nil
	case "start-fieldwork":
		var input survey.FieldworkInput
		if err := decodeFile(value, &input); err != nil {
			return nil, err
		}
		return controller.StartFieldwork(ctx, input)
	case "fieldwork":
		return controller.Fieldwork(ctx, value)
	case "stop-fieldwork":
		return controller.StopFieldwork(ctx, value)
	default:
		return nil, errors.New(usage)
	}
}

func decodeFile(path string, destination any) error {
	var reader io.Reader = os.Stdin
	if path != "-" {
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		defer file.Close()
		reader = file
	}
	decoder := json.NewDecoder(reader)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(destination); err != nil {
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return errors.New("expected one JSON object")
	}
	return nil
}
