// Command controller runs the Workers and drives a demo of every user action against a
// local Dex Server (start one with `dexcli dev`). Panel service calls return fixed results.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"time"

	"studyfield/studies"
)

func main() {
	address := flag.String("server", "127.0.0.1:8801", "Dex FlowService address")
	flag.Parse()

	cacheDir, err := os.MkdirTemp("", "studies-cache")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)
	app, err := studies.StartApplication(*address, cacheDir, studies.FixedPanelService{})
	if err != nil {
		log.Fatal(err)
	}
	defer app.Stop(context.Background())
	controller := studies.NewController(app)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	run := time.Now().Format("150405")

	// Full study: closes when every panel's fieldwork has ended.
	full := studies.StudyRequest{StudyNumber: "F" + run, Questionnaire: "q-brand", Kind: studies.KindFull,
		Panels: []string{"panel-a", "bad-panel-b", "panel-c"}}
	// Quick study: 4 panels, closes after 2 have ended; the slow ones are stopped.
	quick := studies.StudyRequest{StudyNumber: "Q" + run, Questionnaire: "q-brand", Kind: studies.KindQuick,
		Panels: []string{"panel-a", "panel-b", "slow-c", "slow-d"}}
	for _, request := range []studies.StudyRequest{full, quick} {
		must(controller.StartStudy(ctx, request))
	}
	// A fieldwork started directly by another team, then stopped by fieldwork number.
	must(controller.StartFieldwork(ctx, studies.FieldworkRequest{FieldworkNumber: "FW-direct-" + run, PanelID: "slow-x", Questionnaire: "q-brand"}))
	time.Sleep(2 * time.Second)
	stop, err := controller.StopFieldwork(ctx, "FW-direct-"+run, "no longer needed")
	must(err)
	print("stop direct fieldwork", stop)

	for _, number := range []string{full.StudyNumber, quick.StudyNumber} {
		for {
			report, ready, err := controller.GetStudyReport(ctx, number)
			must(err)
			if ready {
				print("report "+number, report)
				break
			}
			select {
			case <-ctx.Done():
				log.Fatal("timed out waiting for study ", number)
			case <-time.After(time.Second):
			}
		}
	}
	state, err := controller.GetFieldworkState(ctx, "FW-direct-"+run)
	must(err)
	print("direct fieldwork state", state)
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func print(label string, value any) {
	data, _ := json.MarshalIndent(value, "", "  ")
	fmt.Printf("%s:\n%s\n", label, data)
}
