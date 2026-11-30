// Command controller starts the gym process against a Dex Server (for example
// `dexcli dev`), triggers every user action once, and prints the state it reads.
// The check-in clock is a fixed function; no external service is called.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"sync"
	"time"

	"climbgym/gym"
)

// fixedClock replaces the front desk's real clock with a fixed result.
func fixedClock(offsetMinutes int) time.Time {
	return time.Date(2026, 11, 24, 8, 0, 0, 0, time.UTC).Add(time.Duration(offsetMinutes) * time.Minute)
}

func main() {
	address := flag.String("dex", "localhost:8801", "Dex Server flow service address (from dexcli dev)")
	gymID := flag.String("gym", "downtown", "gym ID")
	checkIns := flag.Int("checkins", 250, "number of check-ins to log")
	flag.Parse()

	cacheDir, err := os.MkdirTemp("", "climbgym-cache")
	check(err)
	defer os.RemoveAll(cacheDir)
	app, err := gym.StartApplication(*address, cacheDir)
	check(err)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	check(app.OpenGym(ctx, *gymID, "Downtown Climbing"))
	check(app.OpenGym(ctx, *gymID, "Downtown Climbing")) // repeat is a no-op

	registered, err := app.RegisterMember(ctx, *gymID, gym.RegisterMemberInput{
		CardNumber: " abc-12345", Name: "Ada Lovelace", Tier: "standard", WaiverSignedOn: "2026-01-15"})
	check(err)
	fmt.Println("register:", registered.Registered, registered.Member)
	again, err := app.RegisterMember(ctx, *gymID, gym.RegisterMemberInput{
		CardNumber: "ABC-12345", Name: "Someone Else", Tier: "gold", WaiverSignedOn: "2026-02-01"})
	check(err)
	fmt.Println("register again (same card, other spelling):", again.Registered)

	// Two front desks update the same member at once: one may be told to try again.
	tier, certified := "premium", true
	var wg sync.WaitGroup
	outcomes := make([]error, 2)
	for i := range outcomes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			input := gym.UpdateMemberInput{CardNumber: "abc-12345 "}
			if i == 0 {
				input.Tier = &tier
			} else {
				input.BeltCertified = &certified
			}
			_, outcomes[i] = app.UpdateMember(ctx, *gymID, input)
		}()
	}
	wg.Wait()
	for i, outcome := range outcomes {
		if errors.Is(outcome, gym.ErrTryAgain) {
			// Retry the rejected update; the other change is kept.
			input := gym.UpdateMemberInput{CardNumber: "ABC-12345", Tier: &tier}
			if i == 1 {
				input = gym.UpdateMemberInput{CardNumber: "ABC-12345", BeltCertified: &certified}
			}
			_, outcome = app.UpdateMember(ctx, *gymID, input)
		}
		check(outcome)
	}
	member, found, err := app.GetMember(ctx, *gymID, "Abc-12345")
	check(err)
	fmt.Println("lookup:", found, member)

	for i := 0; i < *checkIns; i++ {
		result, err := app.RecordCheckIn(ctx, *gymID, " abc-12345", fixedClock(i))
		check(err)
		if !result.Accepted {
			log.Fatalf("check-in rejected: %s", result.Reason)
		}
	}
	waitForCount(ctx, app, *gymID, int64(*checkIns))

	var before *int64
	for pageNumber := 1; ; pageNumber++ {
		page, err := app.ListCheckIns(ctx, *gymID, before)
		check(err)
		repeat, err := app.ListCheckIns(ctx, *gymID, &page.Before)
		check(err)
		fmt.Printf("page %d: %d entries, same on reread: %v", pageNumber, len(page.Entries), len(repeat.Entries) == len(page.Entries))
		if len(page.Entries) > 0 {
			fmt.Printf(", newest #%d oldest #%d", page.Entries[0].Sequence, page.Entries[len(page.Entries)-1].Sequence)
		}
		fmt.Println()
		if page.NextBefore == nil {
			break
		}
		before = page.NextBefore
	}

	check(app.CloseGym(ctx, *gymID, "gym left the chain"))
	if _, _, err := app.GetMember(ctx, *gymID, "ABC-12345"); err == nil {
		fmt.Println("closed gym's retained state is still readable until purged")
	}
	stopCtx, stop := context.WithTimeout(context.Background(), 30*time.Second)
	defer stop()
	check(app.Stop(stopCtx))
}

func waitForCount(ctx context.Context, app *gym.Application, gymID string, want int64) {
	for ctx.Err() == nil {
		count, err := app.CheckInCountOf(ctx, gymID)
		check(err)
		if count >= want {
			fmt.Println("check-ins logged:", count)
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	log.Fatal("timed out waiting for check-ins to be logged")
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
