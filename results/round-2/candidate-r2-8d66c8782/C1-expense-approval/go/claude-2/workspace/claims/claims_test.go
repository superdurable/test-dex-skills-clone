package claims

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// The test needs `dexcli` on PATH. It runs its own isolated Dex Server.

var (
	testApp     *Application
	testPayroll = &flakyPayroll{}
	testCtl     *Controller
)

// flakyPayroll fixes results per scenario: it can be down, or time out after paying.
type flakyPayroll struct {
	mu       sync.Mutex
	paid     map[string]string // reference -> payment number (idempotent per reference)
	down     atomic.Bool
	timeouts atomic.Int32 // number of calls that pay and then time out
	calls    atomic.Int32
}

func (p *flakyPayroll) Reimburse(_ context.Context, r PayrollRequest) (string, error) {
	p.calls.Add(1)
	if p.down.Load() {
		return "", errors.New("payroll unavailable")
	}
	p.mu.Lock()
	if p.paid == nil {
		p.paid = map[string]string{}
	}
	number, ok := p.paid[r.Reference]
	if !ok {
		number = "PAY-" + r.Reference
		p.paid[r.Reference] = number
	}
	p.mu.Unlock()
	if p.timeouts.Add(-1) >= 0 {
		return "", context.DeadlineExceeded // paid, but the answer was lost
	}
	return number, nil
}

func (p *flakyPayroll) paymentCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.paid)
}

func TestMain(m *testing.M) {
	dir, _ := os.MkdirTemp("", "claims-test-")
	dev := exec.Command("dexcli", "dev", "-dex-port", "18801", "-web-port", "18802", "-open=false")
	dev.Dir = dir
	if err := dev.Start(); err != nil {
		panic(err)
	}
	time.Sleep(8 * time.Second)
	var err error
	testApp, err = StartApplication("127.0.0.1:18801", dir, testPayroll)
	if err != nil {
		_ = dev.Process.Kill()
		panic(err)
	}
	testCtl = NewController(testApp)
	code := m.Run()
	stop, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	_ = testApp.Stop(stop)
	cancel()
	_ = dev.Process.Kill()
	_ = os.RemoveAll(dir)
	os.Exit(code)
}

func ctxFor(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func submit(t *testing.T, name string, cents int64) string {
	number := fmt.Sprintf("%s-%d", name, time.Now().UnixNano())
	err := testCtl.SubmitClaim(ctxFor(t), ClaimInput{
		ClaimNumber: number, Employee: "erin", Manager: "mia", AmountCents: cents, Description: "test",
	})
	if err != nil {
		t.Fatal(err)
	}
	return number
}

func waitStatus(t *testing.T, number, status string) ClaimState {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	var last ClaimState
	for time.Now().Before(deadline) {
		s, err := testCtl.GetClaim(ctxFor(t), number)
		if err == nil {
			last = s
			if s.Status == status {
				return s
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("claim %s never reached %s; last %+v", number, status, last)
	return last
}

func skipManagerDeadline(t *testing.T, number string) {
	t.Helper()
	err := testApp.Client.SkipTimer(ctxFor(t), FlowID(number),
		dex.StepExecutionID{StepType: "awaitManagerDecision"}, dex.TimerID{ConditionID: managerDeadlineTimerID})
	if err != nil {
		t.Fatal(err)
	}
}

func TestSmallClaimIsApprovedAutomaticallyAndPaid(t *testing.T) {
	number := submit(t, "small", AutoApprovalLimitCents)
	s := waitStatus(t, number, StatusPaid)
	if s.DecisionRole != RoleAutomatic || s.PaymentNumber != "PAY-"+number {
		t.Fatalf("%+v", s)
	}
}

func TestManagerRejectsAndLaterDecisionIsNotAccepted(t *testing.T) {
	number := submit(t, "reject", AutoApprovalLimitCents+1)
	s := waitStatus(t, number, StatusAwaitingManager)
	if s.WaitingFor != RoleManager {
		t.Fatalf("%+v", s)
	}
	// Someone other than the manager cannot decide.
	r, err := testCtl.ManagerDecide(ctxFor(t), number, DecisionInput{Approver: "eve", Decision: DecisionApprove})
	if err != nil || r.Accepted || r.Reason != ReasonNotManager {
		t.Fatalf("%+v %v", r, err)
	}
	// The finance director cannot decide before escalation.
	r, err = testCtl.FinanceDirectorDecide(ctxFor(t), number, DecisionInput{Approver: "fred", Decision: DecisionApprove})
	if err != nil || r.Accepted {
		t.Fatalf("%+v %v", r, err)
	}
	comment := "no receipt"
	r, err = testCtl.ManagerDecide(ctxFor(t), number, DecisionInput{Approver: "mia", Decision: DecisionReject, Comment: &comment})
	if err != nil || !r.Accepted {
		t.Fatalf("%+v %v", r, err)
	}
	r, err = testCtl.ManagerDecide(ctxFor(t), number, DecisionInput{Approver: "mia", Decision: DecisionApprove})
	if err != nil || r.Accepted || r.Reason != ReasonAlreadyDecided {
		t.Fatalf("%+v %v", r, err)
	}
	s = waitStatus(t, number, StatusRejected)
	if s.DecisionRole != RoleManager || s.DecisionComment != comment || s.PaymentNumber != "" {
		t.Fatalf("%+v", s)
	}
}

func TestSimultaneousDecisionsOnlyOneCounts(t *testing.T) {
	number := submit(t, "race", 900_00)
	waitStatus(t, number, StatusAwaitingManager)
	var accepted atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			decision := DecisionApprove
			if i%2 == 1 {
				decision = DecisionReject
			}
			r, err := testCtl.ManagerDecide(ctxFor(t), number, DecisionInput{Approver: "mia", Decision: decision})
			if err != nil {
				t.Error(err)
				return
			}
			if r.Accepted {
				accepted.Add(1)
			}
		}()
	}
	wg.Wait()
	if accepted.Load() != 1 {
		t.Fatalf("accepted %d decisions", accepted.Load())
	}
}

func TestEscalationMakesOnlyFinanceDirectorCount(t *testing.T) {
	number := submit(t, "escalate", 900_00)
	waitStatus(t, number, StatusAwaitingManager)
	skipManagerDeadline(t, number)
	s := waitStatus(t, number, StatusAwaitingFinanceDirector)
	if s.WaitingFor != RoleFinanceDirector {
		t.Fatalf("%+v", s)
	}
	r, err := testCtl.ManagerDecide(ctxFor(t), number, DecisionInput{Approver: "mia", Decision: DecisionApprove})
	if err != nil || r.Accepted || r.Reason != ReasonEscalated {
		t.Fatalf("%+v %v", r, err)
	}
	r, err = testCtl.FinanceDirectorDecide(ctxFor(t), number, DecisionInput{Approver: "fred", Decision: DecisionApprove})
	if err != nil || !r.Accepted {
		t.Fatalf("%+v %v", r, err)
	}
	s = waitStatus(t, number, StatusPaid)
	if s.DecisionRole != RoleFinanceDirector || s.PaymentNumber == "" {
		t.Fatalf("%+v", s)
	}
}

func TestPayrollTimeoutAfterPaymentPaysOnce(t *testing.T) {
	testPayroll.timeouts.Store(2)
	number := submit(t, "timeout", 50_00)
	s := waitStatus(t, number, StatusPaid)
	if s.PaymentNumber != "PAY-"+number {
		t.Fatalf("%+v", s)
	}
	testPayroll.mu.Lock()
	n := len(testPayroll.paid)
	testPayroll.mu.Unlock()
	if n < 1 || testPayroll.calls.Load() < 3 {
		t.Fatalf("payments %d calls %d", n, testPayroll.calls.Load())
	}
}

func TestPayrollDownKeepsClaimApprovedUntilItRecovers(t *testing.T) {
	testPayroll.down.Store(true)
	number := submit(t, "down", 50_00)
	waitStatus(t, number, StatusApproved)
	time.Sleep(15 * time.Second) // several failed attempts later it is still approved, not lost
	s, err := testCtl.GetClaim(ctxFor(t), number)
	if err != nil || s.Status != StatusApproved || s.PaymentNumber != "" {
		t.Fatalf("%+v %v", s, err)
	}
	testPayroll.down.Store(false)
	waitStatus(t, number, StatusPaid)
}
