// Command demo starts the expense claim application against a running Dex
// Server (for example `dexcli dev`) and walks one claim through every action.
//
//	go run ./cmd/demo -server 127.0.0.1:8801
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"time"

	"expenseclaims/claims"
	"expenseclaims/controller"
)

func main() {
	server := flag.String("server", "127.0.0.1:8801", "Dex Server address")
	flag.Parse()

	cacheDir, err := os.MkdirTemp("", "expense-claims-cache-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)
	app, err := controller.StartApplication(controller.Config{
		DexServerAddress: *server, CacheDir: cacheDir,
		Payroll: claims.FixedPayroll{}, FinanceDirectorID: "fin-director",
	})
	if err != nil {
		log.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := app.Stop(ctx); err != nil {
			log.Print(err)
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	c := app.Controller
	number := fmt.Sprintf("demo-%d", time.Now().Unix())
	must(c.SubmitClaim(ctx, claims.Claim{
		ClaimNumber: number, EmployeeID: "emp-1", ManagerID: "mgr-1", AmountCents: 750_00, Description: "Conference travel",
	}))
	show(ctx, c, number)
	comment := "Approved for the conference budget"
	result, err := c.DecideAsManager(ctx, number, "mgr-1", claims.DecisionApprove, &comment)
	must(err)
	fmt.Printf("manager decision: %+v\n", result)
	late, err := c.DecideAsFinanceDirector(ctx, number, "fin-director", claims.DecisionReject, nil)
	must(err)
	fmt.Printf("late director decision: %+v\n", late)
	time.Sleep(time.Second)
	show(ctx, c, number)
}

func show(ctx context.Context, c *controller.Controller, number string) {
	view, err := c.GetClaim(ctx, number)
	must(err)
	out, _ := json.MarshalIndent(view, "", "  ")
	fmt.Println(string(out))
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
