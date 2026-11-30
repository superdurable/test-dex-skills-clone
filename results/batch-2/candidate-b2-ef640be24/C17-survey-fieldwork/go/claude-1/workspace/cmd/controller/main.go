// Command controller is a minimal controller: it starts the application,
// starts studies, triggers every user action, and reads the state back. The
// panel service is replaced by a function with fixed results.
//
// Run `dexcli dev` first, then `go run ./cmd/controller`.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
	"researchstudies/app"
	"researchstudies/fieldwork"
	"researchstudies/study"
)

// fixedPanels replaces the external panel service. Panels named "slow-*" never
// finish by themselves, panels named "broken-*" always fail, and every other
// panel returns a fixed count.
type fixedPanels struct{}

func (fixedPanels) CollectResponses(ctx context.Context, panelID, _, _ string) (int, error) {
	switch {
	case strings.HasPrefix(panelID, "slow-"):
		<-ctx.Done() // keeps "paying respondents" until the fieldwork is stopped
		return 0, ctx.Err()
	case strings.HasPrefix(panelID, "broken-"):
		return 0, errors.New("panel service rejected the request")
	}
	return 100 + len(panelID), nil
}

// ---- The user actions ----

type controller struct{ app *app.Application }

func call(parent context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(parent, 30*time.Second)
}

// StartStudy starts a study. A repeat of the same request is accepted.
func (c controller) StartStudy(ctx context.Context, request study.Request) error {
	if err := request.Validate(); err != nil {
		return err
	}
	ctx, cancel := call(ctx)
	defer cancel()
	requestID := "start-study/" + request.StudyNumber
	_, err := c.app.Client.StartFlow(ctx, c.app.Study, request.StudyNumber, request, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	return err
}

type StudyView struct {
	Status string        `json:"status"`
	Report *study.Report `json:"report,omitempty"`
}

// ReadStudy is what researchers use to read a study and its report.
func (c controller) ReadStudy(ctx context.Context, studyNumber string) (StudyView, error) {
	ctx, cancel := call(ctx)
	defer cancel()
	var view StudyView
	var report study.Report
	result, err := c.app.Client.GetAttributes(ctx, studyNumber,
		dex.ReadAttribute(study.StatusAttribute, &view.Status),
		dex.ReadAttribute(study.ReportAttribute, &report))
	if err != nil {
		return view, err
	}
	if result.IsSet(study.ReportAttribute) {
		view.Report = &report
	}
	return view, nil
}

// StartFieldwork is how another team starts fieldwork directly on a panel.
func (c controller) StartFieldwork(ctx context.Context, fieldworkNumber string, request fieldwork.Request) error {
	ctx, cancel := call(ctx)
	defer cancel()
	requestID := "start-fieldwork/" + fieldworkNumber
	_, err := c.app.Client.StartFlow(ctx, c.app.Fieldwork, fieldworkNumber, request, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	return err
}

type FieldworkView struct {
	Status  string             `json:"status"`
	Outcome *fieldwork.Outcome `json:"outcome,omitempty"`
}

// LookupFieldwork finds a fieldwork by its number.
func (c controller) LookupFieldwork(ctx context.Context, fieldworkNumber string) (FieldworkView, error) {
	ctx, cancel := call(ctx)
	defer cancel()
	info, err := c.app.Client.DescribeFlow(ctx, fieldworkNumber)
	if err != nil {
		return FieldworkView{}, err
	}
	view := FieldworkView{Status: info.Status.String()}
	var outcome fieldwork.Outcome
	result, err := c.app.Client.GetAttributes(ctx, fieldworkNumber, dex.ReadAttribute(fieldwork.OutcomeAttribute, &outcome))
	if err != nil {
		return view, err
	}
	if result.IsSet(fieldwork.OutcomeAttribute) {
		view.Outcome = &outcome
	}
	return view, nil
}

// StopFieldwork stops a fieldwork by its number.
func (c controller) StopFieldwork(ctx context.Context, fieldworkNumber string) error {
	ctx, cancel := call(ctx)
	defer cancel()
	return c.app.Client.StopFlow(ctx, fieldworkNumber, dex.StopOptions{})
}

// RetryFieldwork runs a failed or stopped fieldwork again under the same number.
func (c controller) RetryFieldwork(ctx context.Context, fieldworkNumber string, attempt int) error {
	ctx, cancel := call(ctx)
	defer cancel()
	var request fieldwork.Request
	if _, err := c.app.Client.GetAttributes(ctx, fieldworkNumber, dex.ReadAttribute(fieldwork.RequestAttribute, &request)); err != nil {
		return err
	}
	requestID := fmt.Sprintf("retry-fieldwork/%s/%d", fieldworkNumber, attempt)
	_, err := c.app.Client.StartFlow(ctx, c.app.Fieldwork, fieldworkNumber, request, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseAllowIfPreviousFailed,
	})
	return err
}

// ---- A scenario that uses every action ----

func (c controller) waitStudyClosed(ctx context.Context, studyNumber string) (StudyView, error) {
	deadline := time.Now().Add(2 * time.Minute) // demo wait only
	for time.Now().Before(deadline) {
		view, err := c.ReadStudy(ctx, studyNumber)
		if err == nil && view.Status == study.StatusClosed {
			return view, nil
		}
		time.Sleep(time.Second)
	}
	return StudyView{}, errors.New("study did not close in time")
}

func show(title string, value any) {
	out, _ := json.MarshalIndent(value, "", "  ")
	fmt.Printf("== %s\n%s\n", title, out)
}

func main() {
	address := flag.String("dex", "127.0.0.1:8801", "Dex Server address")
	run := flag.String("run", "demo", "unique suffix for the demo's study numbers")
	flag.Parse()

	cacheDir, err := os.MkdirTemp("", "studies-cache")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)
	application, err := app.Start(*address, cacheDir, fixedPanels{})
	if err != nil {
		log.Fatal(err)
	}
	defer func() {
		stop, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = application.Stop(stop)
	}()
	c := controller{app: application}
	ctx := context.Background()

	// A full study: waits for every panel; one panel fails.
	full := "full-" + *run
	must(c.StartStudy(ctx, study.Request{StudyNumber: full, Questionnaire: "q-1", Kind: study.KindFull,
		Panels: []string{"north", "south", "broken-east"}}))
	view, err := c.waitStudyClosed(ctx, full)
	must(err)
	show("full study", view)

	// A quick study: closes when 2 of 3 panels ended and stops the slow one.
	quick := "quick-" + *run
	must(c.StartStudy(ctx, study.Request{StudyNumber: quick, Questionnaire: "q-2", Kind: study.KindQuick,
		Panels: []string{"north", "south", "slow-west"}}))
	view, err = c.waitStudyClosed(ctx, quick)
	must(err)
	show("quick study", view)
	slow, err := c.LookupFieldwork(ctx, study.FieldworkNumber(quick, 2))
	must(err)
	show("fieldwork stopped by the quick study", slow)

	// Fieldwork started directly by another team, then stopped and retried.
	direct := "direct-" + *run
	must(c.StartFieldwork(ctx, direct, fieldwork.Request{PanelID: "slow-direct", Questionnaire: "q-3"}))
	time.Sleep(2 * time.Second)
	running, err := c.LookupFieldwork(ctx, direct)
	must(err)
	show("direct fieldwork", running)
	must(c.StopFieldwork(ctx, direct))
	time.Sleep(2 * time.Second)
	stopped, err := c.LookupFieldwork(ctx, direct)
	must(err)
	show("direct fieldwork after stop", stopped)
	must(c.RetryFieldwork(ctx, direct, 1))
	time.Sleep(2 * time.Second)
	retried, err := c.LookupFieldwork(ctx, direct)
	must(err)
	show("direct fieldwork after retry", retried)
	must(c.StopFieldwork(ctx, direct))

	// An invalid study is refused.
	show("invalid study", fmt.Sprint(c.StartStudy(ctx, study.Request{StudyNumber: "x", Questionnaire: "q",
		Kind: study.KindFull, Panels: []string{"one"}})))
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
