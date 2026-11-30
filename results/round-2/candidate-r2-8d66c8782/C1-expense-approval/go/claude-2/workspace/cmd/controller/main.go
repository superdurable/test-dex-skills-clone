// Command controller runs the expense claim process against a local Dex Server
// (dexcli dev, default 127.0.0.1:8801) and walks through every user action.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"time"

	"expenseclaims/claims"
)

func main() {
	address := "127.0.0.1:8801"
	if len(os.Args) > 1 {
		address = os.Args[1]
	}
	cacheDir, err := os.MkdirTemp("", "expense-claims-")
	check(err)
	defer os.RemoveAll(cacheDir)
	app, err := claims.StartApplication(address, cacheDir, claims.FixedPayroll{})
	check(err)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		check(app.Stop(ctx))
	}()
	controller := claims.NewController(app)
	ctx := context.Background()
	run := time.Now().Format("150405")

	// 1. Small claim: approved automatically and paid.
	small := claims.ClaimInput{ClaimNumber: "C" + run + "-1", Employee: "erin", Manager: "mia", AmountCents: 120_00, Description: "Taxi"}
	check(controller.SubmitClaim(ctx, small))
	show(ctx, controller, small.ClaimNumber, claims.StatusPaid)

	// 2. Large claim: the manager approves; a second decision is not accepted.
	large := claims.ClaimInput{ClaimNumber: "C" + run + "-2", Employee: "erin", Manager: "mia", AmountCents: 900_00, Description: "Conference"}
	check(controller.SubmitClaim(ctx, large))
	show(ctx, controller, large.ClaimNumber, claims.StatusAwaitingManager)
	comment := "ok"
	receipt, err := controller.ManagerDecide(ctx, large.ClaimNumber, claims.DecisionInput{Approver: "mia", Decision: claims.DecisionApprove, Comment: &comment})
	check(err)
	fmt.Printf("manager decision: %+v\n", receipt)
	receipt, err = controller.ManagerDecide(ctx, large.ClaimNumber, claims.DecisionInput{Approver: "mia", Decision: claims.DecisionReject})
	check(err)
	fmt.Printf("second decision: %+v\n", receipt)
	show(ctx, controller, large.ClaimNumber, claims.StatusPaid)

	// Escalation after 3 days and the finance director's decision are covered by
	// claims_test.go, which skips the real 3-day Timer through the Client.
}

func show(ctx context.Context, c *claims.Controller, claimNumber, want string) {
	deadline := time.Now().Add(20 * time.Second)
	for {
		state, err := c.GetClaim(ctx, claimNumber)
		if err == nil && (state.Status == want || time.Now().After(deadline)) {
			out, _ := json.Marshal(state)
			fmt.Println(string(out))
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
