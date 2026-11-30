package controller_test

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"travelassistant/controller"
	"travelassistant/fakes"
	"travelassistant/travel"
)

// Runs against a real Dex Server (default 127.0.0.1:8801, e.g. `dexcli dev`);
// set DEX_SERVER_ADDRESS to use another one.

var (
	ctl     *controller.Controller
	booking *fakes.Booking
)

func TestMain(m *testing.M) {
	address := os.Getenv("DEX_SERVER_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	cacheDir, _ := os.MkdirTemp("", "travel-test-")
	services, b := fakes.Services()
	booking = b
	app, err := travel.StartApplication(address, cacheDir, services)
	if err != nil {
		panic(err)
	}
	ctl = controller.New(app)
	code := m.Run()
	stop, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = app.Stop(stop)
	_ = os.RemoveAll(cacheDir)
	os.Exit(code)
}

func newEmployee(t *testing.T) (string, context.Context) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	id := fmt.Sprintf("emp-%d", time.Now().UnixNano())
	if err := ctl.StartConversation(ctx, id); err != nil {
		t.Fatal(err)
	}
	// Starting again is a no-op, not a second conversation.
	if err := ctl.StartConversation(ctx, id); err != nil {
		t.Fatalf("second start: %v", err)
	}
	return id, ctx
}

func send(t *testing.T, ctx context.Context, emp, text string) {
	t.Helper()
	result, err := ctl.SendMessage(ctx, emp, fmt.Sprintf("m-%d", time.Now().UnixNano()), text)
	if err != nil || !result.Accepted {
		t.Fatalf("send %q: %+v %v", text, result, err)
	}
}

func waitFor(t *testing.T, ctx context.Context, emp, what string, ok func(travel.Snapshot) bool) travel.Snapshot {
	t.Helper()
	var last travel.Snapshot
	for ctx.Err() == nil {
		snap, err := ctl.Snapshot(ctx, emp)
		if err != nil {
			t.Fatal(err)
		}
		last = snap
		if ok(snap) {
			return snap
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s; last: %+v", what, last)
	return last
}

func idleAfter(n int64) func(travel.Snapshot) bool {
	return func(s travel.Snapshot) bool {
		return s.NextSeq >= n && s.Turn.Phase != travel.PhaseActive && len(s.Queued) == 0
	}
}

// allMessages pages back through the whole history, oldest first.
func allMessages(t *testing.T, ctx context.Context, emp string) []travel.Message {
	t.Helper()
	var newestFirst []travel.Message
	token := "current"
	for token != "" {
		page, err := ctl.HistoryPage(ctx, emp, token)
		if err != nil || !page.Found {
			t.Fatalf("page %q: %+v %v", token, page, err)
		}
		newestFirst = append(newestFirst, page.Messages...)
		token = page.OlderPage
	}
	out := make([]travel.Message, len(newestFirst))
	for i, m := range newestFirst {
		out[len(newestFirst)-1-i] = m
	}
	return out
}

func findTool(msgs []travel.Message, contains string) *travel.Message {
	for i := range msgs {
		if msgs[i].Role == "tool" && strings.Contains(msgs[i].Text, contains) {
			return &msgs[i]
		}
	}
	return nil
}

func TestQueuedMessagesAnswerInOrderAndModelSwitchAppliesNextAnswer(t *testing.T) {
	emp, ctx := newEmployee(t)
	send(t, ctx, emp, "first")
	if r, err := ctl.SetModel(ctx, emp, "careful"); err != nil || !r.Accepted {
		t.Fatalf("set model: %+v %v", r, err)
	}
	send(t, ctx, emp, "second")
	send(t, ctx, emp, "third")
	waitFor(t, ctx, emp, "three answers", idleAfter(6))
	msgs := allMessages(t, ctx, emp)
	var users, answers []string
	for _, m := range msgs {
		if m.Role == "user" {
			users = append(users, m.Text)
		} else if m.Role == "assistant" {
			answers = append(answers, m.Text)
		}
	}
	if strings.Join(users, ",") != "first,second,third" || len(answers) != 3 {
		t.Fatalf("order: users=%v answers=%v", users, answers)
	}
	// The switch landed while "first" may already have been answering, so only
	// the later answers must use the new model.
	for _, a := range answers[1:] {
		if !strings.HasPrefix(a, "[careful]") {
			t.Fatalf("answer %q not from the careful model", a)
		}
	}
	for i, m := range msgs {
		if m.Seq != int64(i) {
			t.Fatalf("history not contiguous at %d: %+v", i, m)
		}
	}
}

func TestBookingNeedsExactApprovalAndRunsOnce(t *testing.T) {
	emp, ctx := newEmployee(t)
	send(t, ctx, emp, "please book a flight")
	snap := waitFor(t, ctx, emp, "approval", func(s travel.Snapshot) bool { return s.Turn.Approval != nil })
	approval := snap.Turn.Approval
	if approval.Tool != travel.ToolBookFlight || approval.Decided {
		t.Fatalf("approval: %+v", approval)
	}
	if len(booking.Effects()) != 0 && booking.Effects()[reference(emp, approval.CallID)] != 0 {
		t.Fatal("booked before approval")
	}
	// A reload shows the same pending approval.
	if again, _ := ctl.Snapshot(ctx, emp); again.Turn.Approval == nil || again.Turn.Approval.Digest != approval.Digest {
		t.Fatalf("approval lost on reload: %+v", again.Turn)
	}
	if r, _ := ctl.Decide(ctx, emp, approval.CallID, "not-the-digest", true); r.Status != "mismatch" {
		t.Fatalf("wrong digest: %+v", r)
	}
	if r, err := ctl.Decide(ctx, emp, approval.CallID, approval.Digest, true); err != nil || r.Status != "accepted" {
		t.Fatalf("approve: %+v %v", r, err)
	}
	// A repeat of the same decision is answered from the recorded reply; a
	// conflicting second decision is refused.
	if r, _ := ctl.Decide(ctx, emp, approval.CallID, approval.Digest, false); r.Status == "accepted" {
		t.Fatalf("conflicting second decision accepted: %+v", r)
	}
	waitFor(t, ctx, emp, "answer done", idleAfter(4))
	if findTool(allMessages(t, ctx, emp), `"status":"booked"`) == nil {
		t.Fatal("no booking result in history")
	}
	if n := booking.Effects()[reference(emp, approval.CallID)]; n != 1 {
		t.Fatalf("booking effects = %d, want 1", n)
	}
}

func reference(emp, callID string) string { return travel.ConversationFlowID(emp) + "/" + callID }

func TestBookingTimeoutAfterBookingDoesNotBookTwice(t *testing.T) {
	emp, ctx := newEmployee(t)
	send(t, ctx, emp, "book a timeout flight")
	snap := waitFor(t, ctx, emp, "approval", func(s travel.Snapshot) bool { return s.Turn.Approval != nil })
	if _, err := ctl.Decide(ctx, emp, snap.Turn.Approval.CallID, snap.Turn.Approval.Digest, true); err != nil {
		t.Fatal(err)
	}
	waitFor(t, ctx, emp, "answer done", idleAfter(4))
	if n := booking.Effects()[reference(emp, snap.Turn.Approval.CallID)]; n != 1 {
		t.Fatalf("booking effects = %d, want 1", n)
	}
	if findTool(allMessages(t, ctx, emp), `"status":"booked"`) == nil {
		t.Fatal("retry did not recover the booking result")
	}
}

func TestDeclineCancelsNothing(t *testing.T) {
	emp, ctx := newEmployee(t)
	send(t, ctx, emp, "cancel BK-77")
	snap := waitFor(t, ctx, emp, "approval", func(s travel.Snapshot) bool { return s.Turn.Approval != nil })
	if _, err := ctl.Decide(ctx, emp, snap.Turn.Approval.CallID, snap.Turn.Approval.Digest, false); err != nil {
		t.Fatal(err)
	}
	waitFor(t, ctx, emp, "answer done", idleAfter(4))
	if findTool(allMessages(t, ctx, emp), "declined") == nil {
		t.Fatal("no declined result")
	}
	if n := booking.Effects()[reference(emp, snap.Turn.Approval.CallID)]; n != 0 {
		t.Fatalf("cancellation ran %d times after decline", n)
	}
}

func TestStopEndsAnswerAtOnceAndNextQueuedMessageIsAnswered(t *testing.T) {
	emp, ctx := newEmployee(t)
	send(t, ctx, emp, "slow answer please")
	send(t, ctx, emp, "after the stop")
	snap := waitFor(t, ctx, emp, "answer running", func(s travel.Snapshot) bool { return s.Turn.Phase == travel.PhaseActive })
	if _, err := ctl.Stop(ctx, emp, snap.Turn.ID); err != nil {
		t.Fatal(err)
	}
	waitFor(t, ctx, emp, "both handled", idleAfter(4))
	msgs := allMessages(t, ctx, emp)
	var texts []string
	for _, m := range msgs {
		texts = append(texts, m.Role+":"+m.Text)
	}
	joined := strings.Join(texts, "\n")
	if !strings.Contains(joined, "assistant:Answer stopped by the employee.") || !strings.Contains(joined, "assistant:[fast] Hello!") {
		t.Fatalf("history:\n%s", joined)
	}
	if strings.Contains(joined, "written slowly") {
		t.Fatalf("stopped answer was saved:\n%s", joined)
	}
}

func TestStopWhileWaitingForApprovalNeverBooks(t *testing.T) {
	emp, ctx := newEmployee(t)
	send(t, ctx, emp, "book a flight")
	snap := waitFor(t, ctx, emp, "approval", func(s travel.Snapshot) bool { return s.Turn.Approval != nil })
	if _, err := ctl.Stop(ctx, emp, snap.Turn.ID); err != nil {
		t.Fatal(err)
	}
	after := waitFor(t, ctx, emp, "idle", idleAfter(4))
	if after.Turn.Approval != nil {
		t.Fatalf("approval still pending: %+v", after.Turn)
	}
	if r, _ := ctl.Decide(ctx, emp, snap.Turn.Approval.CallID, snap.Turn.Approval.Digest, true); r.Status == "accepted" {
		t.Fatal("approval accepted after stop")
	}
	if n := booking.Effects()[reference(emp, snap.Turn.Approval.CallID)]; n != 0 {
		t.Fatalf("booked %d times after stop", n)
	}
}

func TestStopDuringBookingLetsItFinishAndKeepsResult(t *testing.T) {
	emp, ctx := newEmployee(t)
	send(t, ctx, emp, "book slow flight")
	snap := waitFor(t, ctx, emp, "approval", func(s travel.Snapshot) bool { return s.Turn.Approval != nil })
	if _, err := ctl.Decide(ctx, emp, snap.Turn.Approval.CallID, snap.Turn.Approval.Digest, true); err != nil {
		t.Fatal(err)
	}
	waitFor(t, ctx, emp, "booking started", func(s travel.Snapshot) bool { return s.Turn.Effect != "" })
	r, err := ctl.Stop(ctx, emp, snap.Turn.ID)
	if err != nil || r.Status != "stopped-after-effect" {
		t.Fatalf("stop: %+v %v", r, err)
	}
	waitFor(t, ctx, emp, "idle", idleAfter(4))
	msgs := allMessages(t, ctx, emp)
	if findTool(msgs, `"status":"booked"`) == nil {
		t.Fatal("booking result was not kept")
	}
	if n := booking.Effects()[reference(emp, snap.Turn.Approval.CallID)]; n != 1 {
		t.Fatalf("booking effects = %d", n)
	}
	if last := msgs[len(msgs)-1]; last.Text != "Answer stopped by the employee." {
		t.Fatalf("last message: %+v", last)
	}
}

func TestLongHistoryPagesAndCompacts(t *testing.T) {
	emp, ctx := newEmployee(t)
	const turns = 40 // 80 messages: more than one chunk and past the compaction threshold
	for i := 0; i < turns; i++ {
		send(t, ctx, emp, fmt.Sprintf("hello %d", i))
	}
	snap := waitFor(t, ctx, emp, "all answered", idleAfter(2*turns))
	if snap.SummaryThrough == 0 {
		t.Fatalf("history never summarized: %+v", snap)
	}
	if snap.Latest.OlderPage == "" {
		t.Fatalf("no older page: %+v", snap.Latest)
	}
	msgs := allMessages(t, ctx, emp)
	if len(msgs) != 2*turns {
		t.Fatalf("history has %d messages, want %d", len(msgs), 2*turns)
	}
	for i, m := range msgs {
		if m.Seq != int64(i) {
			t.Fatalf("gap at %d: %+v", i, m)
		}
	}
	if m := msgs[0]; m.Text != "hello 0" {
		t.Fatalf("oldest message lost: %+v", m)
	}
}

func TestEmployeeCannotReachAnotherConversation(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := ctl.StartConversation(ctx, "../other"); err == nil {
		t.Fatal("invalid employee id accepted")
	}
}
