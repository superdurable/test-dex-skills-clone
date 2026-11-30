// Command demo runs the claim scenarios against a running Dex Server
// (for example `dexcli dev`): go run ./cmd/demo -server 127.0.0.1:8801
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"time"

	"expenseclaims/claims"
	"expenseclaims/controller"
	"expenseclaims/fakes"
)

func main() {
	server := flag.String("server", "127.0.0.1:8801", "Dex Server address printed by dexcli dev")
	flag.Parse()
	cacheDir, err := os.MkdirTemp("", "expense-claims-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)
	payroll := fakes.NewPayroll()
	app, err := controller.Start(*server, cacheDir, payroll)
	if err != nil {
		log.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	defer app.Stop(context.Background())

	run := time.Now().UnixNano()
	small := fmt.Sprintf("D%d-small", run)
	big := fmt.Sprintf("D%d-big", run)
	must(app.SubmitClaim(ctx, claims.Claim{ClaimNumber: small, EmployeeID: "ann", ManagerID: "bob", AmountCents: 120_00, Description: "taxi"}))
	must(app.SubmitClaim(ctx, claims.Claim{ClaimNumber: big, EmployeeID: "ann", ManagerID: "bob", AmountCents: 900_00, Description: "conference"}))
	for { // a decision sent before the first Step ran is answered "not ready yet"
		if v, err := app.GetClaim(ctx, big); err == nil && v.WaitingOn == claims.RoleManager {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	show(ctx, app, big)
	comment := "ok"
	first, err := app.ManagerDecide(ctx, big, "bob", true, &comment)
	must(err)
	second, err := app.ManagerDecide(ctx, big, "bob", false, nil)
	must(err)
	fmt.Printf("first decision: %+v\nsecond decision: %+v\n", first, second)
	must(app.WaitUntilClosed(ctx, small))
	must(app.WaitUntilClosed(ctx, big))
	show(ctx, app, small)
	show(ctx, app, big)
}

func show(ctx context.Context, app *controller.Controller, number string) {
	view, err := app.GetClaim(ctx, number)
	must(err)
	fmt.Printf("%+v\n", view)
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
