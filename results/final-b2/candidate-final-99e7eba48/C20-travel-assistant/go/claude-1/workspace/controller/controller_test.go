package controller_test

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"travelassistant/controller"
	"travelassistant/travel"
)

// Integration tests run against a real Dex Server: DEX_ADDRESS=localhost:8801 go test ./controller
func setup(t *testing.T) (*controller.Controller, *travel.FixedServices, string) {
	t.Helper()
	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		t.Skip("DEX_ADDRESS not set")
	}
	services := travel.NewFixedServices()
	app, err := controller.Start(context.Background(), address, t.TempDir(), services)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = app.Shutdown(context.Background()) })
	name := strings.ToLower(strings.TrimPrefix(t.Name(), "Test"))
	if len(name) > 20 {
		name = name[:20]
	}
	return app, services, fmt.Sprintf("emp-%s-%d", name, time.Now().UnixNano())
}

func ctx(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	t.Cleanup(cancel)
	return c
}

func eventually(t *testing.T, app *controller.Controller, emp string, what string, ok func(controller.State) bool) controller.State {
	t.Helper()
	deadline := time.Now().Add(150 * time.Second)
	var last controller.State
	for time.Now().Before(deadline) {
		state, err := app.State(ctx(t), emp)
		if err != nil {
			t.Fatal(err)
		}
		last = state
		if ok(state) {
			return state
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s; last state: %+v", what, last)
	return last
}

func send(t *testing.T, app *controller.Controller, emp, id, text string) {
	t.Helper()
	r, err := app.SendMessage(ctx(t), emp, id, text)
	if err != nil || !r.Accepted {
		t.Fatalf("send %q: %+v %v", text, r, err)
	}
}

func idle(turns int) func(controller.State) bool {
	return func(s controller.State) bool {
		return s.Conversation.TurnID >= turns && !s.Conversation.Active && len(s.Queued) == 0
	}
}

func texts(s controller.State) []string {
	var out []string
	for _, m := range s.Latest.Messages {
		out = append(out, m.Role+":"+m.Text)
	}
	return out
}

func TestOrderedAnswersAndModelSwitch(t *testing.T) {
	app, _, emp := setup(t)
	if _, err := app.SwitchModel(ctx(t), emp, "careful"); err != nil {
		t.Fatal(err)
	}
	send(t, app, emp, "m1", "slow hello")
	send(t, app, emp, "m2", "second")
	// Switch while the first answer is being written: it applies from the next answer.
	if _, err := app.SwitchModel(ctx(t), emp, "fast"); err != nil {
		t.Fatal(err)
	}
	send(t, app, emp, "m3", "third")
	s := eventually(t, app, emp, "three answers", idle(3))
	got := strings.Join(texts(s), "\n")
	i1, i2, i3 := strings.Index(got, "user:slow hello"), strings.Index(got, "user:second"), strings.Index(got, "user:third")
	if !(i1 >= 0 && i1 < i2 && i2 < i3) {
		t.Fatalf("messages out of order:\n%s", got)
	}
	// All three messages were queued before the answers finished, so the switch to fast was
	// already stored when turns 2 and 3 started.
	if !strings.Contains(got, "[careful] this is a slow") || !strings.Contains(got, "[fast] You said: third") {
		t.Fatalf("model switch not applied from the next answer:\n%s", got)
	}
}

func TestApprovalBooksOnceAndReloads(t *testing.T) {
	app, services, emp := setup(t)
	send(t, app, emp, "b1", "please book a flight")
	s := eventually(t, app, emp, "pending approval", func(s controller.State) bool { return s.Approval != nil && s.Approval.Status == travel.ApprovalPending })
	// "Reload": state alone must show the waiting approval.
	if !s.Conversation.Active {
		t.Fatal("turn should still be active while waiting")
	}
	bad, err := app.Respond(ctx(t), emp, travel.ApprovalResponse{ApprovalID: s.Approval.ID, Digest: "wrong", Approve: true})
	if err != nil || bad.Accepted {
		t.Fatalf("mismatching digest must be rejected: %+v %v", bad, err)
	}
	ok, err := app.Respond(ctx(t), emp, travel.ApprovalResponse{ApprovalID: s.Approval.ID, Digest: s.Approval.Digest, Approve: true})
	if err != nil || !ok.Accepted {
		t.Fatalf("approve: %+v %v", ok, err)
	}
	again, _ := app.Respond(ctx(t), emp, travel.ApprovalResponse{ApprovalID: s.Approval.ID, Digest: s.Approval.Digest, Approve: true})
	if again.Accepted {
		t.Fatal("a second decision must be rejected")
	}
	s = eventually(t, app, emp, "answer after booking", idle(1))
	ref := travel.BookingReference(travel.FlowIDFor(emp), s.Approval.ID)
	if s.Approval.Status != travel.ApprovalExecuted || services.BookCalls[ref] != 1 {
		t.Fatalf("status %s, calls %d", s.Approval.Status, services.BookCalls[ref])
	}
}

func TestBookingTimeoutAfterBookingUsesSameReference(t *testing.T) {
	app, services, emp := setup(t)
	send(t, app, emp, "t1", "book the timeout flight")
	s := eventually(t, app, emp, "pending approval", func(s controller.State) bool { return s.Approval != nil && s.Approval.Status == travel.ApprovalPending })
	if r, err := app.Respond(ctx(t), emp, travel.ApprovalResponse{ApprovalID: s.Approval.ID, Digest: s.Approval.Digest, Approve: true}); err != nil || !r.Accepted {
		t.Fatal(r, err)
	}
	s = eventually(t, app, emp, "done", idle(1))
	ref := travel.BookingReference(travel.FlowIDFor(emp), s.Approval.ID)
	if s.Approval.Status != travel.ApprovalExecuted || services.BookCalls[ref] != 2 || len(services.BookCalls) != 1 {
		t.Fatalf("status %s calls %v", s.Approval.Status, services.BookCalls)
	}
}

func TestStopEndsAnswerAndApprovalWait(t *testing.T) {
	app, services, emp := setup(t)
	send(t, app, emp, "s1", "slow answer please")
	eventually(t, app, emp, "answer streaming", func(s controller.State) bool { return s.Live != nil && s.Live.Text != "" })
	r, err := app.StopAnswer(ctx(t), emp)
	if err != nil || !r.Stopped {
		t.Fatalf("stop: %+v %v", r, err)
	}
	s := eventually(t, app, emp, "stopped", idle(1))
	if !strings.Contains(strings.Join(texts(s), "\n"), "stopped by the employee") {
		t.Fatalf("no stop marker: %v", texts(s))
	}
	// Stop while an approval waits: nothing is booked and the approval is cancelled.
	send(t, app, emp, "s2", "book a flight")
	s = eventually(t, app, emp, "pending approval", func(s controller.State) bool { return s.Approval != nil && s.Approval.Status == travel.ApprovalPending })
	if r, err := app.StopAnswer(ctx(t), emp); err != nil || !r.Stopped {
		t.Fatalf("stop: %+v %v", r, err)
	}
	s = eventually(t, app, emp, "closed", idle(2))
	if s.Approval.Status != travel.ApprovalCancelled || len(services.BookCalls) != 0 {
		t.Fatalf("approval %s, booking calls %v", s.Approval.Status, services.BookCalls)
	}
	late, _ := app.Respond(ctx(t), emp, travel.ApprovalResponse{ApprovalID: s.Approval.ID, Digest: s.Approval.Digest, Approve: true})
	if late.Accepted {
		t.Fatal("approval after stop must be rejected")
	}
	// The conversation continues normally.
	send(t, app, emp, "s3", "hello again")
	eventually(t, app, emp, "answer", idle(3))
}

func TestLongHistoryPagesAndSummary(t *testing.T) {
	app, _, emp := setup(t)
	const turns = 130 // 260 messages: three chunks and several compactions
	for i := 1; i <= turns; i++ {
		send(t, app, emp, fmt.Sprintf("h%d", i), fmt.Sprintf("note %d", i))
	}
	s := eventually(t, app, emp, "all answered", idle(turns))
	if s.Conversation.NextSeq != 2*turns || s.Summary.UpToSeq == 0 {
		t.Fatalf("nextSeq %d summary %+v", s.Conversation.NextSeq, s.Summary)
	}
	seen, token := 0, ""
	for pages := 0; ; pages++ {
		page, err := app.HistoryPage(ctx(t), emp, token)
		if err != nil {
			t.Fatal(err)
		}
		seen += len(page.Messages)
		if page.OlderToken == "" {
			if pages != 2 {
				t.Fatalf("expected 3 pages, got %d", pages+1)
			}
			break
		}
		token = page.OlderToken
	}
	if seen != 2*turns {
		t.Fatalf("history has %d messages, want %d (summary must not delete history)", seen, 2*turns)
	}
}
