package budget

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"
)

// Needs a Dex Server: DEX_ADDRESS=127.0.0.1:PORT go test ./budget
func TestRound(t *testing.T) {
	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		t.Skip("DEX_ADDRESS not set")
	}
	sheets := NewFakeSpreadsheetService()
	app, err := StartApplication(address, t.TempDir(), FakeApprovalService{}, sheets)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = app.Stop(ctx)
	})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	roundID := "test-" + time.Now().UTC().Format("150405.000000")
	input := RoundInput{Adjustments: []Adjustment{
		{Department: "A-ok", Amount: 1},
		{Department: "B-obsolete", Amount: 2, Obsolete: true},
		{Department: "C-open-fails", Amount: 3, FailOpenDraft: true},
		{Department: "D-save-fails", Amount: 4, FailSave: true},
		{Department: "E-ok", Amount: 5},
		{Department: "F-ok", Amount: 6},
	}}
	if err := app.StartRound(ctx, roundID, input); err != nil {
		t.Fatal(err)
	}
	// Starting the same round again must not start a second run.
	if err := app.StartRound(ctx, roundID, input); err != nil {
		t.Fatal(err)
	}
	report, err := app.WaitForReport(ctx, roundID)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{OutcomeSaved, OutcomeWithdrawn, OutcomeFailed, OutcomeFailed, OutcomeSaved, OutcomeSaved}
	if len(report.Outcomes) != len(want) {
		t.Fatalf("report: %+v", report)
	}
	for i, o := range report.Outcomes {
		if o.Outcome != want[i] {
			t.Errorf("%s: outcome %s, want %s (%s)", o.Department, o.Outcome, want[i], o.Reason)
		}
		if o.ApplyStartedAt == "" || o.ApplyFinishedAt == "" {
			t.Errorf("%s: missing times %+v", o.Department, o)
		}
	}
	if got := sheets.MaxConcurrentDrafts(); got != 1 {
		t.Errorf("max concurrent drafts = %d, want 1", got)
	}
	state, err := app.ReadRoundState(ctx, roundID)
	if err != nil {
		t.Fatal(err)
	}
	if state.Status != RoundFinished || !strings.Contains(state.Report, "D-save-fails: FAILED") {
		t.Errorf("state: %+v", state)
	}
	t.Log("\n" + state.Report)
}

func TestEmptyRound(t *testing.T) {
	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		t.Skip("DEX_ADDRESS not set")
	}
	app, err := StartApplication(address, t.TempDir(), FakeApprovalService{}, NewFakeSpreadsheetService())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = app.Stop(context.Background()) })
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	id := "empty-" + time.Now().UTC().Format("150405.000000")
	if err := app.StartRound(ctx, id, RoundInput{}); err != nil {
		t.Fatal(err)
	}
	report, err := app.WaitForReport(ctx, id)
	if err != nil || len(report.Outcomes) != 0 {
		t.Fatalf("%v %+v", err, report)
	}
}
