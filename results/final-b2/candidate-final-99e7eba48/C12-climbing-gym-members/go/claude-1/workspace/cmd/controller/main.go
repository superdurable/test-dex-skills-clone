// Command controller starts the gym process and triggers every user action:
// open a gym, register and update members, look them up, check members in,
// page through the log, and close the gym. External services are replaced by
// fixed functions.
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

	"gymdesk/gym"
)

// fixedClock replaces the front desk's clock: it returns a fixed time per call.
func fixedClock(n int) string {
	return time.Date(2026, 11, 24, 9, 0, 0, 0, time.UTC).Add(time.Duration(n) * time.Minute).Format(time.RFC3339)
}

func main() {
	address := flag.String("server", "127.0.0.1:8801", "Dex Server address printed by `dexcli dev`")
	checkIns := flag.Int("checkins", 250, "number of check-ins in the demo")
	flag.Parse()

	cacheDir, err := os.MkdirTemp("", "gymdesk-cache-")
	must(err)
	defer os.RemoveAll(cacheDir)
	app, err := gym.StartApplication(*address, cacheDir)
	must(err)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		must(app.Stop(ctx))
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	gymID := fmt.Sprintf("demo-%d", time.Now().UnixNano()) // controller-chosen id; the process itself never reads the clock

	must(app.OpenGym(ctx, gymID))
	must(app.OpenGym(ctx, gymID)) // idempotent

	// Several desks register different members at once.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			result, err := app.RegisterMember(ctx, gymID, gym.RegisterMemberRequest{
				Card: fmt.Sprintf("  abc-%05d", i), Name: fmt.Sprintf("Member %d", i), Tier: "standard", WaiverSignedOn: "2026-01-15",
			})
			must(err)
			fmt.Println("register", i, result.Outcome)
		}()
	}
	wg.Wait()

	// Same member typed two ways; both mean one member.
	dup, err := app.RegisterMember(ctx, gymID, gym.RegisterMemberRequest{Card: "ABC-00001", Name: "Dup", Tier: "x"})
	must(err)
	fmt.Println("duplicate register:", dup.Outcome)

	// Two desks update the same member at once: both land, or one is told to retry.
	tier, certified := "premium", true
	for i, request := range []gym.UpdateMemberRequest{
		{Card: " abc-00002", Tier: &tier}, {Card: "ABC-00002", BelayCertified: &certified},
	} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for attempt := 0; attempt < 20; attempt++ {
				_, err := app.UpdateMember(ctx, gymID, request)
				if errors.Is(err, gym.ErrTryAgain) {
					time.Sleep(time.Duration(50*(attempt+1)*(i+1)) * time.Millisecond)
					continue
				}
				must(err)
				fmt.Println("update", i, "applied after", attempt, "retries")
				return
			}
			log.Fatal("update kept conflicting")
		}()
	}
	wg.Wait()
	member, err := app.GetMember(ctx, gymID, "abc-00002 ")
	must(err)
	fmt.Printf("member: %+v\n", member.Member)
	missing, err := app.GetMember(ctx, gymID, "nope-1")
	must(err)
	fmt.Println("missing member:", missing.Outcome)

	for i := 0; i < *checkIns; i++ {
		must(app.RecordCheckIn(ctx, gymID, fmt.Sprintf("abc-%05d", i%8), fixedClock(i)))
	}
	// Wait for the log writer, bounded.
	deadline := time.Now().Add(time.Minute)
	for {
		page, err := app.ListCheckIns(ctx, gymID, nil)
		must(err)
		if len(page.Entries) > 0 && page.Entries[0].Sequence == int64(*checkIns-1) {
			break
		}
		if time.Now().After(deadline) {
			log.Fatal("check-ins were not logged in time")
		}
		time.Sleep(200 * time.Millisecond)
	}
	var cursor *int64
	for pageNumber := 1; ; pageNumber++ {
		page, err := app.ListCheckIns(ctx, gymID, cursor)
		must(err)
		again, err := app.ListCheckIns(ctx, gymID, cursor)
		must(err)
		if fmt.Sprint(page.Entries) != fmt.Sprint(again.Entries) && cursor != nil {
			log.Fatal("the same page showed different entries")
		}
		fmt.Printf("page %d: %d entries, newest seq %d, oldest seq %d\n", pageNumber, len(page.Entries),
			page.Entries[0].Sequence, page.Entries[len(page.Entries)-1].Sequence)
		if page.Before == nil {
			break
		}
		cursor = page.Before
	}

	must(app.CloseGym(ctx, gymID))
	if _, err := app.GetMember(ctx, gymID, "abc-00001"); err != nil && !errors.Is(err, gym.ErrGymNotOpen) {
		fmt.Println("after close:", err)
	}
	fmt.Println("done")
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
