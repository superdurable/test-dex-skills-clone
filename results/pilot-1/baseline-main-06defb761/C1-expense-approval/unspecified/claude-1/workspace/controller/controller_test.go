package controller

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"expenseclaims/claims"
)

const financeDirector = "fin-director"

// recordingPayroll behaves like the real service: one payment per reference.
// A claim number starting "flaky-" times out after paying on its first call
// and is down for its next two calls.
type recordingPayroll struct {
	mu       sync.Mutex
	payments map[string]string
	calls    map[string]int
}

func (p *recordingPayroll) Reimburse(_ context.Context, reference, _ string, _ int64) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls[reference]++
	number, paid := p.payments[reference]
	if !paid {
		number = fmt.Sprintf("PAY-%d", len(p.payments)+1)
		p.payments[reference] = number
	}
	if strings.HasPrefix(reference, "expense-claim-flaky-") {
		switch p.calls[reference] {
		case 1:
			return "", errors.New("timeout after payment")
		case 2, 3:
			return "", errors.New("payroll down")
		}
	}
	return number, nil
}

func (p *recordingPayroll) paymentCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.payments)
}

var (
	testApp     *Application
	testPayroll = &recordingPayroll{payments: map[string]string{}, calls: map[string]int{}}
)

func freePort() int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// TestMain runs an isolated `dexcli dev` stack on free ports and temp state.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "expense-claims-test-")
	if err != nil {
		panic(err)
	}
	dexPort, webPort := freePort(), freePort()
	dev := exec.Command("dexcli", "dev", "-open=false",
		"-dex-port", fmt.Sprint(dexPort), "-web-port", fmt.Sprint(webPort),
		"-zd-data-dir", filepath.Join(dir, "zd"), "-durability", "process-crash-safe",
		"-server-log-folder", dir)
	if err := dev.Start(); err != nil {
		panic(err)
	}
	address := fmt.Sprintf("127.0.0.1:%d", dexPort)
	for deadline := time.Now().Add(60 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		if c, err := net.DialTimeout("tcp", address, time.Second); err == nil {
			c.Close()
			break
		}
		if time.Now().After(deadline) {
			panic("dexcli dev did not start")
		}
	}
	testApp, err = StartApplication(Config{
		DexServerAddress: address, CacheDir: filepath.Join(dir, "cache"),
		Payroll: testPayroll, FinanceDirectorID: financeDirector,
	})
	if err != nil {
		_ = dev.Process.Kill()
		panic(err)
	}
	code := m.Run()
	stop, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	if err := testApp.Stop(stop); err != nil {
		fmt.Fprintln(os.Stderr, "stop:", err)
	}
	cancel()
	_ = dev.Process.Kill()
	_, _ = dev.Process.Wait()
	_ = os.RemoveAll(dir)
	os.Exit(code)
}

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

var claimSequence atomic.Int64

func newClaim(prefix string, cents int64) claims.Claim {
	return claims.Claim{
		ClaimNumber: fmt.Sprintf("%s-%d-%d", prefix, time.Now().UnixNano(), claimSequence.Add(1)),
		EmployeeID:  "emp-1", ManagerID: "mgr-1", AmountCents: cents, Description: "Team dinner",
	}
}

func waitForStatus(t *testing.T, ctx context.Context, claimNumber, status string) {
	t.Helper()
	var current string
	err := testApp.client.WaitForAttributeMatch(ctx, claims.FlowID(claimNumber), claims.Status,
		dex.AttributeMatchEqual(status), &current, dex.WaitForAttributeOptions{})
	if err != nil {
		t.Fatalf("claim %s never reached %s: %v", claimNumber, status, err)
	}
}

func waitForClose(t *testing.T, ctx context.Context, claimNumber string) {
	t.Helper()
	result, err := testApp.client.WaitForFlow(ctx, claims.FlowID(claimNumber), dex.WaitForFlowOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != dex.FlowCompleted {
		t.Fatalf("claim %s ended %s: %s", claimNumber, result.Status, result.ErrorMessage)
	}
}

func TestSmallClaimIsApprovedAndPaidAutomatically(t *testing.T) {
	ctx := testContext(t)
	claim := newClaim("small", 500_00)
	if err := testApp.Controller.SubmitClaim(ctx, claim); err != nil {
		t.Fatal(err)
	}
	waitForClose(t, ctx, claim.ClaimNumber)
	view, err := testApp.Controller.GetClaim(ctx, claim.ClaimNumber)
	if err != nil {
		t.Fatal(err)
	}
	if view.Status != claims.StatusPaid || view.DecidedByRole != claims.RoleAutomatic || view.PaymentNumber == "" {
		t.Fatalf("unexpected view %+v", view)
	}
}

func TestSubmitIsIdempotentAndDetectsConflicts(t *testing.T) {
	ctx := testContext(t)
	claim := newClaim("dup", 900_00)
	for i := 0; i < 2; i++ {
		if err := testApp.Controller.SubmitClaim(ctx, claim); err != nil {
			t.Fatalf("submit %d: %v", i, err)
		}
	}
	other := claim
	other.AmountCents = 901_00
	if err := testApp.Controller.SubmitClaim(ctx, other); !errors.Is(err, ErrClaimConflict) {
		t.Fatalf("got %v, want ErrClaimConflict", err)
	}
	if err := testApp.Controller.SubmitClaim(ctx, claims.Claim{}); !errors.Is(err, ErrInvalidClaim) {
		t.Fatalf("got %v, want ErrInvalidClaim", err)
	}
	if _, err := testApp.Controller.GetClaim(ctx, "no-such-claim"); !errors.Is(err, ErrClaimNotFound) {
		t.Fatalf("got %v, want ErrClaimNotFound", err)
	}
}

func TestManagerApprovalPaysOnce(t *testing.T) {
	ctx := testContext(t)
	c := testApp.Controller
	claim := newClaim("mgr", 501_00)
	if err := c.SubmitClaim(ctx, claim); err != nil {
		t.Fatal(err)
	}
	view, _ := c.GetClaim(ctx, claim.ClaimNumber)
	if view.Status != claims.StatusPendingManager || view.WaitingForRole != claims.RoleManager || view.WaitingForActor != "mgr-1" {
		t.Fatalf("unexpected view %+v", view)
	}
	// Someone else's decision is refused and changes nothing.
	if r, err := c.DecideAsManager(ctx, claim.ClaimNumber, "mgr-2", claims.DecisionApprove, nil); err != nil || r.Accepted {
		t.Fatalf("wrong manager: %+v %v", r, err)
	}
	comment := "ok"
	if r, err := c.DecideAsManager(ctx, claim.ClaimNumber, "mgr-1", claims.DecisionApprove, &comment); err != nil || !r.Accepted {
		t.Fatalf("manager decision: %+v %v", r, err)
	}
	// A second decision on the decided claim is not accepted.
	if r, err := c.DecideAsFinanceDirector(ctx, claim.ClaimNumber, financeDirector, claims.DecisionReject, nil); err != nil || r.Accepted {
		t.Fatalf("late decision accepted: %+v %v", r, err)
	}
	waitForClose(t, ctx, claim.ClaimNumber)
	view, _ = c.GetClaim(ctx, claim.ClaimNumber)
	if view.Status != claims.StatusPaid || view.DecidedByRole != claims.RoleManager ||
		view.DecisionComment != "ok" || view.PaymentNumber == "" {
		t.Fatalf("unexpected view %+v", view)
	}
	// A decision after the claim closed is also not accepted.
	if r, err := c.DecideAsManager(ctx, claim.ClaimNumber, "mgr-1", claims.DecisionReject, nil); err != nil || r.Accepted {
		t.Fatalf("decision on closed claim accepted: %+v %v", r, err)
	}
}

func TestManagerRejection(t *testing.T) {
	ctx := testContext(t)
	c := testApp.Controller
	claim := newClaim("rej", 800_00)
	if err := c.SubmitClaim(ctx, claim); err != nil {
		t.Fatal(err)
	}
	if r, err := c.DecideAsManager(ctx, claim.ClaimNumber, "mgr-1", claims.DecisionReject, nil); err != nil || !r.Accepted {
		t.Fatalf("%+v %v", r, err)
	}
	waitForClose(t, ctx, claim.ClaimNumber)
	view, _ := c.GetClaim(ctx, claim.ClaimNumber)
	if view.Status != claims.StatusRejected || view.PaymentNumber != "" {
		t.Fatalf("unexpected view %+v", view)
	}
}

func TestSimultaneousDecisionsCountOnce(t *testing.T) {
	ctx := testContext(t)
	c := testApp.Controller
	claim := newClaim("race", 700_00)
	if err := c.SubmitClaim(ctx, claim); err != nil {
		t.Fatal(err)
	}
	var accepted, refused atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 8; i++ {
		decision := claims.DecisionApprove
		if i%2 == 1 {
			decision = claims.DecisionReject
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			r, err := c.DecideAsManager(ctx, claim.ClaimNumber, "mgr-1", decision, nil)
			switch {
			case err != nil:
				t.Errorf("decision error: %v", err)
			case r.Accepted:
				accepted.Add(1)
			default:
				refused.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if accepted.Load() != 1 || refused.Load() != 7 {
		t.Fatalf("accepted=%d refused=%d, want 1 and 7", accepted.Load(), refused.Load())
	}
}

func TestMissedDeadlineMovesClaimToFinanceDirector(t *testing.T) {
	ctx := testContext(t)
	c := testApp.Controller
	claim := newClaim("esc", 2000_00)
	if err := c.SubmitClaim(ctx, claim); err != nil {
		t.Fatal(err)
	}
	// The Timer exists once the waiting Step is scheduled; skip it as soon as it does.
	var err error
	for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		err = testApp.client.SkipTimer(ctx, claims.FlowID(claim.ClaimNumber),
			dex.StepExecutionID{StepType: "awaitManagerDecision"}, dex.TimerID{ConditionID: claims.ManagerDeadlineTimerID})
		if err == nil {
			break
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	waitForStatus(t, ctx, claim.ClaimNumber, claims.StatusPendingFinanceDirector)
	view, _ := c.GetClaim(ctx, claim.ClaimNumber)
	if view.WaitingForRole != claims.RoleFinanceDirector || view.WaitingForActor != financeDirector {
		t.Fatalf("unexpected view %+v", view)
	}
	// The manager's decision no longer counts.
	if r, err := c.DecideAsManager(ctx, claim.ClaimNumber, "mgr-1", claims.DecisionApprove, nil); err != nil || r.Accepted {
		t.Fatalf("manager decision after escalation accepted: %+v %v", r, err)
	}
	// Only the finance director may decide.
	if r, err := c.DecideAsFinanceDirector(ctx, claim.ClaimNumber, "someone", claims.DecisionApprove, nil); err != nil || r.Accepted {
		t.Fatalf("impostor accepted: %+v %v", r, err)
	}
	if r, err := c.DecideAsFinanceDirector(ctx, claim.ClaimNumber, financeDirector, claims.DecisionApprove, nil); err != nil || !r.Accepted {
		t.Fatalf("director decision: %+v %v", r, err)
	}
	waitForClose(t, ctx, claim.ClaimNumber)
	view, _ = c.GetClaim(ctx, claim.ClaimNumber)
	if view.Status != claims.StatusPaid || view.DecidedByRole != claims.RoleFinanceDirector {
		t.Fatalf("unexpected view %+v", view)
	}
}

func TestPayrollTimeoutAndOutageStillPayOnce(t *testing.T) {
	ctx := testContext(t)
	c := testApp.Controller
	claim := newClaim("flaky", 100_00)
	before := testPayroll.paymentCount()
	if err := c.SubmitClaim(ctx, claim); err != nil {
		t.Fatal(err)
	}
	waitForClose(t, ctx, claim.ClaimNumber)
	view, _ := c.GetClaim(ctx, claim.ClaimNumber)
	if view.Status != claims.StatusPaid || view.PaymentNumber == "" {
		t.Fatalf("unexpected view %+v", view)
	}
	if got := testPayroll.paymentCount() - before; got != 1 {
		t.Fatalf("payroll recorded %d payments, want 1", got)
	}
	if calls := testPayroll.calls[claims.PaymentReference(claim.ClaimNumber)]; calls < 4 {
		t.Fatalf("payroll was called %d times, expected retries", calls)
	}
}
