package revision

import (
	"context"
	"os"
	"sort"
	"testing"
	"time"
)

// Runs against a real Dex Server: DEX_SERVER=127.0.0.1:8801 go test ./revision
func TestRoundNeverOverlapsDraftsAndReportsEveryOutcome(t *testing.T) {
	server := os.Getenv("DEX_SERVER")
	if server == "" {
		t.Skip("DEX_SERVER not set")
	}
	cacheDir := t.TempDir()
	flow := NewRevisionRoundFlow(FakeApprovalService{}, FakeSpreadsheetService{}, time.Now)
	app, err := StartApplication(server, cacheDir, flow, true)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Stop(context.Background())
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	roundID := "test-" + time.Now().UTC().Format("150405.000000")
	input := RoundInput{RoundID: roundID}
	want := map[string]string{}
	for i, kind := range []string{"ok", "open", "obsolete", "save", "ok", "ok", "obsolete", "ok"} {
		adjustment := Adjustment{Department: "dept" + string(rune('A'+i)), AmountCents: int64(i)}
		status := OutcomeSaved
		switch kind {
		case "open":
			adjustment.Flags.FailOpenDraft, status = true, OutcomeFailed
		case "obsolete":
			adjustment.Flags.ReportObsolete, status = true, OutcomeWithdrawn
		case "save":
			adjustment.Flags.FailSave, status = true, OutcomeFailed
		}
		want[adjustment.Department] = status
		input.Adjustments = append(input.Adjustments, adjustment)
	}
	if err := app.StartRound(ctx, input); err != nil {
		t.Fatal(err)
	}
	result, err := app.WaitForReport(ctx, roundID)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Outcomes) != len(want) {
		t.Fatalf("got %d outcomes", len(result.Outcomes))
	}
	var spans []Outcome
	for _, outcome := range result.Outcomes {
		if outcome.Status != want[outcome.Department] {
			t.Errorf("%s: got %s want %s", outcome.Department, outcome.Status, want[outcome.Department])
		}
		if outcome.StartedAt != nil {
			spans = append(spans, outcome)
		}
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i].StartedAt.Before(*spans[j].StartedAt) })
	for i := 1; i < len(spans); i++ {
		if spans[i].StartedAt.Before(*spans[i-1].FinishedAt) {
			t.Errorf("%s started before %s finished", spans[i].Department, spans[i-1].Department)
		}
	}
	progress, err := app.ReadProgress(ctx, roundID)
	if err != nil || progress.Finished != len(want) || progress.Status != RoundFinished {
		t.Errorf("progress %+v err %v", progress, err)
	}
	t.Log("\n" + result.Report)
}
